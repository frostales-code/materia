"""Editable study geometry and immutable, study-scoped floorplan assets."""
from collections import OrderedDict
from copy import deepcopy
import re
from decimal import Decimal, localcontext
from pathlib import Path
from threading import Lock
from typing import Annotated
from uuid import uuid4

from fastapi import Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response
from pydantic import Field, StrictBool, StrictFloat, StrictInt, StrictStr
from starlette.concurrency import run_in_threadpool

from . import cad_pipeline
from .db import Conflict
from .poc_spatial import config_for
from .drawings import MAX_FILE, drawing_view, geometry_area, raster_type, read_raster, render_dxf_page, render_pdf_page
from .workbench import Input, Zone, decimal, parse

COLLECTION = "poc_studies"
PREVIEW_TYPES = {"dxf": "image/svg+xml", "pdf": "image/png", "png": "image/png",
                 "jpg": "image/jpeg", "jpeg": "image/jpeg"}
Point = tuple[StrictFloat, StrictFloat]
Identity = Annotated[StrictStr, Field(min_length=1, max_length=200)]

_CAD_CACHE_LOCK = Lock()
_CAD_EXTRACT_CACHE: OrderedDict[tuple, dict] = OrderedDict()


def _cached_extract_contours(
    src_path: Path,
    format_name: str,
    bounds: dict,
    *,
    min_area_ratio: float = 0.005,
    include_lines: bool = True,
    bridge_openings: bool = True,
    include_blocks: bool = True,
    include_layers: list[str] | None = None,
) -> dict:
    st = src_path.stat()
    key = (
        str(src_path),
        st.st_mtime_ns,
        st.st_size,
        format_name,
        round(min_area_ratio, 6),
        include_lines,
        bridge_openings,
        include_blocks,
        tuple(include_layers) if include_layers is not None else None,
    )
    with _CAD_CACHE_LOCK:
        hit = _CAD_EXTRACT_CACHE.get(key)
        if hit is not None:
            _CAD_EXTRACT_CACHE.move_to_end(key)
            return deepcopy(hit)
    res = cad_pipeline.extract_and_clean_contours(
        src_path,
        format_name,
        bounds,
        min_area_ratio=min_area_ratio,
        include_lines=include_lines,
        bridge_openings=bridge_openings,
        include_blocks=include_blocks,
        include_layers=include_layers,
    )
    with _CAD_CACHE_LOCK:
        _CAD_EXTRACT_CACHE[key] = deepcopy(res)
        if len(_CAD_EXTRACT_CACHE) > 24:
            _CAD_EXTRACT_CACHE.popitem(last=False)
    return res


class CanvasZone(Input):
    id: Identity
    name: Identity
    points: list[Point] | None = Field(max_length=501)
    drawing_id: Identity
    drawing_revision: StrictInt = Field(ge=1)
    page: StrictInt = Field(ge=1)


class Calibration(Input):
    points: tuple[Point, Point]
    length_m: StrictStr = Field(max_length=64)
    drawing_id: Identity
    page: StrictInt = Field(ge=1)


class Canvas(Input):
    zones: list[CanvasZone] = Field(max_length=100)
    calibration: Calibration | None = None


class ExtractContours(Input):
    expected_revision: StrictInt = Field(ge=1)
    adopt: StrictBool = True
    apply_unit_scale: StrictBool = True
    include_lines: StrictBool = True
    bridge_openings: StrictBool = True
    include_blocks: StrictBool = True
    include_layers: list[StrictStr] | None = Field(default=None, max_length=200)
    selected_ids: list[StrictStr] | None = Field(default=None, max_length=100)
    name_overrides: dict[StrictStr, StrictStr] | None = None
    min_area_ratio: float = Field(default=0.005, ge=0.0001, le=0.5)


def active(study):
    if study.get("canvas_changes") is None:
        return study
    return {**study, "changes": study["canvas_changes"]}


def calibration_scale(calibration):
    length = decimal(calibration["length_m"], "已知长度", maximum=Decimal("1000000"))
    with localcontext(prec=34):
        (ax, ay), (bx, by) = [[Decimal(str(v)) for v in p] for p in calibration["points"]]
        if not all(v.is_finite() and abs(v) <= Decimal("1e12") for v in (ax, ay, bx, by)):
            raise ValueError("校准点超出坐标范围。")
        distance = ((bx - ax)**2 + (by - ay)**2).sqrt()
        if not distance or not length:
            raise ValueError("请选择两个不同的点并输入正数长度。")
        return format(length / distance, "f")


def normalized_changes(store, workspace, study, changes):
    """Rebuild measurements with Decimal and verify that every zone belongs to its plan."""
    canvas = changes["canvas"]
    frozen = {z["id"]: z for z in study["source"]["zones"]}
    plan = study.get("floorplan")
    known = {(z["drawing_id"], z["drawing_revision"], z.get("page") or 1) for z in frozen.values()
             if z.get("drawing_id")}
    if plan:
        known = {(plan["id"], 1, 1)}
    zones = {z["id"]: z for z in canvas["zones"]}
    if len(zones) != len(canvas["zones"]) or set(changes["assignments"]) != set(zones):
        raise ValueError("分区编号必须唯一，每个分区须有材料。")
    if changes["selected_zone"] not in zones and (zones or changes["selected_zone"]):
        raise ValueError("所选分区不存在。")
    decimal(changes["budget"], "预算", nullable=True, maximum=Decimal("1000000000"))

    calibration = canvas.get("calibration")
    scale = None
    if calibration:
        if (calibration["drawing_id"], calibration["page"]) not in {(did, page) for did, _, page in known}:
            raise ValueError("校准点必须属于当前底图。")
        scale = calibration_scale(calibration)
        decimal(scale, "比例尺", maximum=Decimal("1e12"))
    scales = {}
    measurements = {}
    for zid, zone in zones.items():
        zone["name"] = zone["name"].strip()
        key = zone["drawing_id"], zone["drawing_revision"], zone["page"]
        if not zone["name"] or key not in known:
            raise ValueError("分区必须有名称并绑定当前底图。")
        if not plan and zid in frozen:
            old = frozen[zid]
            if key != (old["drawing_id"], old["drawing_revision"], old.get("page") or 1):
                raise ValueError("原分区的图纸来源不可更换。")
        if key not in scales:
            drawing = None if plan else store.get(workspace, "drawings", key[0], key[1])
            scales[key] = (drawing or {}).get("scale_factor") if (drawing or {}).get("scale_confirmed") else None
        calibrated_zone = calibration and (key[0], key[2]) == (calibration["drawing_id"], calibration["page"])
        zone_scale = scale if calibrated_zone else scales[key]
        if not plan and not calibrated_zone and zid in frozen and zone["points"] == frozen[zid].get("points"):
            measurements[zid] = study["changes"]["measurements"][zid]
            continue
        quantity = None
        if zone["points"] is not None:
            area = Decimal(geometry_area(zone["points"], zone_scale or "1"))
            if zone_scale:
                if area > Decimal("1000000"):
                    raise ValueError("分区面积超过 1000000 m²。")
                quantity = format(area, "f")
                if "." in quantity:
                    quantity = quantity.rstrip("0").rstrip(".")
        elif plan or zid not in frozen:
            raise ValueError("新分区必须有闭合边界。")
        measurements[zid] = {"quantity": quantity, "confirmed": quantity is not None,
                             "note": "按底图比例与分区边界计算" if quantity is not None else "待校准或确认边界"}
    # JSON form also keeps preview, save and read structurally identical.
    return {**changes, "measurements": measurements}, scale


def project_board(board, study):
    canvas = study["changes"].get("canvas")
    if canvas is None:
        return board
    source = {zone["id"]: zone for zone in board["zones"]}
    finishes = {finish["id"]: finish for finish in board["finishes"]}
    finish_template = next(iter(finishes.values()), {})
    board["zones"], board["finishes"] = [], []
    for index, zone in enumerate(canvas["zones"], 1):
        zid = zone["id"]
        original = None if study.get("floorplan") else source.get(zid)
        finish_id = "canvas-finish-" + zid
        template = finishes[original["finish_id"]] if original else finish_template
        board["finishes"].append({**template, "id": finish_id, "code": f"FL-{index:03d}", "name": zone["name"]})
        if original is None:
            original = Zone(id=zid, name=zone["name"], surface_type="floor", finish_id=finish_id).model_dump()
        board["zones"].append({**original, **zone, "finish_id": finish_id, "region_id": original.get("region_id") or zid,
                               "quantity": study["changes"]["measurements"][zid]["quantity"]})
    return board


def confirmed_baseline(study):
    assignments = study["baseline_assignments"]
    default = next(iter(assignments.values()), study.get("default_selection"))
    return {zid: assignments.get(zid, default) for zid in study["changes"]["assignments"]}


def edit_canvas(store, workspace, study, changes):
    changes, scale = normalized_changes(store, workspace, study, changes)
    return {**study, "canvas_changes": changes, "scale_factor": scale}


def asset_dir(store, workspace, study, asset_id):
    return store.root / "study-floorplans" / workspace / study["id"] / asset_id


def remove_asset(folder, suffix):
    (folder / ("source" + suffix)).unlink(missing_ok=True)
    (folder / "preview").unlink(missing_ok=True)
    folder.rmdir()


def prepare_upload(store, workspace, study, file_name, raw):
    filename = file_name.replace("\\", "/").rsplit("/", 1)[-1]
    suffix = Path(filename).suffix.lower()
    format_name = suffix.lstrip(".")
    if len(filename) > 200 or not filename.isprintable() or format_name not in PREVIEW_TYPES:
        raise ValueError("请选择 DXF、PDF、PNG 或 JPG 底图。")
    # Text DXF starts with a group code followed by SECTION or a comment group.
    if format_name == "dxf":
        valid = raw.startswith(b"AutoCAD Binary DXF\r\n\x1a\x00") or bool(
            re.match(rb"\s*(?:0\s*\r?\n\s*SECTION|999\s*\r?\n)", raw[:256]))
    elif format_name == "pdf":
        valid = raw.startswith(b"%PDF-")
    else:
        valid = raster_type(raw) == PREVIEW_TYPES[format_name]
    if not valid:
        raise ValueError("底图内容与文件扩展名不匹配。")

    asset_id = uuid4().hex
    folder = asset_dir(store, workspace, study, asset_id)
    folder.mkdir(parents=True)
    try:
        path = folder / ("source" + suffix)
        path.write_bytes(raw)
        if format_name == "dxf":
            preview, bounds, warnings = render_dxf_page(path)
        elif format_name == "pdf":
            metadata = drawing_view(path)
            bounds = next(iter(metadata["pages"]), None)
            warnings = metadata["warnings"]
            preview = render_pdf_page(path) if bounds else None
        else:
            bounds, normalized = read_raster(path)
            warnings = []
            preview = normalized or raw
        if not bounds or not preview:
            raise ValueError("底图没有可预览内容。")
        (folder / "preview").write_bytes(preview)
        cleanup_report = None
        if format_name in ("dxf", "pdf"):
            try:
                extracted = _cached_extract_contours(path, format_name, bounds)
                cleanup_report = extracted["report"]
            except Exception:
                cleanup_report = None
        plan = {"id": asset_id, "filename": filename, "format": format_name, "bounds": bounds, "warnings": warnings}
        if cleanup_report is not None:
            plan["cleanup_report"] = cleanup_report
            plan["extracted_contour_count"] = cleanup_report["cleanedCount"]
        return plan
    except Exception:
        remove_asset(folder, suffix)
        raise


def add_drawing_routes(router, prefix, get, result, workspace_type, default_workspace):
    @router.post(prefix + "/drawing")
    async def upload_drawing(file: UploadFile, expected_revision: Annotated[int, Form(ge=1)],
                             workspace: workspace_type = default_workspace, study_id: str = "legacy"):
        store, study = get(workspace, study_id)
        if expected_revision != study["revision"]:
            raise Conflict("试算版本已变化，请重开最新版本。")
        raw = await file.read(MAX_FILE + 1)
        if not raw or len(raw) > MAX_FILE:
            raise ValueError("底图不能为空或超过 20 MB。")
        return await run_in_threadpool(save_upload, store, workspace, study, file.filename or "", raw)

    def save_upload(store, workspace, study, filename, raw):
        plan = prepare_upload(store, workspace, study, filename, raw)
        default_canvas = study.get("default_canvas_changes") if study.get("floorplan") else study.get("canvas_changes")
        active_study = active(study)
        spatial_config = {**config_for(active_study), "walls": {}, "splices": {}, "ceilings": {}}
        data = {"floorplan": plan, "scale_factor": None, "default_canvas_changes": default_canvas,
                "canvas_changes": {"budget": active_study["changes"]["budget"], "assignments": {}, "measurements": {},
                                   "spatial_config": spatial_config, "selected_zone": "",
                                   "canvas": {"zones": [], "calibration": None}}}
        try:
            result(store, active({**study, **data}))
            saved = store.write(workspace, COLLECTION, data, study["id"], study["revision"], "poc_floorplan_upload")
        except Exception:
            remove_asset(asset_dir(store, workspace, study, plan["id"]), "." + plan["format"])
            raise
        return result(store, active(saved))

    @router.delete(prefix + "/drawing")
    def restore_drawing(expected_revision: Annotated[int, Field(ge=1)], workspace: workspace_type = default_workspace,
                        study_id: str = "legacy"):
        store, study = get(workspace, study_id)
        if expected_revision != study["revision"]:
            raise Conflict("试算版本已变化，请重开最新版本。")
        if study.get("floorplan"):
            canvas = study.get("default_canvas_changes")
            calibration = canvas["canvas"].get("calibration") if canvas else None
            updates = {"floorplan": None, "canvas_changes": canvas, "default_canvas_changes": None,
                       "scale_factor": calibration_scale(calibration) if calibration else None}
            study = store.write(workspace, COLLECTION, updates, study["id"], expected_revision, "poc_floorplan_restore")
        return result(store, active(study))

    @router.get(prefix + "/drawing/{drawing_id}/preview")
    def preview_drawing(drawing_id: str, workspace: workspace_type = default_workspace, study_id: str = "legacy"):
        store, study = get(workspace, study_id)
        plan = study.get("floorplan")
        if not plan or plan["id"] != drawing_id:
            raise HTTPException(404, "当前研究中没有该底图。")
        path = asset_dir(store, workspace, study, drawing_id) / "preview"
        if not path.is_file():
            raise HTTPException(404, "底图预览文件不存在。")
        return FileResponse(path, media_type=PREVIEW_TYPES[plan["format"]], headers={
            "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox"})

    @router.post(prefix + "/drawing/extract-contours")
    def extract_drawing_contours(payload: ExtractContours, workspace: workspace_type = default_workspace,
                                 study_id: str = "legacy"):
        store, study = get(workspace, study_id)
        if payload.expected_revision != study["revision"]:
            raise Conflict("试算版本已变化，请重开最新版本。")
        plan = study.get("floorplan")
        if not plan or plan["format"] not in ("dxf", "pdf"):
            raise ValueError("请先导入 DXF 或 PDF 矢量底图后再执行自动提取轮廓。")
        src_path = asset_dir(store, workspace, study, plan["id"]) / ("source." + plan["format"])
        if not src_path.is_file():
            raise HTTPException(404, "底图原件不存在。")

        extracted = _cached_extract_contours(
            src_path,
            plan["format"],
            plan["bounds"],
            min_area_ratio=payload.min_area_ratio,
            include_lines=payload.include_lines,
            bridge_openings=payload.bridge_openings,
            include_blocks=payload.include_blocks,
            include_layers=payload.include_layers,
        )
        contours = extracted["contours"]
        layers = extracted.get("layers", [])
        report = extracted["report"]
        if not payload.adopt:
            return {"contours": contours, "layers": layers, "report": report}
        if payload.selected_ids is not None:
            available_ids = {c["id"] for c in contours}
            stale_ids = [sid for sid in payload.selected_ids if sid not in available_ids]
            if stale_ids:
                raise ValueError("所选轮廓与当前预览不一致或已过期，请重新预览后再采纳。")
            wanted = set(payload.selected_ids)
            contours = [c for c in contours if c["id"] in wanted]
        if not contours:
            raise ValueError("未能从该图纸提取出有效闭合房间轮廓，可手动描区、勾选图层或调低最小面积过滤比例。")

        overrides = payload.name_overrides or {}
        active_study = active(study)
        prev_assignments = active_study["changes"].get("assignments", {})
        prev_spatial = config_for(active_study)
        default_mat = (
            next(iter(study.get("baseline_assignments", {}).values()), None)
            or study.get("default_selection")
            or next(iter(prev_assignments.values()), None)
            or "poc-tile-01"
        )
        zones = [
            {
                "id": c["id"],
                "name": (overrides.get(c["id"]) or c["name"]).strip()[:120] or c["name"],
                "points": c["points"],
                "drawing_id": plan["id"],
                "drawing_revision": 1,
                "page": 1,
            }
            for c in contours
        ]
        retained_ids = {z["id"] for z in zones}
        assignments = {z["id"]: prev_assignments.get(z["id"], default_mat) for z in zones}
        retained_spatial = {
            **prev_spatial,
            "walls": {k: v for k, v in prev_spatial.get("walls", {}).items() if k in retained_ids},
            "splices": {k: v for k, v in prev_spatial.get("splices", {}).items() if k in retained_ids},
            "ceilings": {k: v for k, v in prev_spatial.get("ceilings", {}).items() if k in retained_ids},
        }
        calibration = (active_study["changes"].get("canvas") or {}).get("calibration")
        suggested = report.get("suggestedScaleFactor")
        if not calibration and payload.apply_unit_scale and suggested:
            # Synthesize exact unit calibration from DXF $INSUNITS (e.g. mm -> 1000 units = 1 m)
            unit_m = Decimal(suggested)
            if unit_m > 0:
                ref_units = float(Decimal("1") / unit_m)
                calibration = {
                    "drawing_id": plan["id"],
                    "page": 1,
                    "points": [[0.0, 0.0], [ref_units, 0.0]],
                    "length_m": "1",
                }
        new_changes = {
            "budget": active_study["changes"].get("budget"),
            "assignments": assignments,
            "measurements": {},
            "spatial_config": retained_spatial,
            "selected_zone": zones[0]["id"],
            "canvas": {"zones": zones, "calibration": calibration},
        }
        updated_plan = {**plan, "cleanup_report": report, "extracted_contour_count": len(zones)}
        normalized, scale = normalized_changes(store, workspace, {**study, "floorplan": updated_plan}, new_changes)
        updates = {"floorplan": updated_plan, "canvas_changes": normalized, "scale_factor": scale}
        saved = store.write(workspace, COLLECTION, updates, study["id"], study["revision"], "cad_extract_contours")
        out = result(store, active(saved))
        out["cleanup_report"] = report
        return out

    @router.get(prefix + "/export-dxf")
    def export_dxf(expected_revision: Annotated[int, Field(ge=1)],
                   mode: str = "overlay",
                   canvas: bool = True,
                   workspace: workspace_type = default_workspace,
                   study_id: str = "legacy"):
        store, study = get(workspace, study_id)
        if expected_revision != study["revision"]:
            raise Conflict("试算版本已变化，请保存后再导出 CAD。")
        if mode not in ("overlay", "source_copy"):
            raise ValueError("CAD 导出模式必须是 overlay 或 source_copy。")
        projected = active(study) if canvas else study
        computed = result(store, projected)
        board = computed["replacement"]["board"]
        spatial = computed["spatial"]
        plan = study.get("floorplan")
        source_dxf_path = None
        if plan and plan["format"] == "dxf":
            cand = asset_dir(store, workspace, study, plan["id"]) / "source.dxf"
            if cand.is_file():
                source_dxf_path = cand
        scale_val = float(study["scale_factor"]) if study.get("scale_factor") else None
        raw, meta = cad_pipeline.export_study_cad_dxf(
            projected,
            board,
            spatial,
            source_dxf_path=source_dxf_path,
            mode=mode,
            scale_factor=scale_val,
            zone_scales=computed.get("spatial_inputs", {}).get("scales"),
        )
        return Response(
            content=raw,
            media_type="application/dxf",
            headers={
                "Content-Disposition": f'attachment; filename="Aurora-CAD-v{study["revision"]}.dxf"',
                "X-Content-Type-Options": "nosniff",
                "X-Aurora-CAD-Zones": str(meta["zonesExported"]),
                "X-Aurora-CAD-Mode": meta["mode"],
            },
        )
