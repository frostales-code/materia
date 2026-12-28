"""Local-only Alpha API. No model credentials or external messaging integrations."""
import csv
import io
import json
import os
import threading
import time
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlsplit
from uuid import uuid4

from fastapi import Body, FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from .db import Conflict, Store, now
from .ingestion import CSV_COLUMNS, MAX_FILE_BYTES, csv_cell, decode_csv, digest, extract_document, fetch_public
from .local_ai import AIError, LocalAI

ROOT = Path(__file__).resolve().parent.parent


def numeric(value, allow_none=False, positive=False):
    if value in (None, "") and allow_none:
        return None
    try:
        dec = Decimal(str(value))
        if not dec.is_finite() or dec < 0 or (positive and dec == 0) or dec > Decimal("1e15"):
            raise ValueError("数值须为有限非负数，且不超过 1e15。")
        return str(dec)
    except (InvalidOperation, TypeError) as exc:
        raise ValueError("无效数值。") from exc


class Entity(BaseModel):
    model_config = ConfigDict(extra="forbid", str_max_length=20000)


class Supplier(Entity):
    name: str = Field(min_length=1, max_length=200)
    roles: list[str] = Field(default_factory=list, max_length=20)
    region: str = ""
    contact: str = ""
    notes: str = ""


class MaterialSourceRef(Entity):
    source_id: str | None = Field(default=None, max_length=200)
    source_revision: int | None = Field(default=None, ge=1)
    url: str = Field(default="", max_length=2000)
    sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    locator: str = ""
    source_kind: str = ""


class Material(Entity):
    name: str = Field(min_length=1, max_length=200)
    category: Literal["tile", "paint", "board", "wood", "stone", "metal", "glass", "textile", "carpet", "laminate", "vinyl", "concrete", "resin", "wallpaper", "other"] = "other"
    sku: str = ""
    manufacturer_id: str | None = None
    spec: str = ""
    unit: Literal["m2", "L", "piece"] = "m2"
    pack_size: str | None = None
    pack_unit: str = ""
    coverage_rate: str | None = None
    coverage_basis: Literal["per_coat", "complete_system"] | None = None
    coat_count: int | None = Field(default=None, ge=1, le=20)
    color: str = ""
    notes: str = ""
    evidence: Any = Field(default_factory=list)
    image_url: str = Field(default="", max_length=2000)
    image_source: str = Field(default="", max_length=2000)
    image_kind: Literal["product", "illustrative", "none"] = "none"
    tags: list[str] = Field(default_factory=list, max_length=30)
    uses: list[Literal["floor", "wall", "ceiling", "other"]] = Field(default_factory=list, max_length=4)
    source_refs: list[MaterialSourceRef] = Field(default_factory=list, max_length=100)

    @field_validator("image_url")
    @classmethod
    def image_location(cls, value):
        if not value:
            return value
        if any(ord(char) < 32 for char in value) or "\\" in value:
            raise ValueError("图片地址含无效字符")
        if value.startswith("assets/"):
            value = "/" + value
        parts = urlsplit(value)
        if value.startswith("/assets/") and not parts.scheme and not parts.netloc and not parts.query and not parts.fragment:
            from urllib.parse import unquote
            decoded = unquote(parts.path)
            if "\\" in decoded or any(part in {".", "..", ""} for part in decoded.split("/")[2:]) or any(ord(char) < 32 for char in decoded):
                raise ValueError("本地图片地址必须位于 /assets/ 内")
            return value
        if parts.scheme != "https" or not parts.hostname or parts.username or parts.password:
            raise ValueError("图片地址只允许 /assets/ 相对本地资源或不含凭据的 HTTPS URL")
        try:
            _ = parts.port
        except ValueError:
            raise ValueError("无效图片地址端口") from None
        return value

    @field_validator("tags")
    @classmethod
    def tag_labels(cls, values):
        result = []
        for value in values:
            value = value.strip()
            if not value or len(value) > 40 or any(ord(char) < 32 for char in value):
                raise ValueError("每个标签须为 1 至 40 个非控制字符")
            if value.casefold() not in {tag.casefold() for tag in result}:
                result.append(value)
        return result

    @field_validator("pack_size", "coverage_rate", mode="before")
    @classmethod
    def positive_decimal(cls, value):
        return numeric(value, allow_none=True, positive=True)


class Source(Entity):
    name: str = Field(min_length=1, max_length=200)
    url: str = ""
    kind: Literal["manufacturer", "reference", "quote", "manual"] = "manual"
    rights: Literal["link_only", "private_copy", "unknown"] = "unknown"
    check_interval_days: int = Field(default=30, ge=1, le=3650)
    last_checked_at: str | None = None
    notes: str = ""

    @field_validator("url")
    @classmethod
    def valid_url(cls, value):
        if value:
            try:
                parts = urlsplit(value)
                if parts.scheme not in {"http", "https"} or not parts.hostname or parts.username or parts.password:
                    raise ValueError("来源 URL 须为不含凭据的 HTTP(S) 地址。")
                _ = parts.port
            except ValueError as exc:
                raise ValueError("无效来源 URL。") from exc
        return value


class Tier(Entity):
    min_quantity: str
    unit_price: str

    @field_validator("min_quantity", "unit_price", mode="before")
    @classmethod
    def amounts(cls, value):
        return numeric(value)


class Quote(Entity):
    material_id: str
    material_revision: int | None = Field(default=None, ge=1)
    supplier_id: str
    source_id: str | None = None
    document_id: str | None = None
    locator: str = ""
    unit_price: str
    price_unit: Literal["m2", "L", "piece", "pack"]
    price_kind: Literal["reference", "project_quote"] = "reference"
    quoted_on: str
    valid_until: str | None = None
    currency: Literal["CNY"] = "CNY"
    region: str = ""
    moq: str = "0"
    tiers: list[Tier] = Field(default_factory=list, max_length=100)
    tax_mode: Literal["included", "excluded", "unknown"] = "unknown"
    tax_rate: str | None = None
    freight: str | None = None
    scope: Literal["material", "installed"] = "material"
    status: Literal["pending", "approved", "rejected"] = "pending"
    review_note: str = ""

    @field_validator("unit_price", "moq", mode="before")
    @classmethod
    def amounts(cls, value):
        return numeric(value)

    @field_validator("tax_rate", "freight", mode="before")
    @classmethod
    def nullable_amounts(cls, value):
        return numeric(value, allow_none=True)

    @field_validator("quoted_on", "valid_until", mode="before")
    @classmethod
    def dates(cls, value):
        if value in (None, ""):
            return None
        return date.fromisoformat(value).isoformat()


class Line(Entity):
    id: str = Field(default_factory=lambda: uuid4().hex)
    room: str = ""
    name: str = ""
    surface_type: Literal["floor", "wall", "ceiling", "other"] = "other"
    material_id: str | None = None
    material_revision: int | None = Field(default=None, ge=1)
    quote_id: str | None = None
    quote_revision: int | None = Field(default=None, ge=1)
    quantity: str | None = None
    unit: Literal["m2", "L", "piece"] = "m2"
    waste_rate: str = "0"
    merge_group: str = ""
    batch: str = ""
    delivery_batch: str = ""
    purchase_override: str | None = None
    drawing_id: str | None = None
    drawing_revision: int | None = Field(default=None, ge=1)
    region_id: str | None = None
    notes: str = ""

    @field_validator("quantity", "purchase_override", mode="before")
    @classmethod
    def nullable_amounts(cls, value):
        return numeric(value, allow_none=True)

    @field_validator("waste_rate", mode="before")
    @classmethod
    def rate(cls, value):
        result = numeric(value)
        if Decimal(result) > 1:
            raise ValueError("损耗率须为 0 至 1（如 0.08）。")
        return result


class Project(Entity):
    name: str = Field(min_length=1, max_length=200)
    region: str = ""
    budget: str | None = None
    as_of: str = Field(default_factory=lambda: date.today().isoformat())
    estimate_mode: Literal["reference", "project_quote"] = "reference"
    cost_boundary: Literal["material", "landed", "installed"] = "material"
    lines: list[Line] = Field(default_factory=list, max_length=5000)

    @field_validator("budget", mode="before")
    @classmethod
    def amount(cls, value):
        return numeric(value, allow_none=True)

    @field_validator("as_of")
    @classmethod
    def dates(cls, value):
        return date.fromisoformat(value).isoformat()


SCHEMAS = {"materials": Material, "suppliers": Supplier, "sources": Source, "quotes": Quote, "projects": Project}
READONLY = {"id", "revision", "created_at", "updated_at", "synthetic", "expected_revision", "reviewed_at"}
SOURCE_INTERNAL = {"check_status", "checked_locally_at", "last_fetch", "new_content_status", "content_sha256"}


def material_presentation(record):
    return {"image_url": "", "image_source": "", "image_kind": "none", "tags": [], **record}


def create_app(data_dir=None):
    api = FastAPI(title="材研 · 本地 Alpha", version="0.1.0")
    store = Store(data_dir or os.environ.get("MATERIAL_ALPHA_DATA_DIR", ROOT / ".data"))
    store.initialize_demo()
    api.state.store = store
    local_ai = LocalAI()
    api.state.local_ai = local_ai
    fetch_lock = threading.Lock()
    fetched_at = {}

    @api.middleware("http")
    async def local_request_boundary(request, call_next):
        def is_local_host(host):
            return host in {"localhost", "127.0.0.1", "::1"} or (data_dir is not None and host == "testserver")
        try:
            request_host = urlsplit("http://" + request.headers.get("host", "")).hostname
            if not is_local_host(request_host):
                return JSONResponse(status_code=403, content={"detail": "本地 Alpha 仅接受 loopback Host。"})
            if request.method not in {"GET", "HEAD", "OPTIONS"}:
                origin = request.headers.get("origin")
                if origin and (urlsplit(origin).scheme not in {"http", "https"} or not is_local_host(urlsplit(origin).hostname)):
                    return JSONResponse(status_code=403, content={"detail": "已阻止外部网站跨源写入本地工作区。"})
                if request.headers.get("sec-fetch-site") == "cross-site" and not origin:
                    return JSONResponse(status_code=403, content={"detail": "已阻止外站写入请求。"})
        except ValueError:
            return JSONResponse(status_code=403, content={"detail": "无效 Host/Origin。"})
        return await call_next(request)

    @api.exception_handler(Conflict)
    async def on_conflict(request, exc):
        return JSONResponse(status_code=409, content={"detail": str(exc)})

    @api.exception_handler(ValueError)
    async def on_value_error(request, exc):
        return JSONResponse(status_code=422, content={"detail": str(exc)})

    @api.exception_handler(AIError)
    async def on_ai_error(request, exc):
        return JSONResponse(status_code=exc.status_code, content={"detail": exc.detail})

    def workspace(value):
        if value not in {"local", "demo"}:
            raise HTTPException(422, "workspace 必须是 local 或 demo。")
        return value

    def get(ws, collection, entity_id, revision=None):
        record = store.get(workspace(ws), collection, entity_id, revision)
        if record is None:
            raise HTTPException(404, "当前工作区中找不到该记录或版本。")
        return material_presentation(record) if collection == "materials" else record

    def require_revision(data):
        revision = data.get("expected_revision")
        if not isinstance(revision, int) or isinstance(revision, bool) or revision < 1:
            raise HTTPException(422, "修改必须提供 expected_revision。")
        return revision

    def validate(ws, collection, incoming, previous=None):
        data = {**(previous or {}), **incoming}
        excluded = READONLY | (SOURCE_INTERNAL if collection == "sources" else set())
        candidate = {key: value for key, value in data.items() if key not in excluded}
        try:
            result = SCHEMAS[collection].model_validate(candidate).model_dump()
        except ValidationError as exc:
            raise HTTPException(422, json.loads(exc.json(include_url=False))) from exc
        if collection == "materials" and result.get("manufacturer_id"):
            get(ws, "suppliers", result["manufacturer_id"])
        if collection == "quotes":
            for field, related in [("material_id", "materials"), ("supplier_id", "suppliers"),
                                   ("source_id", "sources"), ("document_id", "documents")]:
                if result.get(field):
                    get(ws, related, result[field])
            if previous and previous["material_id"] == result["material_id"]:
                result["material_revision"] = previous.get("material_revision")
            else:
                material = get(ws, "materials", result["material_id"])
                result["material_revision"] = material["revision"]
            if not result["quoted_on"]:
                raise HTTPException(422, "quoted_on 必填。")
            if result["valid_until"] and result["valid_until"] < result["quoted_on"]:
                raise HTTPException(422, "有效期不能早于报价日期。")
            if result["tax_rate"] is not None and Decimal(result["tax_rate"]) > 1:
                raise HTTPException(422, "税率须为 0 至 1。")
            result["status"] = "pending"
            result["review_note"] = ""
            result["reviewed_at"] = None
        if collection == "sources":
            # Local CRUD cannot claim a network verification happened.
            result["last_checked_at"] = (previous or {}).get("last_checked_at")
        if collection == "projects":
            ids = [line["id"] for line in result["lines"]]
            if len(ids) != len(set(ids)):
                raise HTTPException(422, "材料表行 id 重复。")
            for line in result["lines"]:
                if line["material_id"]:
                    material = get(ws, "materials", line["material_id"], line["material_revision"])
                    line["material_revision"] = material["revision"]
                if line["quote_id"]:
                    quote = get(ws, "quotes", line["quote_id"], line["quote_revision"])
                    if line["material_id"] and quote["material_id"] != line["material_id"]:
                        raise HTTPException(422, "材料表的材料与报价不匹配。")
                    line["quote_revision"] = quote["revision"]
                if line["drawing_id"]:
                    drawing = get(ws, "drawings", line["drawing_id"])
                    if previous and drawing["project_id"] != previous["id"]:
                        raise HTTPException(422, "图纸不属于此项目。")
                    if line["region_id"] and not any(r["id"] == line["region_id"] for r in drawing["regions"]):
                        raise HTTPException(422, "图纸区域不存在。")
                    line["drawing_revision"] = line["drawing_revision"] or drawing["revision"]
                    if line["quantity"] is not None and line["drawing_revision"] != drawing["revision"]:
                        raise HTTPException(422, "图纸版本已变化；请重新绑定并确认净量。")
                    check_drawing_quantity(drawing, line)
        return result

    def check_drawing_quantity(drawing, line):
        if line.get("region_id") and line.get("quantity") is not None:
            region = next((item for item in drawing["regions"] if item["id"] == line["region_id"]), None)
            if not drawing.get("scale_confirmed") or not drawing.get("scale_factor"):
                raise HTTPException(422, "图纸尺度尚未确认，不能使用区域净量。")
            if region is None or not region.get("confirmed"):
                raise HTTPException(422, "图纸区域尚未确认，不能使用区域净量。")
            try:
                area = numeric(region.get("area"), positive=True)
            except ValueError as exc:
                raise HTTPException(422, "图纸区域没有有效已确认面积。") from exc
            if area is None:
                raise HTTPException(422, "图纸区域没有有效已确认面积。")

    def queue(ws):
        today = date.today()
        items = []
        for source in store.list(ws, "sources"):
            checked = source.get("last_checked_at")
            due = True
            if checked:
                try:
                    due = datetime.fromisoformat(checked.replace("Z", "+00:00")).date() + timedelta(days=source["check_interval_days"]) <= today
                except ValueError:
                    pass
            if due or source.get("new_content_status") == "pending":
                items.append({"type": "source", "id": source["id"], "name": source["name"],
                              "reason": "新内容待审" if source.get("new_content_status") == "pending" else "未检查或检查已到期"})
        for quote in store.list(ws, "quotes"):
            if quote["status"] == "pending" or (quote.get("valid_until") and quote["valid_until"] < today.isoformat()):
                items.append({"type": "quote", "id": quote["id"], "name": quote["locator"] or quote["id"],
                              "reason": "待审核" if quote["status"] == "pending" else "报价已过期"})
        return items

    def catalog():
        path = ROOT / "resources" / "source-catalog.json"
        return json.loads(path.read_text()) if path.exists() else []

    @api.get("/api/source-catalog")
    def source_catalog():
        return catalog()

    @api.get("/api/health")
    def health():
        return {"status": "ok", "mode": "local_alpha", "model_connection_status": "/api/ai/status"}

    @api.get("/api/ai/status")
    def ai_status():
        return local_ai.status()

    @api.get("/api/state")
    def state(workspace: str = "local"):
        ws = workspace
        result = {collection: store.list(ws, collection) for collection in SCHEMAS}
        result["materials"] = [material_presentation(record) for record in result["materials"]]
        # Validate even when every table is empty.
        globals_workspace(ws)
        result.update({"documents": store.list(ws, "documents"), "drawings": store.list(ws, "drawings"),
                       "audit": store.audit(ws), "review_queue": queue(ws), "source_catalog": catalog(),
                       "capabilities": {"local_persistence": True, "csv_import": True, "quote_review": True,
                                        "pdf": True, "dxf": True, "dwg": False, "local_ai_available": "check_/api/ai/status",
                                        "live_source_fetch": "single_public_source_only",
                                        "synthetic_workspace": ws == "demo"}})
        return result

    @api.get("/api/materials/search")
    def search_materials(q: str = Query("", max_length=200), tag: str = Query("", max_length=40),
                         category: str = Query("", max_length=40), workspace: str = "local"):
        ws = globals_workspace(workspace)
        tokens = q.casefold().split()
        records = []
        for raw in store.list(ws, "materials"):
            record = material_presentation(raw)
            haystack = " ".join(str(record.get(field, "")) for field in ["name", "sku", "spec", "notes", "category", "color"])
            haystack += " " + " ".join(record["tags"])
            if category and record["category"] != category:
                continue
            if tag and tag.casefold().strip() not in {label.casefold() for label in record["tags"]}:
                continue
            if all(token in haystack.casefold() for token in tokens):
                records.append(record)
        return {"materials": records, "total": len(records), "query": q, "tag": tag, "category": category}

    @api.get("/api/drawings/capabilities")
    def drawing_capabilities():
        from .drawings import dwg_conversion_status
        return {"pdf_preview": True, "dxf_preview": True, "dxf_hatch_export": True, "dwg": dwg_conversion_status()}

    # Avoid shadowing of the dependency name by workspace query parameters.
    globals_workspace = workspace

    @api.get("/api/templates/quotes.csv")
    def quote_template():
        out = io.StringIO()
        writer = csv.writer(out)
        writer.writerow(CSV_COLUMNS)
        return Response("\ufeff" + out.getvalue(), media_type="text/csv; charset=utf-8",
                        headers={"Content-Disposition": 'attachment; filename="quotes-template.csv"'})

    async def file_bytes(file):
        data = await file.read(MAX_FILE_BYTES + 1)
        if len(data) > MAX_FILE_BYTES:
            raise HTTPException(413, "文件超过 20 MB。")
        if not data:
            raise HTTPException(422, "文件为空。")
        return data

    def save_document(ws, filename, data, kind, source_id=None, parsed=None):
        globals_workspace(ws)
        if source_id:
            get(ws, "sources", source_id)
        safe_name = Path(filename.replace("\\", "/")).name[:200] or "document.txt"
        suffix = Path(safe_name).suffix.lower()
        if suffix not in {".pdf", ".txt", ".csv", ".md", ".json", ".xlsx", ".dxf", ".dwg", ".html"}:
            raise HTTPException(422, "不支持此文件格式。支持 PDF/TXT/CSV/MD/JSON/XLSX/DXF/DWG。")
        if suffix == ".pdf" and not data.startswith(b"%PDF-"):
            raise HTTPException(422, "文件不是有效 PDF。")
        sha = digest(data)
        folder = store.root / ws / "files"
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / (sha + suffix)
        if not path.exists():
            path.write_bytes(data)
        result = {"filename": safe_name, "kind": kind, "source_id": source_id, "sha256": sha,
                  "size": len(data), "storage_name": path.name, "review_status": "pending"}
        result.update(parsed or extract_document(path, kind))
        return store.write(ws, "documents", result)

    def document_path(ws, document):
        path = store.root / ws / "files" / document["storage_name"]
        if not path.is_file():
            raise HTTPException(404, "原文件不存在。")
        return path

    @api.post("/api/documents/upload")
    async def upload_document(file: UploadFile = File(...), kind: str = Form("manual"),
                              source_id: str | None = Form(None), workspace: str = "local"):
        return save_document(globals_workspace(workspace), file.filename or "", await file_bytes(file), kind, source_id)

    @api.get("/api/documents/{document_id}/file")
    def download_document(document_id: str, workspace: str = "local"):
        document = get(workspace, "documents", document_id)
        return FileResponse(document_path(workspace, document), filename=document["filename"],
                            headers={"X-Content-Type-Options": "nosniff"})

    @api.post("/api/documents/{document_id}/extract")
    def extract_with_local_ai(document_id: str, payload: dict = Body(...), workspace: str = "local"):
        document = get(workspace, "documents", document_id)
        revision = require_revision(payload)
        if revision != document["revision"]:
            raise Conflict("文档版本已变化，请刷新后重试抽取。")
        if set(payload) - {"expected_revision"}:
            raise HTTPException(422, "抽取请求仅接受 expected_revision。")
        if document.get("extraction_status") in {"needs_manual", "unreadable", "stored_only", "unsupported"}:
            raise HTTPException(422, "此文档没有可验证文字原文；请先人工补录或上传文字资料。")
        result = local_ai.extract(document.get("text", ""))
        result.update({"source_sha256": document["sha256"], "extracted_at": now(),
                       "document_revision": document["revision"], "notice": "本地模型待审草稿；没有自动创建或批准报价。"})
        return store.write(workspace, "documents", {"ai_extraction": result}, document_id, revision, "local_ai_extract")

    @api.post("/api/quotes/import")
    async def import_quotes(file: UploadFile = File(...), source_id: str | None = Form(None), workspace: str = "local"):
        ws = globals_workspace(workspace)
        source_id = source_id or None
        if source_id:
            get(ws, "sources", source_id)
        if not (file.filename or "").lower().endswith(".csv"):
            raise HTTPException(422, "报价导入只接受 CSV。")
        raw = await file_bytes(file)
        decoded, rows = decode_csv(raw)
        document = save_document(ws, file.filename, raw, "quote", source_id=source_id, parsed={
            "text": decoded[:500000], "extraction_status": "parsed", "locator": "CSV 行号", "warnings": []})
        imported, issues = [], []
        materials, suppliers = store.list(ws, "materials"), store.list(ws, "suppliers")

        def resolve(row, key, records):
            if row.get(key + "_id"):
                return row[key + "_id"]
            matches = [r for r in records if r["name"] == row.get(key + "_name", "")]
            if len(matches) != 1:
                raise ValueError(f"{key}_name 未找到唯一已录入记录；请先录入或用 id。")
            return matches[0]["id"]

        for line_number, row in rows:
            try:
                if None in row:
                    raise ValueError("该行列数多于表头。")
                incoming = {k: v.strip() for k, v in row.items() if v is not None and v.strip()}
                incoming["material_id"] = resolve(incoming, "material", materials)
                incoming["supplier_id"] = resolve(incoming, "supplier", suppliers)
                incoming.pop("material_name", None)
                incoming.pop("supplier_name", None)
                if not incoming.get("source_id") and source_id:
                    incoming["source_id"] = source_id
                if incoming.get("tiers"):
                    incoming["tiers"] = json.loads(incoming["tiers"])
                incoming["document_id"] = document["id"]
                incoming["locator"] = f"{document['filename']} 第 {line_number} 行" + (
                    f" · {incoming['locator']}" if incoming.get("locator") else "")
                record = store.write(ws, "quotes", validate(ws, "quotes", incoming))
                imported.append({"row": line_number, "id": record["id"], "quote": record})
            except (ValueError, HTTPException) as exc:
                detail = exc.detail if isinstance(exc, HTTPException) else str(exc)
                issues.append({"row": line_number, "message": detail})
        return {"imported": imported, "imported_count": len(imported), "issues": issues, "document": document}

    @api.post("/api/quotes/{quote_id}/review")
    def review_quote(quote_id: str, payload: dict = Body(...), workspace: str = "local"):
        ws = globals_workspace(workspace)
        previous = get(ws, "quotes", quote_id)
        revision = require_revision(payload)
        if payload.get("decision") not in {"approved", "rejected"}:
            raise HTTPException(422, "decision 必须是 approved 或 rejected。")
        if not isinstance(payload.get("note", ""), str) or len(payload.get("note", "")) > 20000:
            raise HTTPException(422, "审核备注无效。")
        return store.write(ws, "quotes", {"status": payload["decision"], "review_note": payload.get("note", ""),
                                          "reviewed_at": now()}, quote_id, revision, "review")

    @api.get("/api/quotes/{quote_id}/versions")
    def quote_versions(quote_id: str, workspace: str = "local"):
        current = get(workspace, "quotes", quote_id)
        return [get(workspace, "quotes", quote_id, revision) for revision in range(1, current["revision"] + 1)]

    @api.post("/api/sources/{source_id}/check")
    def check_source(source_id: str, payload: dict = Body(default={}), workspace: str = "local"):
        previous = get(workspace, "sources", source_id)
        revision = require_revision(payload)
        due = next((q for q in queue(workspace) if q["type"] == "source" and q["id"] == source_id), None)
        return store.write(workspace, "sources", {"check_status": "due" if due else "current",
                                                  "checked_locally_at": now()}, source_id, revision, "local_check")

    @api.post("/api/sources/{source_id}/fetch")
    def fetch_source(source_id: str, payload: dict = Body(default={}), workspace: str = "local"):
        ws = globals_workspace(workspace)
        source = get(ws, "sources", source_id)
        revision = require_revision(payload)
        if revision != source["revision"]:
            raise Conflict("内容已变更，请刷新后重试。")
        if not source["url"]:
            raise HTTPException(422, "此来源没有公共 URL。")
        with fetch_lock:
            timestamp = time.monotonic()
            if timestamp - fetched_at.get((ws, source_id), -1000) < 30:
                raise HTTPException(429, "同一来源每 30 秒最多读取一次。")
            fetched_at[(ws, source_id)] = timestamp
        save_body = source["rights"] == "private_copy"
        fetched = fetch_public(source["url"], save_body)
        document = None
        same_content = False
        content_hash = source.get("content_sha256")
        if save_body:
            content_hash = digest(fetched["body"])
            fetched["sha256"] = content_hash
            same_content = content_hash == (source.get("content_sha256") or source.get("last_fetch", {}).get("sha256"))
            document = next((doc for doc in store.list(ws, "documents") if doc.get("source_id") == source_id
                             and doc["sha256"] == content_hash and doc["kind"] == "source_fetch"), None)
            if document is None:
                document = save_document(ws, f"source-{source_id}.html", fetched["body"], "source_fetch", source_id,
                                         parsed={"text": fetched["body"].decode("utf-8", errors="replace")[:500000],
                                                 "extraction_status": "raw_web_text", "locator": fetched["url"],
                                                 "warnings": ["网页原文是未审核资料，不能自动证明报价或厂商能力。"]})
        metadata = {k: v for k, v in fetched.items() if k != "body"}
        result = store.write(ws, "sources", {"last_checked_at": now(), "last_fetch": metadata,
                                             "content_sha256": content_hash,
                                             "new_content_status": source.get("new_content_status", "pending") if same_content else ("pending" if save_body else "link_only")},
                             source_id, revision, "fetch")
        return {"source": result, "document": document, "mode": fetched["mode"],
                "content_changed": save_body and not same_content,
                "notice": "仅更新来源记录；已有报价日期与审核状态未变更。"}

    @api.post("/api/projects/{project_id}/drawings")
    async def upload_drawing(project_id: str, file: UploadFile = File(...), workspace: str = "local"):
        from .drawings import parse_drawing
        ws = globals_workspace(workspace)
        get(ws, "projects", project_id)
        raw = await file_bytes(file)
        suffix = Path(file.filename or "").suffix.lower()
        if suffix not in {".pdf", ".dxf", ".dwg"}:
            raise HTTPException(422, "图纸只接受 PDF 或 DXF。DWG 仅留存原件。")
        document = save_document(ws, file.filename, raw, "drawing")
        if suffix == ".dwg":
            return JSONResponse(status_code=422, content={"detail": "DWG 已保留原件，尚无合规转换器；请导出 DXF 后导入。", "document": document})
        try:
            parsed = parse_drawing(document_path(ws, document))
        except ValueError as exc:
            raise HTTPException(422, {"message": str(exc), "document": document}) from exc
        return store.write(ws, "drawings", {**parsed, "project_id": project_id, "document_id": document["id"],
                                            "filename": document["filename"]})

    @api.patch("/api/drawings/{drawing_id}")
    def update_drawing(drawing_id: str, payload: dict = Body(...), workspace: str = "local"):
        from .drawings import geometry_area
        previous = get(workspace, "drawings", drawing_id)
        revision = require_revision(payload)
        editable = {"unit", "scale_factor", "scale_confirmed", "regions"}
        if set(payload) - editable - READONLY:
            raise HTTPException(422, "存在不可修改的图纸字段。")
        data = {**previous, **{k: v for k, v in payload.items() if k in editable}}
        if not isinstance(data["scale_confirmed"], bool):
            raise HTTPException(422, "scale_confirmed 须为布尔值。")
        factor = numeric(data.get("scale_factor"), allow_none=True, positive=True)
        if data["scale_confirmed"] and factor is None:
            raise HTTPException(422, "确认比例前须输入比例系数。")
        if not isinstance(data["regions"], list) or len(data["regions"]) > 1000:
            raise HTTPException(422, "区域列表无效或超过 1,000 项。")
        regions = []
        for region in data["regions"]:
            if not isinstance(region, dict) or not isinstance(region.get("points"), list) or len(region["points"]) > 5000:
                raise HTTPException(422, "区域几何无效。")
            if not isinstance(region.get("confirmed", False), bool):
                raise HTTPException(422, "区域确认值须为布尔值。")
            if region.get("confirmed") and not data["scale_confirmed"]:
                raise HTTPException(422, "须先确认比例，再确认区域。")
            # Validate closure and self-intersection even before a scale is known.
            validated_area = geometry_area(region["points"], factor or "1")
            area = validated_area if factor is not None else None
            regions.append({"id": region.get("id") or uuid4().hex, "name": str(region.get("name", ""))[:200],
                            "points": region["points"], "area": area, "confirmed": region.get("confirmed", False),
                            "page": int(region.get("page", 1))})
        if len({r["id"] for r in regions}) != len(regions):
            raise HTTPException(422, "区域 id 重复。")
        updates = {"unit": str(data["unit"])[:30], "scale_factor": factor,
                   "scale_confirmed": data["scale_confirmed"], "regions": regions}
        operations = [{"collection": "drawings", "data": updates, "entity_id": drawing_id,
                       "expected_revision": revision}]
        def geometry_signature(value):
            return {r["id"]: (r["points"], r.get("page", 1), r.get("confirmed", False)) for r in value}
        old_factor = previous.get("scale_factor")
        scale_changed = (factor is None) != (old_factor is None) or (factor is not None and old_factor is not None and Decimal(factor) != Decimal(old_factor))
        changed = (scale_changed or data["scale_confirmed"] != previous["scale_confirmed"]
                   or geometry_signature(regions) != geometry_signature(previous["regions"]))
        if changed:
            for project in store.list(workspace, "projects"):
                affected = False
                for line in project["lines"]:
                    if line.get("drawing_id") == drawing_id:
                        affected = True
                        line["quantity"] = None
                        line["notes"] = (line.get("notes", "") + " · 图纸尺度或区域已变更，须重新确认净量").strip(" ·")
                if affected:
                    operations.append({"collection": "projects", "data": {"lines": project["lines"]},
                                       "entity_id": project["id"], "expected_revision": project["revision"],
                                       "action": "drawing_invalidated"})
        else:
            # Names/metadata don't change the measured geometry. Advance their bound revision.
            for project in store.list(workspace, "projects"):
                affected = False
                for line in project["lines"]:
                    if line.get("drawing_id") == drawing_id:
                        line["drawing_revision"] = previous["revision"] + 1
                        affected = True
                if affected:
                    operations.append({"collection": "projects", "data": {"lines": project["lines"]},
                                       "entity_id": project["id"], "expected_revision": project["revision"],
                                       "action": "drawing_metadata_updated"})
        return store.write_many(workspace, operations)[0]

    def preview_record(drawing_id, workspace, expected_revision):
        drawing = get(workspace, "drawings", drawing_id)
        if expected_revision is not None and expected_revision != drawing["revision"]:
            raise Conflict("图纸版本已变化，请刷新底图与区域后重试。")
        document = get(workspace, "documents", drawing["document_id"])
        return drawing, document_path(workspace, document)

    def ensure_preview_revision(drawing, workspace):
        # Rendering can take time. Reject concurrent edits rather than sending a
        # completed stale image/view under an apparently accepted revision.
        current = get(workspace, "drawings", drawing["id"])
        if current["revision"] != drawing["revision"]:
            raise Conflict("图纸版本在渲染期间已变化，请刷新底图与区域后重试。")

    @api.get("/api/drawings/{drawing_id}/view")
    def drawing_original_view(drawing_id: str, workspace: str = "local",
                              expected_revision: int | None = Query(None, ge=1)):
        from .drawings import drawing_view
        drawing, path = preview_record(drawing_id, workspace, expected_revision)
        metadata = drawing_view(path)
        ensure_preview_revision(drawing, workspace)
        return JSONResponse(content={"drawing_id": drawing["id"], "revision": drawing["revision"], "filename": drawing["filename"],
                "format": drawing["format"], "document_id": drawing["document_id"], **metadata},
            headers={"Cache-Control": "no-store", "X-Drawing-Revision": str(drawing["revision"]),
                     "X-Content-Type-Options": "nosniff"})

    @api.get("/api/drawings/{drawing_id}/preview")
    def drawing_preview(drawing_id: str, page: int = Query(1, ge=1), workspace: str = "local",
                        expected_revision: int | None = Query(None, ge=1)):
        from .drawings import render_dxf_page, render_pdf_page
        drawing, path = preview_record(drawing_id, workspace, expected_revision)
        if drawing["format"].lower() == "pdf":
            content, media_type = render_pdf_page(path, page), "image/png"
        elif drawing["format"].lower() == "dxf":
            content, _, _ = render_dxf_page(path, page)
            if content is None:
                raise HTTPException(422, "原文件没有可安全绘制的可见对象，无法提供底图。")
            media_type = "image/svg+xml"
        else:
            raise HTTPException(422, "当前格式不支持预览；DWG 须从原软件导出 DXF。")
        ensure_preview_revision(drawing, workspace)
        return Response(content, media_type=media_type, headers={"X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store", "X-Drawing-Revision": str(drawing["revision"]),
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox"})

    def dependencies(ws, project):
        materials = store.list(ws, "materials")
        quotes = store.list(ws, "quotes")
        # Historical quotes are immutable. Preserve the same ID with its requested revision.
        # Multiple pinned revisions of one quote in one project are disallowed explicitly.
        frozen, frozen_materials = {}, {}
        for line in project["lines"]:
            if line.get("material_id"):
                material = get(ws, "materials", line["material_id"], line.get("material_revision"))
                if material["id"] in frozen_materials and frozen_materials[material["id"]]["revision"] != material["revision"]:
                    raise HTTPException(422, "同一项目同一材料须使用同一冻结版本；请复制独立材料比较。")
                frozen_materials[material["id"]] = material
            if line.get("drawing_id"):
                drawing = get(ws, "drawings", line["drawing_id"])
                if line.get("drawing_revision") != drawing["revision"]:
                    line["quantity"] = None
                    line["notes"] = "图纸版本已变化，须重新确认净量"
                check_drawing_quantity(drawing, line)
            if line.get("quote_id"):
                record = get(ws, "quotes", line["quote_id"], line.get("quote_revision"))
                if record["id"] in frozen and frozen[record["id"]]["revision"] != record["revision"]:
                    raise HTTPException(422, "同一项目同一报价须使用同一冻结版本；请复制成独立报价比较。")
                frozen[record["id"]] = record
        quotes = [frozen.get(quote["id"], quote) for quote in quotes]
        materials = [frozen_materials.get(material["id"], material) for material in materials]
        return materials, quotes, store.list(ws, "suppliers")

    @api.post("/api/projects/{project_id}/estimate")
    def estimate(project_id: str, workspace: str = "local"):
        from .engine import estimate_project
        project = get(workspace, "projects", project_id)
        materials, quotes, suppliers = dependencies(workspace, project)
        result = estimate_project(project, materials, quotes, suppliers)
        result["computed_at"] = now()
        result["snapshot"] = {"project": project, "materials": materials, "quotes": quotes, "suppliers": suppliers}
        return store.write(workspace, "estimates", result, action="estimate")

    @api.post("/api/projects/{project_id}/estimate/preview")
    def estimate_preview(project_id: str, payload: dict = Body(...), workspace: str = "local"):
        from .engine import estimate_project
        project = get(workspace, "projects", project_id)
        if require_revision(payload) != project["revision"]:
            raise Conflict("项目基线已变化，请刷新草稿。")
        if set(payload) - {"expected_revision", "lines"}:
            raise HTTPException(422, "草稿概算只支持 lines。")
        draft = {**project, **validate(workspace, "projects", payload, project)}
        materials, quotes, suppliers = dependencies(workspace, draft)
        return {**estimate_project(draft, materials, quotes, suppliers), "preview": True,
                "base_revision": project["revision"], "computed_at": now()}

    @api.post("/api/projects/{project_id}/compare")
    def compare(project_id: str, workspace: str = "local"):
        from .engine import compare_project
        project = get(workspace, "projects", project_id)
        materials, _, suppliers = dependencies(workspace, project)
        current_quotes = store.list(workspace, "quotes")
        result = compare_project(project, materials, current_quotes, suppliers)
        result["computed_at"] = now()
        result["project_revision"] = project["revision"]
        result["snapshot"] = {"project": project, "materials": materials, "quotes": current_quotes, "suppliers": suppliers}
        return store.write(workspace, "comparisons", result)

    @api.get("/api/projects/{project_id}/comparisons")
    def comparisons(project_id: str, workspace: str = "local"):
        get(workspace, "projects", project_id)
        return [item for item in store.list(workspace, "comparisons") if item["project_id"] == project_id]

    @api.get("/api/projects/{project_id}/estimates")
    def estimates(project_id: str, workspace: str = "local"):
        get(workspace, "projects", project_id)
        return [item for item in store.list(workspace, "estimates") if item["project_id"] == project_id]

    @api.get("/api/projects/{project_id}/export")
    def export(project_id: str, format: Literal["csv", "json"] = "json", workspace: str = "local"):
        project = get(workspace, "projects", project_id)
        history = estimates(project_id, workspace)
        latest = next((entry for entry in reversed(history) if entry["project_revision"] == project["revision"]), None)
        result = {"workspace": workspace, "synthetic": workspace == "demo", "project": project,
                  "estimates": history, "comparisons": comparisons(project_id, workspace), "exported_at": now(),
                  "notice": "本地 Alpha，报价与来源需人工审核。", "current_estimate_id": latest["id"] if latest else None}
        if format == "json":
            # JSON preserves data faithfully; it does not execute spreadsheet formulas.
            return Response(json.dumps(result, ensure_ascii=False, indent=2), media_type="application/json",
                            headers={"Content-Disposition": f'attachment; filename="project-{project_id}.json"'})
        out = io.StringIO()
        writer = csv.writer(out)
        fields = ["id", "room", "name", "surface_type", "material_id", "quote_id", "quote_revision", "quantity",
                  "unit", "waste_rate", "merge_group", "batch", "delivery_batch", "purchase_override", "notes",
                  "material_revision", "drawing_revision", "row_type", "estimate_id", "status", "amount", "issues",
                  "net_quantity", "required_quantity", "purchase_quantity", "pack_count", "unit_price", "known_subtotal", "total",
                  "material_name", "material_sku", "material_spec", "supplier_name", "currency"]
        snapshot = latest.get("snapshot", {}) if latest else {}
        frozen_materials = {item["id"]: item for item in snapshot.get("materials", [])}
        frozen_quotes = {item["id"]: item for item in snapshot.get("quotes", [])}
        frozen_suppliers = {item["id"]: item for item in snapshot.get("suppliers", [])}

        def identity(row):
            material = quote = supplier = None
            if row.get("material_id"):
                material = frozen_materials.get(row["material_id"]) if latest else get(
                    workspace, "materials", row["material_id"], row.get("material_revision"))
            if row.get("quote_id"):
                quote = frozen_quotes.get(row["quote_id"]) if latest else get(
                    workspace, "quotes", row["quote_id"], row.get("quote_revision"))
                if quote and quote.get("supplier_id"):
                    supplier = frozen_suppliers.get(quote["supplier_id"]) if latest else get(
                        workspace, "suppliers", quote["supplier_id"])
            return {"material_name": (material or {}).get("name"), "material_sku": (material or {}).get("sku"),
                    "material_spec": (material or {}).get("spec"), "supplier_name": (supplier or {}).get("name"),
                    "currency": (quote or {}).get("currency", (latest or {}).get("currency", "CNY"))}

        writer.writerow(fields)
        for line in project["lines"]:
            calculated = next((row for row in latest["lines"] if row["line_id"] == line["id"]), {}) if latest else {}
            row = {**line, **calculated, **identity(line), "row_type": "line", "estimate_id": latest["id"] if latest else None,
                   "issues": "；".join(calculated.get("issues", []))}
            writer.writerow([csv_cell(row.get(field)) for field in fields])
        if latest:
            # Group amount is charged once. Line amounts are analytic allocations, not additional charges.
            for group in latest["groups"]:
                row = {**group, **identity(group), "id": group["key"], "row_type": "purchase_group", "estimate_id": latest["id"],
                       "issues": "；".join(group.get("issues", []))}
                writer.writerow([csv_cell(row.get(field)) for field in fields])
            row = {"row_type": "estimate_total", "estimate_id": latest["id"], "status": latest["status"],
                   "known_subtotal": latest["known_subtotal"], "total": latest["total"],
                   "notes": "采购组计费一次；行分摊仅作分析，不与组金额重复相加。"}
            writer.writerow([csv_cell(row.get(field)) for field in fields])
        return Response("\ufeff" + out.getvalue(), media_type="text/csv; charset=utf-8",
                        headers={"Content-Disposition": f'attachment; filename="project-{project_id}.csv"'})

    from .workbench import create_router
    api.include_router(create_router(store, document_path=document_path, material_presentation=material_presentation))
    from .poc import create_router as create_poc_router
    api.include_router(create_poc_router(store))
    from .tectonic import create_tectonic_router
    api.include_router(create_tectonic_router())

    # Generic routes come last so named actions are never interpreted as entity IDs.
    @api.post("/api/{collection}")
    def create_entity(collection: str, payload: dict = Body(...), workspace: str = "local"):
        if collection not in SCHEMAS:
            raise HTTPException(404, "未知实体类型。")
        ws = globals_workspace(workspace)
        return store.write(ws, collection, validate(ws, collection, payload))

    @api.patch("/api/{collection}/{entity_id}")
    def update_entity(collection: str, entity_id: str, payload: dict = Body(...), workspace: str = "local"):
        if collection not in SCHEMAS:
            raise HTTPException(404, "未知实体类型。")
        ws = globals_workspace(workspace)
        previous = get(ws, collection, entity_id)
        revision = require_revision(payload)
        # Metadata about reviews and fetches is retained by Store, never client-writeable.
        if collection == "quotes":
            previous = {k: v for k, v in previous.items() if k not in {"reviewed_at"}}
        return store.write(ws, collection, validate(ws, collection, payload, previous), entity_id, revision)

    @api.get("/api/{collection}/{entity_id}")
    def read_entity(collection: str, entity_id: str, workspace: str = "local"):
        if collection not in SCHEMAS:
            raise HTTPException(404, "未知实体类型。")
        return get(workspace, collection, entity_id)

    dist = ROOT / "client" / "dist"
    if dist.is_dir():
        api.mount("/", StaticFiles(directory=dist, html=True), name="client")
    return api


app = create_app()
