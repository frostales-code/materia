"""A bounded two-scheme study, composing the existing Decimal estimate engine.

The frozen source geometry is never edited. Manual measured quantities are a
separate, versioned layer, applied equally to both schemes for a fair comparison.
"""
import csv
import io
from copy import deepcopy
from decimal import Decimal
from typing import Literal

from fastapi import APIRouter, Body, HTTPException
from fastapi.responses import Response
from pydantic import Field, StrictBool, StrictStr

from .db import Conflict
from . import poc_canvas, poc_spatial, poc_materials, poc_snapshots
from .poc_catalog import TOKEN_PREFIX, apply_catalog_selections, catalog_router, export_catalog_csv
from .ingestion import csv_cell
from .workbench import Input, compute, decimal, effective_board, fmt, money, parse, validate

SOURCE_ID = "708ab73763504981a3c3e1b88e4bcb0c"
COLLECTION = "poc_studies"
CATALOG_VERSION = "MOCK-CNY-20261010-v1"
DemoWorkspace = Literal["demo"]


class Measurement(Input):
    quantity: StrictStr | None
    confirmed: StrictBool
    note: StrictStr = Field(max_length=300)


class Changes(Input):
    measurements: dict[StrictStr, Measurement]
    assignments: dict[StrictStr, StrictStr]
    budget: StrictStr | None
    selected_zone: StrictStr
    canvas: poc_canvas.Canvas | None = None
    spatial_config: poc_spatial.SpatialConfig = Field(default_factory=poc_spatial.SpatialConfig)


class Edit(Input):
    expected_revision: int = Field(ge=1, strict=True)
    changes: Changes


def source_board(store):
    return store.get("demo", "workbenches", SOURCE_ID, 8)


def create_study(store):
    source = source_board(store)
    if not source or len(source["zones"]) != 4:
        raise HTTPException(409, "固定样本未就绪。请使用随隔离副本保留的数据目录；不要重新转换 DWG。")
    effective, _ = effective_board(store, "demo", source)
    if any(z["quantity"] is None for z in effective["zones"]):
        raise HTTPException(409, "样本底图版本或区域校核已失效，请在原工作室复核。")
    base_material = next(m for m in source["materials"] if m["id"] == source["finishes"][0]["material_id"])
    base_quote = next(q for q in source["quotes"] if q["id"] == source["finishes"][0]["quote_id"])
    materials, quotes = [], []
    from .material_discovery import TRIAL_TILES
    for i, (name, price, color, image) in enumerate(TRIAL_TILES, 1):
        mid = f"poc-tile-{i:02}"
        materials.append({**deepcopy(base_material), "id": mid, "revision": 1,
                          "name": name, "sku": f"M-{i:02}", "category": "tile",
                          "spec": "600 × 600 mm", "pack_size": "1.44", "unit": "m2",
                          "synthetic": True, "notes": "模拟候选，性能未核验", "color": color,
                          "image_url": f"/assets/materials/{image}" if image else "",
                          "image_kind": "illustrative" if image else "none",
                          "image_source": "Poly Haven 示意纹理；不对应真实厂商产品" if image else "",
                          "tags": []})
        if price is not None:
            quotes.append({**deepcopy(base_quote), "id": f"poc-quote-{i:02}", "revision": 1,
                           "material_id": mid, "material_revision": 1, "unit_price": price,
                           "currency": "CNY", "price_unit": "m2", "tax_mode": "included",
                           "scope": "material", "freight": "0", "moq": "0", "tiers": [],
                           "quoted_on": "2026-10-10", "valid_until": "2026-12-31",
                           "status": "approved", "synthetic": True, "source_id": None,
                           "document_id": None, "locator": f"{CATALOG_VERSION} / M-{i:02}；模拟单价，非供应商承诺"})
    base = {**deepcopy(source), "materials": materials, "quotes": quotes, "attributes": [],
            "requirements": [], "as_of": "2026-10-10", "cost_boundary": "material",
            "estimate_mode": "reference", "synthetic": True}
    changes = {"measurements": {z["id"]: {"quantity": format(Decimal(z["quantity"]).normalize(), "f"), "confirmed": True,
                "note": "沿用 2026-10-08 流程样本人工复核；非实际项目工程量"} for z in base["zones"]},
               "assignments": {z["id"]: "poc-tile-02" if i == 3 else "poc-tile-01" for i, z in enumerate(base["zones"])},
               "budget": "12000", "selected_zone": base["zones"][3]["id"]}
    changes["spatial_config"] = poc_spatial.demo_config(base["zones"])
    return {"name": "四区域室内材料试算", "source": base, "catalog_version": CATALOG_VERSION,
            "source_revision": 8, "changes": changes, "spatial_catalog": poc_spatial.catalog()}


def pool_floor_ids(study):
    return {mid for mid, card in study.get("pool_materials", {}).items() if card["domain"] == "floor"}


def edit_study(store, study, payload):
    edit = parse(Edit, payload)
    if edit.expected_revision != study["revision"]:
        raise Conflict("试算版本已变化，请重开最新版本。")
    changes = edit.changes.model_dump(mode="json", exclude_unset=True)
    if changes.get("canvas") is not None:
        updated = poc_canvas.edit_canvas(store, "demo", study, changes)
        projected = poc_canvas.active(updated)
        if any(mid.startswith(TOKEN_PREFIX) for mid in changes["assignments"].values()):
            zones = poc_canvas.project_board(deepcopy(study["source"]), projected)["zones"]
            projected = apply_catalog_selections(deepcopy(projected), zones)
        materials = {f"poc-tile-{i:02}" for i in range(1, 7)} | set(projected.get("catalog_snapshots", {})) | pool_floor_ids(projected)
        if any(mid not in materials for mid in changes["assignments"].values()):
            raise ValueError("材料未在此版本的冻结目录中，请重新选择。")
        zones = poc_canvas.project_board(deepcopy(projected["source"]), projected)["zones"]
        normalized = poc_spatial.normalize_edit(poc_canvas.active(study), projected["changes"], zones, materials)
        return {**projected, "changes": study["changes"], "canvas_changes": normalized,
                "spatial_catalog": projected.get("spatial_catalog") or poc_spatial.catalog()}
    changes.pop("canvas", None)
    zones = {z["id"]: z for z in study["source"]["zones"]}
    if set(changes["measurements"]) != set(zones) or set(changes["assignments"]) != set(zones):
        raise ValueError("本次试算固定为四个区域，不能增删或遗漏。")
    if changes["selected_zone"] not in zones:
        raise ValueError("所选区域不存在。")
    updated = {**deepcopy(study), "changes": changes}
    if any(mid.startswith(TOKEN_PREFIX) for mid in changes["assignments"].values()):
        updated = apply_catalog_selections(updated)
    materials = {f"poc-tile-{i:02}" for i in range(1, 7)} | set(updated.get("catalog_snapshots", {})) | pool_floor_ids(updated)
    if any(mid not in materials for mid in changes["assignments"].values()):
        raise ValueError("材料未在此版本的冻结目录中，请重新选择。")
    decimal(changes["budget"], "预算", nullable=True, maximum=Decimal("1000000000"))
    for zid, measurement in changes["measurements"].items():
        quantity = decimal(measurement["quantity"], "面积", nullable=True, maximum=Decimal("1000000"))
        if quantity is not None and quantity <= 0:
            raise ValueError("面积必须大于 0；未核实时请取消确认。")
        if measurement["confirmed"] and quantity is None:
            raise ValueError("确认面积前须输入有效数字。")
        if quantity != Decimal(zones[zid]["quantity"]) and not measurement["note"].strip():
            raise ValueError("修改面积须填写计量说明，原图边界保留。")
    changes = poc_spatial.normalize_edit(study, changes, zones.values(), materials)
    return {**updated, "changes": changes, "spatial_catalog": updated.get("spatial_catalog") or poc_spatial.catalog()}


def result(store, study):
    poc_materials.isolate_study_references(study)
    # Revalidate the original geometry before applying the manual quantity layer.
    effective, warnings = effective_board(store, "demo", study["source"])
    warnings = [w for w in warnings if not w.startswith(("源材料 ", "源报价 "))]
    for selection in study.get("pool_floor_selections", {}).values():
        effective["materials"].append(selection["material"])
        if selection["quote"]:
            effective["quotes"].append(selection["quote"])
    changes = study["changes"]
    scenarios = {}
    for scheme in ["baseline", "replacement"]:
        board = poc_canvas.project_board(deepcopy(effective), study)
        board["budget"] = changes["budget"]
        board["revision"] = study["revision"]
        board["name"] = "基准方案" if scheme == "baseline" else "替换方案"
        for zone in board["zones"]:
            measurement = changes["measurements"][zone["id"]]
            if zone["quantity"] is not None:
                zone["quantity"] = measurement["quantity"] if measurement["confirmed"] else None
            mid = "poc-tile-01" if scheme == "baseline" else changes["assignments"][zone["id"]]
            snapshot = study.get("catalog_snapshots", {}).get(mid)
            if snapshot: mid = snapshot["material"]["id"]
            material = next(m for m in board["materials"] if m["id"] == mid)
            quote = snapshot["engineQuote"] if snapshot else next((q for q in board["quotes"] if q["material_id"] == mid), None)
            if mid in pool_floor_ids(study) and material.get("pack_size") is None:
                quote = None
            finish = next(f for f in board["finishes"] if f["id"] == zone["finish_id"])
            finish.update(material_id=mid, material_revision=material["revision"],
                          quote_id=quote["id"] if quote else None, quote_revision=quote["revision"] if quote else None)
            zone["hatch_color"] = material["color"]
        validate(board)
        computed = compute(board, warnings)
        # The legacy engine permits unwrapped quantities. Official research with
        # unknown packaging must not present that fallback as confirmed purchase.
        unknown_pack = {s['material']['id'] for s in study.get('catalog_snapshots', {}).values() if not s['configuration'].get('packSize')}
        unknown_pack.update(m['id'] for m in board['materials'] if m['id'] in pool_floor_ids(study) and not m.get('pack_size'))
        for group in computed['estimate']['groups']:
            if any(next(f for f in board['finishes'] if f['id'] == z['finish_id'])['material_id'] in unknown_pack for z in board['zones'] if z['id'] in group['line_ids']):
                group['purchase_quantity'] = None
                group['pack_count'] = None
                group['steps'].append('官方配置包装依据未确认；保留需求面积，采购量待核。')
        for line in computed['schedule']:
            finish = next(f for f in board['finishes'] if f['id'] == line['finish_id'])
            if finish['material_id'] in unknown_pack:
                line['purchase_quantity'] = None
                line['purchase_note'] = '包装依据未确认；保留净面积，采购量待核。'
        scenarios[scheme] = {"board": board, "computed": computed}
    a, b = (scenarios[s]["computed"]["estimate"]["total"] for s in ["baseline", "replacement"])
    difference = fmt(money(Decimal(b) - Decimal(a))) if a is not None and b is not None else None
    return poc_spatial.attach(store, study, {"study": study, **scenarios, "difference": difference}, "demo")


def export_csv(data):
    if data["study"].get("export_schema_version") == 2:
        return export_catalog_csv(data)
    study = data["study"]
    out = io.StringIO(); writer = csv.writer(out)
    writer.writerow(["试算版本", "模拟报价版本", "方案", "行类型", "区域/采购组", "源几何面积_m2", "确认净面积_m2", "计量说明", "材料", "报价ID", "报价版本", "含税单价_CNY/m2", "采购量_m2", "金额_CNY", "状态", "数据与费用口径"])
    source = {z["id"]: z for z in data["replacement"]["board"]["zones"]}
    source.update({z["id"]: z for z in study["source"]["zones"]})
    notice = "真实公开样本底图；区域为流程人工复核；全部模拟价格、性能未核验。仅材料含税，不含运费/施工/基层/损耗；同材料合并后按1.44m2/箱取整。"
    if study.get("pool_materials"):
        notice = "按试算净量与所选材料包装合购取整；小样单价为手动录入价，未定价或未确认包装保留待核。"
    def write(scheme_name, row):
        writer.writerow([v if isinstance(v, Decimal) else csv_cell(v if v is not None else "待确认") for v in [study["revision"], study["catalog_version"], scheme_name, *row, notice]])
    for scheme in ["baseline", "replacement"]:
        board, computed = data[scheme]["board"], data[scheme]["computed"]
        for zone in board["zones"]:
            finish = next(f for f in board["finishes"] if f["id"] == zone["finish_id"])
            material = next(m for m in board["materials"] if m["id"] == finish["material_id"])
            quote = next((q for q in board["quotes"] if q["id"] == finish["quote_id"]), {})
            line = next(l for l in computed["estimate"]["lines"] if l["line_id"] == zone["id"])
            write(board["name"], ["区域分摊（不重复计费）", zone["name"], source[zone["id"]]["quantity"], zone["quantity"], study["changes"]["measurements"][zone["id"]]["note"], material["name"], quote.get("id"), quote.get("revision"), quote.get("unit_price"), None, line["amount"], line["status"]])
        for group in computed["estimate"]["groups"]:
            write(board["name"], ["实际采购组", " / ".join(source[zid]["name"] for zid in group["line_ids"]), None, group["net_quantity"], "兼容区域合并后取整", None, None, None, None, group["purchase_quantity"], group["amount"], group["status"]])
        write(board["name"], ["方案总额", "", None, computed["area"], "", None, None, None, None, None, computed["estimate"]["total"], computed["estimate"]["status"]])
    difference = Decimal(data["difference"]) if data["difference"] is not None else None
    write("双方案比较", ["方案差额（替换减基准）", "", "", "", "", "", "", "", "", "", difference, "complete" if difference is not None else "incomplete"])
    budget = study["changes"]["budget"]
    write("双方案比较", ["预算", "", "", "", "", "", "", "", "", "", Decimal(budget) if budget else "未设预算", "complete" if budget else "not_configured"])
    return "\ufeff" + out.getvalue()


def create_router(store):
    router = APIRouter(prefix="/api/poc")
    router.include_router(catalog_router())
    from .poc_studies import create_router as studies_router
    router.include_router(studies_router(store))
    def existing():
        return next((study for study in store.list("demo", COLLECTION)
                     if study.get("kind") != "confirmed_workbench_study"), None)
    def get():
        study = existing()
        if study is None:
            raise HTTPException(404, "尚未建立试算，请先打开固定样本。")
        return study

    def drawing_study(workspace, study_id):
        return store, get()

    def material_study(workspace, study_id):
        if workspace != "demo":
            raise HTTPException(404, "固定试算属于 demo 工作区。")
        return get()

    poc_materials.add_routes(router, "", store, material_study, edit_study, result, "demo")
    poc_canvas.add_drawing_routes(router, "", drawing_study, result, DemoWorkspace, "demo")
    from . import render_snapshots, report_snapshots
    report_snapshots.add_routes(router, "", store, material_study, result, DemoWorkspace, "demo")
    render_snapshots.add_routes(router, "", store, material_study, result, DemoWorkspace, "demo")
    poc_snapshots.add_routes(router, "", store, material_study, result, DemoWorkspace, "demo")

    @router.get("")
    def read(canvas: bool = False):
        study = existing()
        return result(store, poc_canvas.active(study) if canvas else study) if study else {"study": None, "source_available": source_board(store) is not None}

    @router.post("")
    def create(canvas: bool = False):
        # One study per isolated data directory; serialize concurrent creation.
        with store.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            row = conn.execute("SELECT payload FROM entities WHERE workspace=? AND collection=? AND (json_extract(payload, '$.kind') IS NULL OR json_extract(payload, '$.kind') != ?) LIMIT 1", ("demo", COLLECTION, "confirmed_workbench_study")).fetchone()
            if row:
                import json
                study = json.loads(row[0])
            else:
                study = store._write(conn, "demo", COLLECTION, create_study(store))
        return result(store, poc_canvas.active(study) if canvas else study)

    @router.post("/preview")
    def preview(payload: dict = Body(...)):
        previous = get()
        study = edit_study(store, previous, payload)
        return result(store, poc_canvas.active(study) if payload.get("changes", {}).get("canvas") is not None else study)

    @router.patch("")
    def save(payload: dict = Body(...)):
        previous = get()
        study = edit_study(store, previous, payload)
        canvas = payload.get("changes", {}).get("canvas") is not None
        result(store, poc_canvas.active(study) if canvas else study)
        saved = store.write("demo", COLLECTION, study, previous["id"], previous["revision"], "poc_save")
        return result(store, poc_canvas.active(saved) if canvas else saved)

    @router.get("/export")
    def export(expected_revision: int, canvas: bool = False, spatial: bool = False):
        study = get()
        if study["revision"] != expected_revision:
            raise Conflict("保存版本已变化，请重开后导出。")
        data = result(store, poc_canvas.active(study) if canvas else study)
        return Response((poc_spatial.export_csv if spatial else export_csv)(data), media_type="text/csv; charset=utf-8",
                        headers={"Content-Disposition": f'attachment; filename="material-comparison-v{study["revision"]}.csv"'})
    return router
