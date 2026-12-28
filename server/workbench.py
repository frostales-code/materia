"""Fixed-region material decisions; immutable catalog snapshots and deterministic costs."""
import csv
import io
import json
from collections import defaultdict
from copy import deepcopy
from decimal import Decimal, InvalidOperation
from html import escape
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, Body, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictInt, StrictStr, ValidationError

from .db import Conflict
from .drawings import drawing_view, export_hatch_dxf, geometry_area
from .engine import estimate_project, fmt, money
from .ingestion import csv_cell


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_max_length=20000)


class Finish(Input):
    id: StrictStr
    code: StrictStr = ""
    name: StrictStr
    material_id: StrictStr | None = None
    material_revision: StrictInt | None = Field(None, ge=1)
    quote_id: StrictStr | None = None
    quote_revision: StrictInt | None = Field(None, ge=1)


class Zone(Input):
    id: StrictStr
    name: StrictStr
    surface_type: Literal["floor", "wall", "ceiling", "other"]
    quantity: StrictStr | None = None
    unit: Literal["m2", "L", "piece"] = "m2"
    waste_rate: StrictStr = "0"
    finish_id: StrictStr
    locked: StrictBool = False
    points: list[list[float]] | None = None
    drawing_id: StrictStr | None = None
    drawing_revision: StrictInt | None = Field(None, ge=1)
    page: StrictInt | None = Field(None, ge=1)
    region_id: StrictStr | None = None
    batch: StrictStr = ""
    delivery_batch: StrictStr = ""
    purchase_override: StrictStr | None = None
    hatch_color: StrictStr = Field(default="#6F8FA6", pattern=r"^#[0-9a-fA-F]{6}$")
    hatch_pattern: Literal["solid", "diagonal", "cross", "dots"] = "solid"


class Fact(Input):
    material_id: StrictStr
    material_revision: StrictInt = Field(ge=1)
    metric: StrictStr
    label: StrictStr
    value: StrictStr | None = None
    unit: StrictStr = ""
    method: StrictStr = ""
    standard: StrictStr = ""
    state: Literal["known", "unknown", "conflict"]
    source: StrictStr = ""
    locator: StrictStr = ""
    reviewed: StrictBool = False


class Requirement(Input):
    id: StrictStr
    label: StrictStr
    metric: StrictStr
    operator: Literal["in", "gte", "lte"]
    value: StrictStr
    unit: StrictStr = ""
    method: StrictStr = ""
    standard: StrictStr = ""
    surface_type: Literal["floor", "wall", "ceiling", "other", "all"]


class Patch(Input):
    budget: StrictStr | None = None
    finishes: list[Finish] | None = Field(None, max_length=1000)
    zones: list[Zone] | None = Field(None, max_length=1000)
    attributes: list[Fact] | None = Field(None, max_length=10000)
    requirements: list[Requirement] | None = Field(None, max_length=1000)


class Edit(Input):
    expected_revision: StrictInt = Field(ge=1)
    patch: Patch


class Create(Input):
    project_id: StrictStr | None = None
    demo: StrictBool = False


class RegionImport(Input):
    expected_revision: StrictInt = Field(ge=1)
    drawing_id: StrictStr = Field(min_length=1, max_length=200)
    expected_drawing_revision: StrictInt = Field(ge=1)
    region_ids: list[StrictStr] = Field(min_length=1, max_length=1000)


class CatalogImport(Input):
    expected_revision: StrictInt = Field(ge=1)
    material_id: StrictStr = Field(min_length=1, max_length=200)
    expected_material_revision: StrictInt = Field(ge=1)


def decimal(value, field, nullable=False, maximum=Decimal("1e15")):
    if value is None and nullable:
        return None
    if isinstance(value, bool) or value is None or len(str(value)) > 256:
        raise ValueError(f"{field}: 无效数值")
    try:
        result = Decimal(str(value))
    except (InvalidOperation, ValueError):
        raise ValueError(f"{field}: 无效数值") from None
    if not result.is_finite() or result < 0 or result > maximum or abs(result.adjusted()) > 100:
        raise ValueError(f"{field}: 必须为有限非负数且在允许范围内")
    return result


def signed_decimal(value):
    try:
        result = Decimal(value)
        return result if result.is_finite() and len(value) <= 256 and abs(result) <= Decimal("1e15") and abs(result.adjusted()) <= 100 else None
    except (InvalidOperation, TypeError, ValueError):
        return None


def identified(items, label):
    result = {}
    for item in items:
        if not item.get("id") or item["id"] in result:
            raise ValueError(f"{label} id 缺失或重复")
        result[item["id"]] = item
    return result


def parse(model, payload):
    try:
        return model.model_validate(payload)
    except ValidationError as exc:
        raise HTTPException(422, str(exc)) from exc


def validate(board):
    decimal(board["budget"], "budget", nullable=True)
    finishes = identified(board["finishes"], "饰面")
    materials = identified(board["materials"], "材料")
    quotes = identified(board["quotes"], "报价")
    zones = identified(board["zones"], "区域")
    identified(board["requirements"], "要求")
    codes = set()
    for finish in finishes.values():
        if not finish["code"] or finish["code"] in codes or not finish["name"].strip():
            raise ValueError("饰面编号重复/为空，或名称为空")
        codes.add(finish["code"])
        material = materials.get(finish["material_id"])
        if finish["material_id"] is not None:
            if material is None or finish["material_revision"] != material["revision"]:
                raise ValueError("饰面材料及版本不匹配快照")
        elif finish["material_revision"] is not None:
            raise ValueError("没有材料不能指定版本")
        quote = quotes.get(finish["quote_id"])
        if finish["quote_id"] is not None:
            if quote is None or finish["quote_revision"] != quote["revision"]:
                raise ValueError("饰面报价及版本不匹配快照")
            if not material or quote["material_id"] != material["id"] or quote.get("material_revision") != material["revision"]:
                raise ValueError("报价绑定的材料及规格版本不匹配")
        elif finish["quote_revision"] is not None:
            raise ValueError("没有报价不能指定版本")
    seen_sources = set()
    for zone in zones.values():
        if zone["finish_id"] not in finishes:
            raise ValueError("区域引用的饰面不存在")
        decimal(zone["quantity"], "quantity", nullable=True)
        decimal(zone["waste_rate"], "waste_rate", maximum=Decimal(1))
        decimal(zone.get("purchase_override"), "purchase_override", nullable=True)
        if zone.get("points"):
            geometry_area(zone["points"], "1")
        if zone.get("drawing_id"):
            if not zone.get("drawing_revision") or not zone.get("region_id"):
                raise ValueError("图纸来源必须绑定版本和区域")
            key = (zone["drawing_id"], zone.get("page"), zone["region_id"], zone["surface_type"])
            if key in seen_sources:
                raise ValueError("同一来源表面区域不能重复计量")
            seen_sources.add(key)
        elif zone.get("drawing_revision") is not None or zone.get("region_id") is not None:
            raise ValueError("区域来源链接不完整")
    fact_keys = set()
    for fact in board["attributes"]:
        material = materials.get(fact["material_id"])
        if material is None or fact["material_revision"] != material["revision"]:
            raise ValueError("属性必须绑定快照中的材料及版本")
        if not fact["metric"].strip() or not fact["label"].strip():
            raise ValueError("属性指标与名称不能为空")
        if fact["state"] == "known" and (fact["value"] is None or not fact["value"].strip()):
            raise ValueError("已知属性必须有值")
        if fact["state"] == "unknown" and fact["value"] is not None:
            raise ValueError("未知属性的值必须为 null")
        if fact["value"] is not None:
            try:
                numeric_value = Decimal(fact["value"])
            except InvalidOperation:
                numeric_value = None  # Categorical evidence is valid; there is no rank inference.
            if numeric_value is not None and signed_decimal(fact["value"]) is None:
                raise ValueError("属性数值必须有限且在允许范围内")
        key = tuple(fact.get(field) for field in ["material_id", "material_revision", "metric", "unit", "method", "standard", "source", "locator", "value", "state"])
        if key in fact_keys:
            raise ValueError("属性证据重复")
        fact_keys.add(key)
    for requirement in board["requirements"]:
        if not all(requirement[field].strip() for field in ["id", "label", "metric", "value"]):
            raise ValueError("要求 id/名称/指标/目标值不能为空")
        if requirement["operator"] in {"gte", "lte"} and signed_decimal(requirement["value"]) is None:
            raise ValueError("数值要求必须使用有限数值")
        if requirement["operator"] == "in" and not all(value.strip() for value in requirement["value"].split(",")):
            raise ValueError("允许值列表不能包含空项")


def aggregate(statuses):
    statuses = set(statuses)
    return next((s for s in ["conflict", "fails", "insufficient"] if s in statuses), "meets" if "meets" in statuses else "not_configured")


def check_material(board, material_id, surface=None):
    requirements = [r for r in board["requirements"] if surface is None or r["surface_type"] in {surface, "all"}]
    material = next((m for m in board["materials"] if m["id"] == material_id), {})
    checks = []
    for requirement in requirements:
        matching = [f for f in board["attributes"] if f["material_id"] == material_id and f["material_revision"] == material.get("revision") and f["metric"] == requirement["metric"]]
        applicable = [f for f in matching if all(f[field] == requirement[field] for field in ["unit", "method", "standard"])]
        usable = [f for f in applicable if f["reviewed"] and f["state"] == "known" and f["source"].strip() and f["locator"].strip() and f["method"].strip() and f["standard"].strip()]
        status, actual, reason = "insufficient", None, "缺少已复核、标准/方法/单位一致且有出处定位的证据"
        evidence = usable[0] if usable else applicable[0] if applicable else matching[0] if matching else {}
        if any(f["state"] == "conflict" for f in applicable) or len({f["value"] for f in usable}) > 1:
            status, reason = "conflict", "适用证据存在冲突，需人工复核"
        elif usable:
            actual = usable[0]["value"]
            if requirement["operator"] == "in":
                passes = actual.strip() in {v.strip() for v in requirement["value"].split(",")}
            else:
                value, target = signed_decimal(actual), signed_decimal(requirement["value"])
                passes = None if value is None else value >= target if requirement["operator"] == "gte" else value <= target
            if passes is not None:
                status, reason = ("meets", "本项项目要求检查通过") if passes else ("fails", "证据值不满足本项项目要求")
            else:
                reason = "证据值不是可比较的有限数值"
        checks.append({"requirement_id": requirement["id"], "label": requirement["label"], "metric": requirement["metric"], "status": status, "actual": actual, "expected": requirement["value"], "reason": reason, "source": evidence.get("source", ""), "locator": evidence.get("locator", ""), "surface_type": requirement["surface_type"]})
    return {"status": aggregate(c["status"] for c in checks), "checks": checks, "surface_scope": surface or "configured_requirements"}


def effective_board(store, workspace, saved):
    board = deepcopy(saved)
    for material in board["materials"]:
        for key, value in {"image_url": "", "image_source": "", "image_kind": "none", "tags": []}.items():
            material.setdefault(key, deepcopy(value))
    for zone in board["zones"]:
        zone.setdefault("hatch_color", "#6F8FA6")
        zone.setdefault("hatch_pattern", "solid")
    warnings = []
    if board["project_id"]:
        project = store.get(workspace, "projects", board["project_id"])
        if not project or project["revision"] != board["project_revision"]:
            warnings.append("源项目已变化或不存在；当前工作台仍使用冻结快照")
        for collection, label in [("materials", "材料"), ("quotes", "报价"), ("suppliers", "供应商")]:
            for snapshot in board[collection]:
                current = store.get(workspace, collection, snapshot["id"])
                if not current or current["revision"] != snapshot["revision"]:
                    warnings.append(f"源{label} {snapshot.get('name', snapshot['id'])} 已变化或不存在；仍使用冻结版本 {snapshot['revision']}")
    for zone in board["zones"]:
        if not zone.get("drawing_id"):
            continue
        drawing = store.get(workspace, "drawings", zone["drawing_id"])
        region = next((r for r in (drawing or {}).get("regions", []) if r["id"] == zone["region_id"]), None)
        valid = bool(drawing and drawing.get("project_id") == board["project_id"] and drawing["revision"] == zone["drawing_revision"] and drawing.get("scale_confirmed") and drawing.get("scale_factor") and region and region.get("confirmed") and zone["unit"] == "m2" and zone["quantity"] is not None)
        try:
            if valid:
                area = decimal(region.get("area"), "area")
                measured = Decimal(geometry_area(region["points"], drawing["scale_factor"]))
                valid = area > 0 and money(measured) == money(area) and (zone["quantity"] is None or Decimal(zone["quantity"]) == area)
        except (ValueError, InvalidOperation, KeyError):
            valid = False
        if not valid:
            zone["quantity"] = None
            zone["points"] = None
            warnings.append(f"{zone['name']}：图纸版本、尺度、区域确认或面积已失效，净量须重新确认")
    return board, warnings


def compute(board, warnings=None):
    finishes = {f["id"]: f for f in board["finishes"]}
    project = {k: board[k] for k in ["id", "revision", "as_of", "region", "budget", "estimate_mode", "cost_boundary"]}
    project["lines"] = []
    for zone in board["zones"]:
        line = {**zone, **{k: finishes[zone["finish_id"]][k] for k in ["material_id", "material_revision", "quote_id", "quote_revision"]}}
        line["merge_group"] = json.dumps([line.get(k) for k in ["material_id", "quote_id", "quote_revision", "batch", "delivery_batch", "unit"]], ensure_ascii=False)
        project["lines"].append(line)
    estimate = estimate_project(project, board["materials"], board["quotes"], board["suppliers"])
    estimate["project_id"] = board["project_id"]
    compliance = {z["id"]: check_material(board, finishes[z["finish_id"]]["material_id"], z["surface_type"]) for z in board["zones"]}
    candidates = {m["id"]: check_material(board, m["id"]) for m in board["materials"]}
    candidates_by_surface = {surface: {m["id"]: check_material(board, m["id"], surface) for m in board["materials"]} for surface in {z["surface_type"] for z in board["zones"]}}
    rows = {r["line_id"]: r for r in estimate["lines"]}
    materials = {m["id"]: m for m in board["materials"]}
    grouped = defaultdict(list)
    for zone in board["zones"]:
        grouped[(zone["finish_id"], zone["unit"])].append(zone)
    schedule = []
    for (finish_id, unit), zones in grouped.items():
        finish = finishes[finish_id]
        material = materials.get(finish["material_id"], {})
        ids = {z["id"] for z in zones}
        known = sum((Decimal(rows[z["id"]]["known_amount"] or "0") for z in zones), Decimal(0))
        statuses = {rows[z["id"]]["status"] for z in zones}
        status = "complete" if statuses == {"complete"} else "blocked" if statuses == {"blocked"} else "partial"
        quantities = [z["quantity"] for z in zones]
        net = None if any(q is None for q in quantities) else sum((Decimal(q) for q in quantities), Decimal(0))
        purchase = Decimal(0)
        purchase_known = True
        for group in estimate["groups"]:
            members = ids.intersection(group["line_ids"])
            if not members:
                continue
            if group["purchase_quantity"] is None or group["net_quantity"] is None:
                purchase_known = False
                continue
            quantity = sum((Decimal(z["quantity"]) for z in zones if z["id"] in members), Decimal(0))
            denominator = Decimal(group["net_quantity"])
            purchase += Decimal(group["purchase_quantity"]) * quantity / denominator if denominator else Decimal(0)
        schedule.append({"finish_id": finish_id, "code": finish["code"], "name": finish["name"], "material_name": material.get("name", "待选材料"), "spec": material.get("spec", ""), "zone_ids": [z["id"] for z in zones], "net_quantity": fmt(net), "unit": unit, "amount": fmt(money(known)) if status == "complete" else None, "known_amount": fmt(money(known)), "status": status, "compliance_status": aggregate(compliance[z["id"]]["status"] for z in zones), "purchase_quantity": fmt(purchase) if purchase_known else None, "purchase_unit": material.get("unit", ""), "purchase_note": "兼容采购组按净量分摊，仅用于汇总；实际采购见采购组"})
    area_zones = [z for z in board["zones"] if z["unit"] == "m2"]
    area = None if not area_zones or any(z["quantity"] is None for z in area_zones) else fmt(sum((Decimal(z["quantity"]) for z in area_zones), Decimal(0)))
    budget_gap = fmt(Decimal(board["budget"]) - Decimal(estimate["total"])) if board["budget"] is not None and estimate["total"] is not None else None
    return {"estimate": estimate, "budget_gap": budget_gap, "area": area, "compliance": compliance, "candidates": candidates, "candidates_by_surface": candidates_by_surface, "schedule": schedule, "warnings": list(dict.fromkeys((warnings or []) + estimate["warnings"] + ["要求检查仅覆盖已配置的项目要求，不代表完整法规合规"]))}


def assign_codes(board):
    used = {f["code"] for f in board["finishes"] if f["code"]}
    for finish in board["finishes"]:
        if finish["code"]:
            continue
        surface = next((z["surface_type"] for z in board["zones"] if z["finish_id"] == finish["id"]), "other")
        prefix = {"floor": "FL", "wall": "WL", "ceiling": "CL", "other": "OT"}[surface]
        serial = 1
        while f"{prefix}-{serial:03d}" in used:
            serial += 1
        finish["code"] = f"{prefix}-{serial:03d}"
        used.add(finish["code"])


def import_project(store, workspace, project):
    materials = {m["id"]: m for m in store.list(workspace, "materials")}
    quotes = {q["id"]: q for q in store.list(workspace, "quotes")}
    pinned_materials, pinned_quotes = {}, {}
    finishes, zones, assignments = [], [], {}
    for line in project["lines"]:
        for field, collection, target in [("material", "materials", pinned_materials), ("quote", "quotes", pinned_quotes)]:
            entity_id = line.get(field + "_id")
            if not entity_id:
                continue
            entity = store.get(workspace, collection, entity_id, line.get(field + "_revision"))
            if entity is None:
                raise ValueError("项目引用的材料/报价版本不存在")
            if entity_id in target and target[entity_id]["revision"] != entity["revision"]:
                raise ValueError("一个工作台不能同时采用同一材料/报价的多个版本")
            target[entity_id] = entity
        key = tuple(line.get(k) for k in ["surface_type", "material_id", "quote_id", "material_revision", "quote_revision"])
        if key not in assignments:
            finish_id = uuid4().hex
            assignments[key] = finish_id
            finishes.append({"id": finish_id, "code": "", "name": line.get("name") or "未命名饰面", "material_id": line.get("material_id"), "material_revision": pinned_materials.get(line.get("material_id"), {}).get("revision"), "quote_id": line.get("quote_id"), "quote_revision": pinned_quotes.get(line.get("quote_id"), {}).get("revision")})
        zone = {"id": line["id"], "name": line.get("room") or line.get("name") or "未命名区域", "surface_type": line.get("surface_type") or "other", "quantity": line.get("quantity"), "unit": line.get("unit", "m2"), "waste_rate": line.get("waste_rate", "0"), "finish_id": assignments[key], "locked": False, **{k: line.get(k) for k in ["drawing_id", "drawing_revision", "region_id", "purchase_override"]}, "batch": line.get("batch", ""), "delivery_batch": line.get("delivery_batch", "")}
        drawing = store.get(workspace, "drawings", zone["drawing_id"]) if zone["drawing_id"] else None
        region = next((r for r in (drawing or {}).get("regions", []) if r["id"] == zone["region_id"]), None)
        if region:
            zone.update({"points": region.get("points"), "page": region.get("page", 1)})
        zones.append(parse(Zone, zone).model_dump())
    materials.update(pinned_materials)
    quotes.update(pinned_quotes)
    return {"name": project["name"] + " · 选材与预算", "synthetic": bool(project.get("synthetic", False) or workspace == "demo"), "project_id": project["id"], "project_revision": project["revision"], **{k: project.get(k) for k in ["as_of", "region", "budget", "estimate_mode", "cost_boundary"]}, "materials": list(materials.values()), "quotes": list(quotes.values()), "suppliers": store.list(workspace, "suppliers"), "finishes": finishes, "zones": zones, "attributes": [], "requirements": []}


def demo_board(store):
    # Independent fixture: never depend on an edited legacy demo project or catalog.
    supplier = {"id": uuid4().hex, "revision": 1, "name": "合成样本供应商（非真实厂商）", "region": "示例地区", "synthetic": True}
    tiles = [{"id": uuid4().hex, "revision": 1, "name": "合成样本 · " + name, "category": "tile", "sku": f"SYN-TILE-{index}", "spec": "600×600 mm；合成演示规格", "unit": "m2", "pack_size": "1.44", "pack_unit": "箱", "coverage_rate": None, "coverage_basis": None, "coat_count": None, "color": "灰", "notes": "合成，非真实产品", "synthetic": True} for index, name in enumerate(["浅灰哑光地砖", "深灰防滑地砖", "待补证地砖"], 1)]
    quotes = [{"id": uuid4().hex, "revision": 1, "material_id": m["id"], "material_revision": 1, "supplier_id": supplier["id"], "unit_price": price, "price_unit": "m2", "price_kind": "reference", "quoted_on": "2026-10-01", "valid_until": "2026-12-31", "currency": "CNY", "region": "示例地区", "moq": "0", "tiers": [], "tax_mode": "included", "tax_rate": None, "freight": "0", "scope": "material", "status": "approved", "locator": "合成演示值，不是市场价格", "synthetic": True} for m, price in zip(tiles, ["80", "25", "48"])]
    board = {"name": "合成示例 · 咖啡店地面选材", "synthetic": True, "project_id": None, "project_revision": None, "budget": "8000", "as_of": "2026-10-07", "region": "示例地区", "cost_boundary": "landed", "estimate_mode": "reference", "materials": tiles, "quotes": quotes, "suppliers": [supplier]}
    third = tiles[2]
    board["finishes"] = []
    board["zones"] = []
    for index, (name, quantity, points) in enumerate([("客区", "42", [[0,0],[7,0],[7,6],[0,6],[0,0]]), ("吧台区", "18", [[7,0],[10,0],[10,6],[7,6],[7,0]]), ("入口区", "8", [[0,6],[4,6],[4,8],[0,8],[0,6]])]):
        material = tiles[0] if index != 1 else tiles[1]
        quote = next(q for q in board["quotes"] if q["material_id"] == material["id"] and q["status"] == "approved")
        finish_id = uuid4().hex
        board["finishes"].append({"id": finish_id, "code": "", "name": name + "地面", "material_id": material["id"], "material_revision": material["revision"], "quote_id": quote["id"], "quote_revision": quote["revision"]})
        board["zones"].append(parse(Zone, {"id": uuid4().hex, "name": name, "surface_type": "floor", "quantity": quantity, "unit": "m2", "waste_rate": "0.08", "finish_id": finish_id, "points": points}).model_dump())
    board["requirements"] = [{"id": uuid4().hex, "label": "演示防滑要求", "metric": "slip", "operator": "in", "value": "B", "unit": "grade", "method": "SYN-METHOD", "standard": "SYN-STANDARD（合成，非真实标准）", "surface_type": "floor"}]
    board["attributes"] = [{"material_id": m["id"], "material_revision": m["revision"], "metric": "slip", "label": "演示防滑等级", "value": value, "unit": "grade", "method": "SYN-METHOD", "standard": "SYN-STANDARD（合成，非真实标准）", "state": "known" if value else "unknown", "source": "合成属性样本，非真实检测资料", "locator": "合成演示记录", "reviewed": bool(value)} for m, value in [(tiles[0], "B"), (tiles[1], "C"), (third, None)]]
    return board


def apply_patch(saved, payload):
    edit = parse(Edit, payload)
    if edit.expected_revision != saved["revision"]:
        raise Conflict("工作台基线已变化，请刷新草稿。")
    changes = edit.patch.model_dump(exclude_unset=True)
    if any(changes.get(field) is None for field in ["finishes", "zones", "attributes", "requirements"] if field in changes):
        raise ValueError("列表不能为 null")
    board = {**deepcopy(saved), **changes}
    old_finishes = identified(saved["finishes"], "饰面")
    new_finishes = identified(board["finishes"], "饰面")
    if old_finishes.keys() - new_finishes.keys():
        raise ValueError("P1 不支持删除已有饰面")
    for finish_id, finish in new_finishes.items():
        if finish_id in old_finishes:
            if finish["code"] != old_finishes[finish_id]["code"]:
                raise ValueError("已有饰面编号不能修改")
        else:
            try:
                UUID(finish_id)
            except ValueError:
                raise ValueError("新饰面 id 必须是 UUID") from None
            if finish["code"]:
                raise ValueError("新增饰面编号由服务分配")
    old_zones = identified(saved["zones"], "区域")
    new_zones = identified(board["zones"], "区域")
    if old_zones.keys() != new_zones.keys():
        raise ValueError("P1 固定区域不能增删")
    for zone_id, old in old_zones.items():
        new = new_zones[zone_id]
        for key in ("hatch_color", "hatch_pattern"):
            new.setdefault(key, old[key])
        if any(old.get(k) != new.get(k) for k in set(old) | set(new) if k not in {"locked", "finish_id", "hatch_color", "hatch_pattern"}):
            raise ValueError("P1 区域来源、净量和几何不可修改")
        if old["locked"]:
            if old["finish_id"] != new["finish_id"] or old_finishes[old["finish_id"]] != new_finishes[old["finish_id"]] or any(old[key] != new[key] for key in ("hatch_color", "hatch_pattern")):
                raise ValueError("锁定区域不能更换饰面、颜色、图案或替换其材料/报价；请先单独解锁并保存")
    assign_codes(board)
    validate(board)
    return board


def export_content(board, computed, format):
    notice = "合成演示数据 / SYNTHETIC：价格、材料属性及区域仅用于流程演示。" if board["synthetic"] else "项目要求检查仅覆盖已配置范围；不是完整法规合规意见。"
    fields = ["code", "name", "material_name", "spec", "zone_ids", "net_quantity", "unit", "purchase_quantity", "purchase_unit", "known_amount", "amount", "status", "compliance_status"]
    zones = {z["id"]: z for z in board["zones"]}
    def names(ids):
        return "、".join(zones[i]["name"] for i in ids)
    if format == "csv":
        output = io.StringIO()
        writer = csv.writer(output)
        columns = ["workbench", "revision", "synthetic", "notice", "row_type", *fields, "zone_names"]
        writer.writerow(columns)
        def write(row):
            record = {"workbench": board["name"], "revision": board["revision"], "synthetic": str(board["synthetic"]).lower(), "notice": notice, **row}
            writer.writerow([csv_cell(", ".join(record[f]) if isinstance(record.get(f), list) else record.get(f) if record.get(f) is not None else "待确认") for f in columns])
        for row in computed["schedule"]:
            write({**row, "row_type": "finish", "zone_names": names(row["zone_ids"])})
        for group in computed["estimate"]["groups"]:
            write({"row_type": "purchase_group", "code": group["key"], "zone_ids": group["line_ids"], "zone_names": names(group["line_ids"]), "net_quantity": group["net_quantity"], "unit": group.get("net_unit"), "purchase_quantity": group["purchase_quantity"], "purchase_unit": group["unit"], "amount": group["amount"], "known_amount": group["known_amount"], "status": group["status"], "notice": "采购组实际计费；饰面金额为分摊分析，不重复相加。"})
        write({"row_type": "total", "known_amount": computed["estimate"]["known_subtotal"], "amount": computed["estimate"]["total"], "status": computed["estimate"]["status"], "notice": "仅汇总采购组一次；未知金额为待确认，不能按零认定预算达成。"})
        return "\ufeff" + output.getvalue()
    def cell(value):
        return escape(str("待确认" if value is None else value))
    status_labels = {"complete": "计价完整", "partial": "部分已计", "blocked": "待计", "meets": "本范围要求满足", "fails": "不满足", "insufficient": "证据不足", "conflict": "证据冲突", "not_configured": "未配置要求"}
    def display(row, field):
        if field == "zone_ids":
            return names(row[field])
        if field in {"status", "compliance_status"}:
            return status_labels.get(row[field], row[field])
        return row[field]
    rows = "".join("<tr>" + "".join(f"<td>{cell(display(row, f))}</td>" for f in fields) + "</tr>" for row in computed["schedule"])
    group_rows = "".join(f"<tr><td>{cell(g['key'])}</td><td>{cell(names(g['line_ids']))}</td><td>{cell(g['purchase_quantity'])} {cell(g['unit'])}</td><td>{cell(g['amount'])}</td><td>{cell('；'.join(g['issues']))}</td></tr>" for g in computed["estimate"]["groups"])
    checks = "".join(f"<tr><td>{cell(zones[zone_id]['name'])}</td><td>{cell(check['label'])}</td><td>{cell(check['actual'])}</td><td>{cell(check['expected'])}</td><td>{cell(status_labels.get(check['status'], check['status']))}</td><td>{cell(check['source'])} · {cell(check['locator'])}</td><td>{cell(check['reason'])}</td></tr>" for zone_id, result in computed["compliance"].items() for check in result["checks"])
    labels = ["编号", "饰面", "材料", "规格", "应用区域", "净量", "净量单位", "分摊采购量", "采购单位", "已计金额", "完整金额", "计价状态", "要求状态"]
    warnings = "".join(f"<li>{cell(w)}</li>" for w in computed["warnings"])
    boundary = {"material": "材料采购", "landed": "到场费用", "installed": "安装完成"}.get(board["cost_boundary"], board["cost_boundary"])
    mode = "参考估算" if board["estimate_mode"] == "reference" else "项目报价"
    return f'''<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>{cell(board['name'])}</title><style>body{{font-family:system-ui,sans-serif;color:#213547;margin:24px}}table{{width:100%;border-collapse:collapse;font-size:11px}}th,td{{border:1px solid #ccd5df;padding:6px;text-align:left;overflow-wrap:anywhere}}thead{{display:table-header-group}}tr{{break-inside:avoid}}.notice{{padding:12px;background:#fff2d5}}@page{{size:A4 landscape;margin:12mm}}@media print{{body{{margin:0}}}}</style><h1>{cell(board['name'])}</h1><p>保存版本 {board['revision']} · 截点 {cell(board['as_of'])} · {cell(mode)} · 费用范围 {cell(boundary)}</p><p class="notice">{cell(notice)}</p><p>预算 {cell(board['budget'])} · 已计金额 {cell(computed['estimate']['known_subtotal'])} · 总金额 {cell(computed['estimate']['total'])} · 预算余量 {cell(computed['budget_gap'])} CNY</p><table><thead><tr>{''.join(f'<th>{label}</th>' for label in labels)}</tr></thead><tbody>{rows}</tbody></table><p>分摊金额之和等于已计采购组金额。采购量分摊仅作分析，按以下采购组下单；不重复相加。</p><h2>采购组</h2><table><thead><tr><th>采购组</th><th>应用区域</th><th>采购量</th><th>金额 CNY</th><th>缺项</th></tr></thead><tbody>{group_rows}</tbody></table><h2>项目要求与证据</h2><table><thead><tr><th>区域</th><th>要求</th><th>证据值</th><th>目标值</th><th>检查状态</th><th>出处与定位</th><th>原因</th></tr></thead><tbody>{checks}</tbody></table><h2>检查边界与来源提示</h2><ul>{warnings}</ul></html>'''


def create_router(store, document_path=None, material_presentation=None):
    router = APIRouter(prefix="/api/workbenches")
    def ws(value):
        if value not in {"local", "demo"}:
            raise HTTPException(422, "workspace 必须是 local 或 demo")
        return value
    def get(workspace, board_id):
        board = store.get(ws(workspace), "workbenches", board_id)
        if board is None:
            raise HTTPException(404, "当前工作区中找不到工作台")
        return board
    def response(board, workspace):
        effective, warnings = effective_board(store, workspace, board)
        return {"board": effective, "computed": compute(effective, warnings)}
    @router.get("")
    def listing(workspace: str = "local"):
        return [effective_board(store, workspace, b)[0] for b in store.list(ws(workspace), "workbenches")]
    @router.post("")
    def create(payload: dict = Body(...), workspace: str = "local"):
        workspace = ws(workspace)
        incoming = parse(Create, payload)
        if incoming.demo:
            if workspace != "demo" or incoming.project_id:
                raise ValueError("合成样本只能在 demo 工作区独立创建")
            board = demo_board(store)
        else:
            if not incoming.project_id:
                raise ValueError("真实工作台必须指定已有 project_id")
            project = store.get(workspace, "projects", incoming.project_id)
            if project is None:
                raise HTTPException(404, "当前工作区找不到源项目")
            board = import_project(store, workspace, project)
        assign_codes(board)
        # Invalidate uncertain drawing quantities before saving the initial snapshot.
        board, _ = effective_board(store, workspace, board)
        validate(board)
        return response(store.write(workspace, "workbenches", board), workspace)
    @router.get("/{board_id}")
    def read(board_id: str, workspace: str = "local"):
        return response(get(workspace, board_id), workspace)
    @router.post("/{board_id}/preview")
    def preview(board_id: str, payload: dict = Body(...), workspace: str = "local"):
        saved = get(workspace, board_id)
        # Effective stale quantities are allowed to echo back from the UI, never to revive a source.
        effective, _ = effective_board(store, workspace, saved)
        board = apply_patch(effective, payload)
        return response(board, workspace)
    @router.patch("/{board_id}")
    def update(board_id: str, payload: dict = Body(...), workspace: str = "local"):
        saved = get(workspace, board_id)
        effective, _ = effective_board(store, workspace, saved)
        board = apply_patch(effective, payload)
        # Accept the effective read-only projection, preserve original frozen source
        # values on disk, and always revalidate them against live drawings on reads.
        saved_zones = {z["id"]: z for z in saved["zones"]}
        board["zones"] = [{**saved_zones[z["id"]], **{key: z[key] for key in ("finish_id", "locked", "hatch_color", "hatch_pattern")}} for z in board["zones"]]
        return response(store.write(workspace, "workbenches", board, board_id, saved["revision"], "workbench_save"), workspace)

    @router.post("/{board_id}/regions")
    def adopt_regions(board_id: str, payload: dict = Body(...), workspace: str = "local"):
        workspace = ws(workspace)
        saved = get(workspace, board_id)
        incoming = parse(RegionImport, payload)
        if incoming.expected_revision != saved["revision"]:
            raise Conflict("工作台版本已变化，请刷新后重新采用区域")
        drawing = store.get(workspace, "drawings", incoming.drawing_id)
        if drawing is None:
            raise HTTPException(404, "当前工作区中找不到图纸")
        if drawing["revision"] != incoming.expected_drawing_revision:
            raise Conflict("图纸版本已变化，请刷新后重新采用区域")
        if not saved.get("project_id") or drawing.get("project_id") != saved["project_id"]:
            raise ValueError("只能采用当前工作台源项目的图纸区域")
        if not drawing.get("scale_confirmed") or not drawing.get("scale_factor"):
            raise ValueError("须先在源项目确认图纸尺度，不能自动假定面积")
        if len(set(incoming.region_ids)) != len(incoming.region_ids):
            raise ValueError("本批 region_ids 重复")
        if len(saved["zones"]) + len(incoming.region_ids) > 1000 or len(saved["finishes"]) + len(incoming.region_ids) > 1000:
            raise ValueError("采用区域后超过工作台 1000 个区域或饰面限制")
        regions = {region["id"]: region for region in drawing.get("regions", [])}
        occupied = {(zone.get("drawing_id"), zone.get("region_id")) for zone in saved["zones"]}
        board = deepcopy(saved)
        for region_id in incoming.region_ids:
            if (drawing["id"], region_id) in occupied:
                raise ValueError("区域已在当前工作台采用，不能重复导入或计量")
            region = regions.get(region_id)
            if not region or not region.get("confirmed"):
                raise ValueError("所选区域不存在或未确认；须先在源项目复核边界")
            area = geometry_area(region["points"], drawing["scale_factor"])
            if region.get("area") is None or Decimal(region["area"]) != Decimal(area):
                raise ValueError("源区域面积与当前几何/尺度不一致，须先重新确认")
            finish_id = uuid4().hex
            name = str(region.get("name") or "已确认区域")[:200]
            board["finishes"].append({"id": finish_id, "code": "", "name": name + " · 待选材料", "material_id": None,
                                      "material_revision": None, "quote_id": None, "quote_revision": None})
            board["zones"].append(parse(Zone, {"id": uuid4().hex, "name": name, "surface_type": "floor", "quantity": area,
                "unit": "m2", "finish_id": finish_id, "points": deepcopy(region["points"]), "drawing_id": drawing["id"],
                "drawing_revision": drawing["revision"], "page": region.get("page", 1), "region_id": region["id"]}).model_dump())
        assign_codes(board)
        validate(board)
        current = store.get(workspace, "drawings", drawing["id"])
        if not current or current["revision"] != drawing["revision"]:
            raise Conflict("图纸版本在采用期间变化，请刷新后重试")
        saved_board = store.write(workspace, "workbenches", board, board_id, incoming.expected_revision, "adopt_regions")
        return response(saved_board, workspace)

    @router.post("/{board_id}/catalog")
    def adopt_catalog(board_id: str, payload: dict = Body(...), workspace: str = "local"):
        workspace = ws(workspace)
        saved = get(workspace, board_id)
        incoming = parse(CatalogImport, payload)
        if incoming.expected_revision != saved["revision"]:
            raise Conflict("工作台版本已变化，请刷新后重新采用材料")
        material = store.get(workspace, "materials", incoming.material_id)
        if material is None:
            raise HTTPException(404, "当前工作区中找不到材料")
        if material["revision"] != incoming.expected_material_revision:
            raise Conflict("材料版本已变化，请刷新材料库")
        existing = next((item for item in saved["materials"] if item["id"] == material["id"]), None)
        if existing:
            if existing["revision"] != material["revision"]:
                raise Conflict("工作台已冻结同一材料的其他版本，不能自动替换已用版本")
            return response(saved, workspace)
        board = deepcopy(saved)
        board["materials"].append(material_presentation(material) if material_presentation else material)
        known_quotes = {item["id"]: item for item in board["quotes"]}
        known_suppliers = {item["id"]: item for item in board["suppliers"]}
        for quote in store.list(workspace, "quotes"):
            if quote["material_id"] != material["id"] or quote.get("material_revision") != material["revision"]:
                continue
            previous = known_quotes.get(quote["id"])
            if previous:
                if previous["revision"] != quote["revision"]:
                    raise Conflict("工作台已冻结该报价的其他版本，不能自动替换报价")
                continue
            supplier = store.get(workspace, "suppliers", quote["supplier_id"])
            if supplier is None:
                raise ValueError("材料报价引用的供应商不存在，不能采用不完整快照")
            board["quotes"].append(quote)
            if supplier["id"] not in known_suppliers:
                board["suppliers"].append(supplier)
                known_suppliers[supplier["id"]] = supplier
        validate(board)
        current = store.get(workspace, "materials", material["id"])
        if not current or current["revision"] != material["revision"]:
            raise Conflict("材料版本在采用期间变化，请刷新后重试")
        return response(store.write(workspace, "workbenches", board, board_id, incoming.expected_revision, "adopt_catalog"), workspace)

    def hatch_export(board_id, workspace, drawing_id, page, mode, expected_revision, expected_drawing_revision):
        workspace = ws(workspace)
        saved = get(workspace, board_id)
        if saved["revision"] != expected_revision:
            raise Conflict("工作台版本已变化，不能导出过期选择")
        drawing = store.get(workspace, "drawings", drawing_id)
        if drawing is None:
            raise HTTPException(404, "当前工作区找不到源图纸")
        if drawing["revision"] != expected_drawing_revision:
            raise Conflict("源图纸版本已变化，须重新确认区域后导出")
        if not saved.get("project_id") or drawing.get("project_id") != saved["project_id"]:
            raise ValueError("导出图纸必须属于工作台源项目")
        source_format = str(drawing.get("format", "")).lower()
        if source_format not in {"dxf", "pdf"}:
            raise ValueError("当前只能导出 DXF 或 PDF 区域的 DXF 叠加；不支持生成原 DWG")
        if source_format == "pdf" and mode != "overlay":
            raise ValueError("PDF 只能导出独立 DXF 区域叠加；不能生成原 CAD 图")
        if source_format == "dxf" and page != 1:
            raise ValueError("DXF 仅支持模型空间第 1 页")
        if not drawing.get("scale_confirmed") or not drawing.get("scale_factor"):
            raise ValueError("导出前须确认源图尺度与区域")
        document = store.get(workspace, "documents", drawing.get("document_id"))
        if document is None:
            raise HTTPException(404, "当前工作区找不到源图原件")
        if document_path:
            path = document_path(workspace, document)
        else:
            path = store.root / workspace / "files" / document["storage_name"]
        view = drawing_view(path)
        page_bounds = next((item for item in view["pages"] if item["page"] == page), None)
        if source_format == "pdf" and page_bounds is None:
            raise ValueError("PDF 页码超出原文件范围")
        board, warnings = effective_board(store, workspace, saved)
        finishes = {item["id"]: item for item in board["finishes"]}
        materials = {item["id"]: item for item in board["materials"]}
        regions = {item["id"]: item for item in drawing.get("regions", [])}
        selected = []
        for zone in board["zones"]:
            if zone.get("drawing_id") != drawing_id or zone.get("page", 1) != page:
                continue
            region = regions.get(zone.get("region_id"))
            if not region or not region.get("confirmed") or zone.get("drawing_revision") != drawing["revision"] or not zone.get("points") or zone.get("quantity") is None:
                raise ValueError("包含失效或未确认源区域，须先刷新图纸并重新确认净量")
            area = Decimal(geometry_area(region["points"], drawing["scale_factor"]))
            if zone["points"] != region["points"] or zone["page"] != region.get("page", 1) or area != Decimal(zone["quantity"]) or area != Decimal(region["area"]):
                raise ValueError("工作台区域与已确认源边界/面积不一致，不能导出")
            finish = finishes[zone["finish_id"]]
            material = materials.get(finish.get("material_id"), {})
            selected.append({**zone, "points": deepcopy(region["points"]), "finish_code": finish["code"],
                             "material_id": material.get("id"), "material_revision": material.get("revision"),
                             "material_name": material.get("name")})
        if not selected:
            raise ValueError("当前图纸页没有已采用的有效确认区域；先采用边界再导出")
        metadata = {"workbench_id": saved["id"], "workbench_revision": saved["revision"], "drawing_id": drawing["id"],
            "drawing_revision": drawing["revision"], "document_id": document["id"], "source_filename": document["filename"],
            "source_sha256": document.get("sha256", ""), "source_format": source_format, "mode": mode, "page": page,
            "zone_count": len(selected), "source_preserved": True, "output_format": "dxf", "source_bounds": page_bounds,
            "coordinate_system": "source_xy_y_up" if source_format == "dxf" else "pdf_page_local_xy_y_up",
            "warnings": list(dict.fromkeys(warnings + view.get("warnings", []) + [
                "原件保持不变；导出不是 DWG。材料与报价仍为冻结快照，颜色/图案不是材质物理性能或预算复核证明。",
                "DXF 副本由本地库重写，保留其可读源实体与外参定义；外部资源未打包，须在原 CAD 软件复核。" if mode == "source_copy" else
                "仅导出独立区域叠加，不含原图；PDF 页点单位不设 CAD 长度单位，不自动推断原 CAD 比例。"])),
            "zones": [{key: zone.get(key) for key in ("id", "name", "region_id", "finish_code", "material_id", "material_revision", "hatch_color", "hatch_pattern")} for zone in selected]}
        raw, layers, exported = export_hatch_dxf(path, selected, mode=mode, source_format=source_format,
                                               page_bounds=page_bounds, metadata=metadata)
        current_board = get(workspace, board_id)
        current_drawing = store.get(workspace, "drawings", drawing_id)
        if current_board["revision"] != saved["revision"] or not current_drawing or current_drawing["revision"] != drawing["revision"]:
            raise Conflict("导出期间工作台或图纸版本已变化，请刷新后重试")
        return raw, {**metadata, "layers": layers, "entities": exported,
                     "filename": f"matyan-{saved['id'][:8]}-r{saved['revision']}-d{drawing['revision']}-p{page}-{mode}.dxf"}

    @router.get("/{board_id}/drawing-export/view")
    def export_drawing_view(board_id: str, drawing_id: str, workspace: str = "local", page: int = Query(1, ge=1),
                            mode: Literal["source_copy", "overlay"] = "overlay", expected_revision: int = Query(..., ge=1),
                            expected_drawing_revision: int = Query(..., ge=1)):
        _, metadata = hatch_export(board_id, workspace, drawing_id, page, mode, expected_revision, expected_drawing_revision)
        from fastapi.responses import JSONResponse
        return JSONResponse(metadata, headers={"Cache-Control": "no-store"})

    @router.get("/{board_id}/drawing-export")
    def export_drawing(board_id: str, drawing_id: str, workspace: str = "local", page: int = Query(1, ge=1),
                       mode: Literal["source_copy", "overlay"] = "overlay", expected_revision: int = Query(..., ge=1),
                       expected_drawing_revision: int = Query(..., ge=1)):
        raw, metadata = hatch_export(board_id, workspace, drawing_id, page, mode, expected_revision, expected_drawing_revision)
        return Response(raw, media_type="application/dxf", headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
            "Content-Disposition": f'attachment; filename="{metadata["filename"]}"', "X-Workbench-Revision": str(metadata["workbench_revision"]),
            "X-Drawing-Revision": str(metadata["drawing_revision"]), "X-Source-Preserved": "true", "X-Drawing-Export-Mode": mode})
    @router.get("/{board_id}/export")
    def export(board_id: str, format: Literal["csv", "html"] = "csv", workspace: str = "local"):
        result = response(get(workspace, board_id), workspace)
        disposition = "attachment" if format == "csv" else "inline"
        return Response(export_content(result["board"], result["computed"], format), media_type="text/csv; charset=utf-8" if format == "csv" else "text/html; charset=utf-8", headers={"Content-Disposition": f'{disposition}; filename="workbench-{board_id}.{format}"'})
    return router
