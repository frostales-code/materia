"""Editable study geometry and immutable, study-scoped floorplan assets."""
from collections import OrderedDict
from copy import deepcopy
import math
import re
from decimal import Decimal, localcontext
from pathlib import Path
from threading import Lock
import time
from typing import Annotated, Any, Literal
from uuid import uuid4

from fastapi import Form, HTTPException, UploadFile
from fastapi.responses import FileResponse, Response
from pydantic import Field, StrictBool, StrictFloat, StrictInt, StrictStr
from starlette.concurrency import run_in_threadpool

from . import cad_pipeline, cad_scale, room_segmentation, spatial_3d
from .db import Conflict
from .poc_spatial import config_for
from .drawings import MAX_FILE, drawing_view, geometry_area, raster_type, read_raster, render_dxf_page, render_pdf_page
from .workbench import Input, Zone, decimal, parse

COLLECTION = "poc_studies"
PREVIEW_TYPES = {"dxf": "image/svg+xml", "pdf": "image/png", "png": "image/png",
                 "jpg": "image/jpeg", "jpeg": "image/jpeg", "webp": "image/png"}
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
    page_index: int = 0,
    calibrated_scale: str | None = None,
    unit_override: str | None = None,
) -> dict:
    st = src_path.stat()
    key = (
        str(src_path),
        st.st_mtime_ns,
        st.st_size,
        format_name,
        min_area_ratio, page_index, calibrated_scale, unit_override,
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
    try:
        res = cad_pipeline.extract_and_clean_contours(
            src_path, format_name, bounds, min_area_ratio=min_area_ratio,
            include_lines=include_lines, bridge_openings=bridge_openings,
            include_blocks=include_blocks, include_layers=include_layers,
            page_index=page_index, calibrated_scale=calibrated_scale,
            unit_override=unit_override,
        )
    except ValueError:
        raise
    except Exception:
        raise ValueError("轮廓识别失败，底图仍可手动描区。请检查图元或重新导出。") from None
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


class Constraint(Input):
    id: Identity
    active: StrictBool


class EdgeRef(Input):
    zoneId: Identity
    edgeIndex: StrictInt = Field(ge=0, lt=500)


class LengthLock(Constraint, EdgeRef):
    kind: Literal["edge_length"]
    lengthM: StrictFloat = Field(gt=0, allow_inf_nan=False)


class Orthogonal(Constraint):
    kind: Literal["orthogonal"]
    zoneId: Identity
    vertexIndex: StrictInt | None = Field(default=None, ge=0, lt=500)


class LinkedEdges(Constraint):
    kind: Literal["collinear", "equal_length", "parallel"]
    a: EdgeRef
    b: EdgeRef


class SharedEdge(Constraint):
    kind: Literal["shared_edge"]
    a: EdgeRef
    b: EdgeRef
    mode: Literal["coincident", "offset"]
    offsetM: StrictFloat | None = Field(default=None, allow_inf_nan=False)


CanvasConstraint = Annotated[LengthLock | Orthogonal | LinkedEdges | SharedEdge, Field(discriminator="kind")]


class Canvas(Input):
    zones: list[CanvasZone] = Field(max_length=100)
    calibration: Calibration | None = None
    constraints: list[CanvasConstraint] = Field(default_factory=list, max_length=2000)
    spatial3d: spatial_3d.Spatial3D | None = None


def _check_constraints(constraints, zones, scales):
    """Verify submitted references and residuals without re-solving client geometry."""
    seen = set()
    eps = 1e-7

    def edge(ref):
        zone = zones.get(ref["zoneId"])
        ring = zone and zone["points"]
        index = ref.get("edgeIndex", ref.get("vertexIndex")) or 0
        if not ring or index >= len(ring) - 1:
            raise ValueError("约束引用了不存在的分区、边或顶点。")
        a, b = ring[index:index + 2]
        size = math.dist(a, b)
        if not size:
            raise ValueError("约束边长不能为零。")
        return ring, index, a, ((b[0] - a[0]) / size, (b[1] - a[1]) / size), size

    def page(ref):
        z = zones[ref["zoneId"]]
        return z["drawing_id"], z["drawing_revision"], z["page"]

    for c in constraints:
        if c["id"] in seen:
            raise ValueError("约束编号重复。")
        seen.add(c["id"])
        kind = c["kind"]
        ref = c.get("a", c)
        ring, index, a, (ux, uy), size = edge(ref)
        scale = scales[ref["zoneId"]]
        if "b" in c:
            other, j, b, (vx, vy), span = edge(c["b"])
            if ref == c["b"] or page(ref) != page(c["b"]):
                raise ValueError("联动约束必须引用同一底图上的不同边。")
        if not c["active"]:
            continue
        if kind == "edge_length":
            ok = scale and abs(size * scale - c["lengthM"]) <= eps
        elif kind == "orthogonal":
            ok = True
            for i in range(len(ring) - 1) if c.get("vertexIndex") is None else [index]:
                p, q, r = ring[i - 1 if i else -2], ring[i], ring[i + 1]
                product = (p[0] - q[0]) * (r[0] - q[0]) + (p[1] - q[1]) * (r[1] - q[1])
                if abs(product) > eps * math.dist(p, q) * math.dist(q, r):
                    ok = False
                    break
        elif kind == "equal_length":
            ok = abs(size - span) * (scale or 1) <= eps
        else:
            ok = abs(ux * vy - uy * vx) <= eps
            if kind != "parallel":
                x, y = ring[0]
                area = sum((p[0] - x) * (q[1] - y) - (q[0] - x) * (p[1] - y)
                           for p, q in zip(ring, ring[1:]))
                gap = ((b[0] - a[0]) * uy - (b[1] - a[1]) * ux) * (1 if area > 0 else -1)
                target = (c.get("offsetM") or 0) if c.get("mode") == "offset" else 0
                ok = ok and (not target or scale) and abs(gap - target / (scale or 1)) <= eps
                if kind == "shared_edge":
                    lo, hi = sorted((p[0] - a[0]) * ux + (p[1] - a[1]) * uy for p in other[j:j + 2])
                    ok = ok and min(hi, size) - max(lo, 0) > eps
        if not ok:
            raise ValueError("图形不满足已启用的约束，请检查锁定尺寸和关联边。")


def _retained_constraints(canvas, zones):
    before = {z["id"]: z["points"] for z in canvas.get("zones", [])}
    after = {z["id"]: z["points"] for z in zones}

    def unchanged(ref):
        old, new = before.get(ref["zoneId"]), after.get(ref["zoneId"])
        if not old or not new:
            return False
        if "edgeIndex" in ref:
            index = ref["edgeIndex"]
            old, new = old[index:index+2], new[index:index+2]
        elif ref.get("vertexIndex") is not None:
            index = ref["vertexIndex"]
            if index >= len(new) - 1:
                return False
            old, new = ([ring[index-1 if index else -2], ring[index], ring[index+1]] for ring in (old, new))
        return len(old) == len(new) and all(math.dist(a, b) <= 1e-7 for a, b in zip(old, new))

    return [c for c in canvas.get("constraints", [])
            if unchanged(c.get("a", c)) and ("b" not in c or unchanged(c["b"]))]


class ExtractContours(Input):
    expected_revision: StrictInt = Field(ge=1)
    adopt: StrictBool = True
    page_index: StrictInt | None = Field(default=None, ge=0, lt=100)
    page_only: StrictBool = False
    confirm_replace: StrictBool = False
    confirmed_scale: StrictStr | None = Field(default=None, max_length=32)
    unit_override: Literal["auto", "mm", "cm", "m", "inch", "ft"] | None = None
    adopt_openings: StrictBool = True
    apply_unit_scale: StrictBool = True
    include_lines: StrictBool = True
    bridge_openings: StrictBool = True
    include_blocks: StrictBool = True
    include_layers: list[StrictStr] | None = Field(default=None, max_length=200)
    selected_ids: list[StrictStr] | None = Field(default=None, max_length=100)
    name_overrides: dict[StrictStr, StrictStr] | None = None
    min_area_ratio: float = Field(default=0.005, ge=0.0001, le=0.5)


class ApplyUnitScale(Input):
    expected_revision: StrictInt = Field(ge=1)
    unit: Literal["mm", "cm", "m", "inch", "ft", "custom"]
    custom_scale_factor: StrictStr | None = Field(default=None, max_length=32)
    changes: dict[str, Any] | None = None


class PickRoomRequest(Input):
    expected_revision: StrictInt = Field(ge=1)
    point: Point
    strength: Literal["strict", "normal", "aggressive"] = "normal"
    manual_seals: list[tuple[Point, Point]] = Field(default_factory=list, max_length=32)
    draft_zones: list[list[Point]] = Field(default_factory=list, max_length=120)
    unit_override: Literal["auto", "mm", "cm", "m", "inch", "ft"] | None = None


class AutoRoomsRequest(Input):
    expected_revision: StrictInt = Field(ge=1)
    strength: Literal["strict", "normal", "aggressive"] = "normal"
    draft_zones: list[list[Point]] = Field(default_factory=list, max_length=120)
    unit_override: Literal["auto", "mm", "cm", "m", "inch", "ft"] | None = None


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
    zone_scales = {}
    zone_scales_exact = {}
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
        zone_scales[zid] = float(zone_scale or 0)
        zone_scales_exact[zid] = str(zone_scale) if zone_scale else None
        if not plan and not calibrated_zone and zid in frozen and zone["points"] == frozen[zid].get("points"):
            measurements[zid] = study["changes"]["measurements"][zid]
            continue
        quantity = None
        if zone["points"] is not None:
            area = Decimal(geometry_area(zone["points"], zone_scale or "1"))
            if zone_scale:
                if area < Decimal("0.01"):
                    raise ValueError("分区面积不能小于 0.01 m²。")
                if area > Decimal("1000000"):
                    raise ValueError("分区面积超过 1000000 m²。")
                quantity = format(area, "f")
                if "." in quantity:
                    quantity = quantity.rstrip("0").rstrip(".")
        elif plan or zid not in frozen:
            raise ValueError("新分区必须有闭合边界。")
        measurements[zid] = {"quantity": quantity, "confirmed": quantity is not None,
                             "note": "按底图比例与分区边界计算" if quantity is not None else "待校准或确认边界"}
    _check_constraints(canvas.get("constraints", []), zones, zone_scales)
    if canvas.get("spatial3d") is not None:
        sanitized_s3d = spatial_3d.sanitize_spatial3d_for_zones(
            canvas.get("spatial3d"), zones, zone_scales_exact, constraints=canvas.get("constraints", [])
        )
        if sanitized_s3d is not None:
            spatial_3d.validate_spatial3d(sanitized_s3d, zones, zone_scales)
        canvas = {**canvas, "spatial3d": sanitized_s3d}
        changes = {**changes, "canvas": canvas}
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
    updated = {**study, "canvas_changes": changes, "scale_factor": scale}
    plan = study.get("floorplan")
    if plan and plan.get("cleanup_report"):
        report = dict(plan["cleanup_report"])
        cal = changes["canvas"].get("calibration")
        if cal and cal == plan.get("confirmed_inference"):
            report.update(scaleProvenance="inferred", scaleConfirmed=True, suggestedScaleFactor=scale)
        elif cal and cal != plan.get("declared_calibration"):
            report.update(scaleProvenance="calibrated", scaleConfirmed=True, suggestedScaleFactor=scale)
        else:
            report.update(scaleProvenance=plan.get("source_provenance", "inferred"), scaleConfirmed=bool(cal),
                          suggestedScaleFactor=plan.get("source_scale"))
        updated["floorplan"] = {**plan, "cleanup_report": report}
    return updated


def asset_dir(store, workspace, study, asset_id):
    return store.root / "study-floorplans" / workspace / study["id"] / asset_id


def remove_asset(folder, suffix):
    (folder / ("source" + suffix)).unlink(missing_ok=True)
    (folder / "preview").unlink(missing_ok=True)
    folder.rmdir()


def prepare_upload(store, workspace, study, file_name, raw, page_index=0):
    filename = file_name.replace("\\", "/").rsplit("/", 1)[-1]
    suffix = Path(filename).suffix.lower()
    format_name = suffix.lstrip(".")
    if format_name == "dwg":
        raise ValueError("不支持直接读取 DWG。请在 AutoCAD 中绑定外部参照，另存为 DXF（建议 2010 或更新），核对单位后上传。")
    if not raw or len(raw) > MAX_FILE:
        raise ValueError("底图不能为空或超过 20 MB。")
    if page_index and format_name != "pdf":
        raise ValueError("仅 PDF 支持选择页面。")
    if len(filename) > 200 or not filename.isprintable() or format_name not in PREVIEW_TYPES:
        raise ValueError("请选择 DXF、PDF、PNG、JPG 或 WebP 底图。")
    # Text DXF starts with a group code followed by SECTION or a comment group.
    if format_name == "dxf":
        valid = raw.startswith(b"AutoCAD Binary DXF\r\n\x1a\x00") or (
            re.match(rb"\s*(?:0\s*\r?\n\s*SECTION|999\s*\r?\n)", raw[:256]) and
            re.search(rb"\n\s*0\s*\r?\n\s*EOF\s*$", raw[-2048:]))
    elif format_name == "pdf":
        valid = raw.startswith(b"%PDF-") and b"%%EOF" in raw[-2048:]
    else:
        valid = raster_type(raw) == ("image/webp" if format_name == "webp" else PREVIEW_TYPES[format_name])
    if not valid:
        raise ValueError("底图内容与文件扩展名不匹配。")

    asset_id = uuid4().hex
    folder = asset_dir(store, workspace, study, asset_id)
    folder.mkdir(parents=True)
    try:
        path = folder / ("source" + suffix)
        path.write_bytes(raw)
        pages = []
        if format_name == "dxf":
            preview, bounds, warnings = render_dxf_page(path)
        elif format_name == "pdf":
            metadata = drawing_view(path)
            pages = metadata["pages"]
            if not 0 <= page_index < len(pages):
                raise ValueError("PDF 页码超出范围。")
            bounds = pages[page_index]
            warnings = metadata["warnings"]
            preview = render_pdf_page(path, page_index+1)
        else:
            bounds, normalized = read_raster(path)
            warnings = ["图片底图无法自动识别房间，请两点校准后手动描区。"]
            preview = normalized or raw
        if not bounds or not preview:
            raise ValueError("底图没有可预览内容。")
        (folder / "preview").write_bytes(preview)
        cleanup_report = None
        if format_name in ("dxf", "pdf"):
            try:
                extracted = _cached_extract_contours(path, format_name, bounds, page_index=page_index)
                cleanup_report = extracted["report"]
            except Exception:
                warnings = [*warnings, "轮廓识别失败，底图已保留。请手动描区或在原软件中简化图元后重新导出。"]
                cleanup_report = {"cleanedCount": 0, "warnings": [{"code": "recognition_failed", "message": warnings[-1]}],
                                  "scaleProvenance": "inferred", "scaleConfirmed": False}
        plan = {"id": asset_id, "filename": filename, "format": format_name, "bounds": bounds, "warnings": warnings}
        if pages:
            # DrawingSurface binds one imported sheet as local page 1. Retain
            # original, 0-based page identity separately for extraction/render.
            plan.update(page_index=page_index, page_count=len(pages), preview_page=page_index,
                        asset_id=asset_id, bounds={**bounds, "page": 1})
        if cleanup_report is not None:
            plan["source_provenance"] = cleanup_report.get("scaleProvenance")
            plan["source_scale"] = cleanup_report.get("suggestedScaleFactor")
            plan["cleanup_report"] = cleanup_report
            plan["extracted_contour_count"] = cleanup_report["cleanedCount"]
        return plan
    except Exception as exc:
        remove_asset(folder, suffix)
        if isinstance(exc, ValueError):
            raise
        raise ValueError("无法安全解析底图，请检查文件是否完整。") from None


def add_drawing_routes(router, prefix, get, result, workspace_type, default_workspace):
    @router.post(prefix + "/drawing")
    async def upload_drawing(file: UploadFile, expected_revision: Annotated[int, Form(ge=1)],
                             page_index: Annotated[int, Form(ge=0, lt=100)] = 0,
                             workspace: workspace_type = default_workspace, study_id: str = "legacy"):
        store, study = get(workspace, study_id)
        if expected_revision != study["revision"]:
            raise Conflict("试算版本已变化，请重开最新版本。")
        raw = await file.read(MAX_FILE + 1)
        if not raw or len(raw) > MAX_FILE:
            raise ValueError("底图不能为空或超过 20 MB。")
        return await run_in_threadpool(save_upload, store, workspace, study, file.filename or "", raw, page_index)

    def save_upload(store, workspace, study, filename, raw, page_index):
        plan = prepare_upload(store, workspace, study, filename, raw, page_index)
        if study.get("floorplan") or study.get("canvas_changes"):
            plan["rollback_revision"] = study["revision"]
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
        try:
            src_path = asset_dir(store, workspace, saved, plan["id"]) / ("source." + plan["format"])
            if src_path.is_file():
                room_segmentation.build_wall_mask(
                    src_path, plan["format"], plan["bounds"], page_index=plan.get("page_index", 0)
                )
        except Exception:
            pass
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

    @router.post(prefix + "/drawing/undo-replacement")
    def undo_replacement(expected_revision: Annotated[int, Field(ge=1)], workspace: workspace_type = default_workspace,
                         study_id: str = "legacy"):
        store, study = get(workspace, study_id)
        if study["revision"] != expected_revision:
            raise Conflict("试算版本已变化，请重开最新版本。")
        revision = (study.get("floorplan") or {}).get("rollback_revision")
        previous = revision and store.get(workspace, COLLECTION, study["id"], revision)
        if not previous:
            raise ValueError("没有可恢复的底图版本。")
        updates = {k: previous.get(k) for k in ("floorplan", "canvas_changes", "default_canvas_changes", "scale_factor")}
        result(store, active({**study, **updates}))
        saved = store.write(workspace, COLLECTION, updates, study["id"], expected_revision, "cad_restore")
        return result(store, active(saved))

    @router.get(prefix + "/drawing/{drawing_id}/preview")
    def preview_drawing(drawing_id: str, page_index: int | None = None, workspace: workspace_type = default_workspace, study_id: str = "legacy"):
        store, study = get(workspace, study_id)
        plan = study.get("floorplan")
        if not plan or plan["id"] != drawing_id:
            raise HTTPException(404, "当前研究中没有该底图。")
        folder = asset_dir(store, workspace, study, plan.get("asset_id", drawing_id))
        page = plan.get("page_index", 0) if page_index is None else page_index
        if plan["format"] == "pdf" and page != plan.get("preview_page", 0):
            return Response(render_pdf_page(folder / "source.pdf", page+1), media_type="image/png",
                            headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "no-store"})
        if plan["format"] != "pdf" and page:
            raise ValueError("仅 PDF 支持选择页面。")
        path = folder / "preview"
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
        asset_id = plan.get("asset_id", plan["id"])
        src_path = asset_dir(store, workspace, study, asset_id) / ("source." + plan["format"])
        if not src_path.is_file():
            raise HTTPException(404, "底图原件不存在。")

        page = plan.get("page_index", 0) if payload.page_index is None else payload.page_index
        same_page = page == plan.get("page_index", 0)
        active_study = active(study)
        old_canvas = active_study["changes"].get("canvas") or {}
        calibration = old_canvas.get("calibration") if same_page else None
        inferred = calibration and calibration == plan.get("confirmed_inference")
        manual = calibration and calibration != plan.get("declared_calibration")
        override_unit = payload.unit_override if payload.unit_override and payload.unit_override != "auto" else None
        if payload.page_only:
            if plan["format"] != "pdf" or same_page or not payload.adopt:
                raise ValueError("请选择不同的 PDF 页面。")
            pages = drawing_view(src_path)["pages"]
            if page >= len(pages):
                raise ValueError("PDF 页码超出范围。")
            # Manual tracing only needs a renderable page, never a vector extraction.
            extracted = {"bounds": pages[page], "contours": [], "report": {
                "cleanedCount": 0, "scaleProvenance": "inferred", "warnings": []}}
        else:
            extracted = _cached_extract_contours(
                src_path,
                plan["format"],
                plan["bounds"],
                min_area_ratio=payload.min_area_ratio,
                include_lines=payload.include_lines,
                bridge_openings=payload.bridge_openings,
                include_blocks=payload.include_blocks,
                include_layers=payload.include_layers, page_index=page,
                calibrated_scale=calibration_scale(calibration) if (manual and not override_unit) else None,
                unit_override=payload.unit_override,
            )
        contours = extracted["contours"]
        report = extracted["report"]
        suggested_preview = report.get("suggestedScaleFactor")
        cal_scale_dec = Decimal(calibration_scale(calibration)) if calibration else None
        if override_unit and suggested_preview:
            report["scaleConfirmed"] = bool(cal_scale_dec is not None and Decimal(str(suggested_preview)) == cal_scale_dec)
        else:
            report["scaleConfirmed"] = bool(calibration)
            if inferred:
                report["scaleProvenance"] = "inferred"
        old_zones = old_canvas.get("zones", [])
        previous = {cad_pipeline.ring_key(z["points"]): z for z in old_zones if z["points"]} if same_page else {}
        for c in contours:
            old = previous.get(cad_pipeline.ring_key(c["points"]))
            if old:
                c.update(name=old["name"], existingZoneId=old["id"])
        if not payload.adopt:
            return extracted
        if payload.selected_ids is not None:
            available_ids = {c["id"] for c in contours}
            stale_ids = [sid for sid in payload.selected_ids if sid not in available_ids]
            if stale_ids:
                raise ValueError("所选轮廓与当前预览不一致或已过期，请重新预览后再采纳。")
            wanted = set(payload.selected_ids)
            contours = [c for c in contours if c["id"] in wanted]
        if not contours and not payload.page_only:
            raise ValueError("未能从该图纸提取出有效闭合房间轮廓，可手动描区、勾选图层或调低最小面积过滤比例。")

        overrides = payload.name_overrides or {}
        retained = {c["existingZoneId"] for c in contours if c.get("existingZoneId")}
        destructive = len(retained) < len(old_zones) or (not same_page and old_canvas.get("calibration"))
        if destructive and not payload.confirm_replace:
            raise ValueError("这会替换已编辑的房间或校准，请确认后再采纳。")
        if not same_page:
            render_pdf_page(src_path, page+1)  # validate before publishing the new projection
            plan = {**plan, "asset_id": asset_id, "id": f"{asset_id}-p{page+1}", "page_index": page,
                    "bounds": {**extracted["bounds"], "page": 1}}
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
                "id": c.get("existingZoneId", c["id"]),
                "name": (overrides.get(c["id"]) or c["name"]).strip()[:120] or c["name"],
                "points": c["points"],
                "drawing_id": plan["id"],
                "drawing_revision": 1,
                "page": 1,
            }
            for c in contours
        ]
        # Replacing edited geometry must not accidentally inherit an old
        # binding solely because the original CAD id still matches.
        assignments = {z["id"]: prev_assignments[z["id"]] if z["id"] in retained else default_mat for z in zones}
        retained_spatial = {
            **prev_spatial,
            "walls": {k: v for k, v in prev_spatial.get("walls", {}).items() if k in retained},
            "splices": {k: v for k, v in prev_spatial.get("splices", {}).items() if k in retained},
            "ceilings": {k: v for k, v in prev_spatial.get("ceilings", {}).items() if k in retained},
        }
        if destructive:
            plan = {**plan, "rollback_revision": study["revision"]}
        old_cal = old_canvas.get("calibration")
        old_topo_scale: Decimal | str | None = None
        if old_cal:
            old_topo_scale = calibration_scale(old_cal)
        elif (plan.get("cleanup_report") or {}).get("suggestedScaleFactor"):
            old_topo_scale = str(plan["cleanup_report"]["suggestedScaleFactor"])
        suggested = report.get("suggestedScaleFactor")
        explicit = payload.confirmed_scale is not None
        if explicit and (report["scaleProvenance"] not in ("inferred", "manual_override")
                         or plan["format"] != "dxf" or payload.confirmed_scale != suggested):
            raise ValueError("推测比例与预览不一致，请重新核对或手动校准。")
        if explicit and calibration and not override_unit:
            raise ValueError("推测比例与预览不一致，请重新核对或手动校准。")
        if not calibration and suggested and (explicit or
                (payload.apply_unit_scale and report["scaleProvenance"] == "declared" and not override_unit)):
            calibration = {"drawing_id": plan["id"], "page": 1,
                           "points": [[0.0, 0.0], [1.0, 0.0]], "length_m": suggested}
            if explicit:
                plan = {**plan, "confirmed_inference": calibration}
        elif explicit and override_unit and calibration:
            active_locks = [c for c in old_canvas.get("constraints", [])
                            if c.get("active") and (c.get("kind") == "edge_length" or (c.get("kind") in ("shared_edge", "collinear") and c.get("mode") == "offset"))]
            if active_locks:
                raise ValueError("此图纸有已锁定的尺寸或墙距，请先解锁再切换单位。")
            calibration = {"drawing_id": plan["id"], "page": 1,
                           "points": [[0.0, 0.0], [1.0, 0.0]], "length_m": cad_scale.UNIT_FACTORS[override_unit]}
            plan = {**plan, "confirmed_inference": calibration}
        elif override_unit and not explicit and calibration and suggested:
            # User previewed a different unit override and adopted contours WITHOUT confirming scale:
            # clear the stale calibration so billing stays pending instead of silently using the old unit!
            if Decimal(calibration_scale(calibration)) != Decimal(str(suggested)):
                calibration = None
                plan = {k: v for k, v in plan.items() if k not in ("confirmed_inference", "declared_calibration")}
        retained_constraints = _retained_constraints(old_canvas, zones) if same_page else []
        eff_scale_for_topo = (
            calibration_scale(calibration) if calibration
            else (str(suggested) if suggested else None)
        )
        raw_openings = extracted.get("openings", []) if payload.adopt_openings else []
        prev_s3d_for_topo = old_canvas.get("spatial3d") if same_page else None
        if (
            prev_s3d_for_topo
            and old_topo_scale
            and eff_scale_for_topo
            and abs(float(Decimal(str(old_topo_scale))) - float(Decimal(str(eff_scale_for_topo))))
            / max(float(Decimal(str(eff_scale_for_topo))), 1e-12)
            > 1e-6
            and payload.adopt_openings
        ):
            # When unit changes during re-adoption with fresh CAD opening extraction, keep manual/cv openings
            # and let raw_openings re-project fresh proposed CAD openings cleanly at the new scale.
            prev_s3d_for_topo = {
                **prev_s3d_for_topo,
                "openings": [
                    o for o in prev_s3d_for_topo.get("openings", [])
                    if o.get("source") not in ("cad_arc", "cad_block")
                ],
            }
        built_spatial3d = spatial_3d.build_spatial_topology(
            zones,
            eff_scale_for_topo,
            constraints=retained_constraints,
            raw_openings=raw_openings,
            prev_spatial3d=prev_s3d_for_topo,
            prev_scale_factor=old_topo_scale,
            drawing_id=plan["id"],
            drawing_revision=1,
            page_index=page,
            default_opening_status="proposed",
        ) if zones else None
        new_changes = {
            "budget": active_study["changes"].get("budget"),
            "assignments": assignments,
            "measurements": {},
            "spatial_config": retained_spatial,
            "selected_zone": (active_study["changes"]["selected_zone"]
                              if active_study["changes"]["selected_zone"] in retained else zones[0]["id"] if zones else ""),
            "canvas": {"zones": zones, "calibration": calibration,
                       "constraints": retained_constraints, "spatial3d": built_spatial3d},
        }
        final_cal_dec = Decimal(calibration_scale(calibration)) if calibration else None
        if override_unit and suggested:
            report["scaleConfirmed"] = bool(final_cal_dec is not None and Decimal(str(suggested)) == final_cal_dec)
        else:
            report["scaleConfirmed"] = bool(calibration)
        updated_plan = {**plan, "cleanup_report": report, "extracted_contour_count": len(zones)}
        if report["scaleProvenance"] == "declared":
            updated_plan["declared_calibration"] = calibration
        normalized, scale = normalized_changes(store, workspace, {**study, "floorplan": updated_plan}, new_changes)
        updates = {"floorplan": updated_plan, "canvas_changes": normalized, "scale_factor": scale}
        result(store, active({**study, **updates}))
        saved = store.write(workspace, COLLECTION, updates, study["id"], study["revision"], "cad_extract_contours")
        out = result(store, active(saved))
        out["cleanup_report"] = report
        return out

    @router.post(prefix + "/drawing/apply-unit")
    def apply_unit_scale(payload: ApplyUnitScale, workspace: workspace_type = default_workspace,
                         study_id: str = "legacy"):
        store, study = get(workspace, study_id)
        if payload.expected_revision != study["revision"]:
            raise Conflict("试算版本已变化，请重开最新版本。")
        plan = study.get("floorplan")
        if not plan:
            raise ValueError("请先导入底图再设置图纸单位。")
        if payload.changes is not None:
            from . import poc_spatial, poc_studies
            if "selections" in study:
                study = poc_studies.edit_study(
                    store,
                    study,
                    {"expected_revision": payload.expected_revision, "changes": payload.changes},
                )
            else:
                from .poc import Changes
                parsed_ch = parse(Changes, payload.changes).model_dump(mode="json", exclude_unset=True)
                allowed_mats = (
                    {m["id"] for m in study["source"]["materials"]}
                    | set(study.get("pool_floor_selections", {}))
                    | set(study.get("catalog_snapshots", {}))
                )
                for selected in parsed_ch["assignments"].values():
                    if selected not in allowed_mats:
                        raise ValueError("候选不在该试算冻结的材料/报价选择中。")
                if parsed_ch.get("canvas") is not None:
                    updated_study = edit_canvas(store, workspace, study, parsed_ch)
                    proj = active(updated_study)
                    zones_proj = project_board(deepcopy(study["source"]), proj)["zones"]
                    norm_sp = poc_spatial.normalize_edit(active(study), proj["changes"], zones_proj, allowed_mats)
                    study = {**updated_study, "canvas_changes": norm_sp}
                else:
                    study = {**study, "changes": parsed_ch}
        active_study = active(study)
        canvas = deepcopy(active_study["changes"].get("canvas") or {"zones": [], "calibration": None, "constraints": []})
        locked = [c for c in canvas.get("constraints", [])
                  if c.get("active") and (c.get("kind") == "edge_length" or (c.get("kind") in ("shared_edge", "collinear") and c.get("mode") == "offset"))]
        if locked:
            raise ValueError("此图纸有已锁定的尺寸或墙距，请先解锁再切换单位。")
        if payload.unit == "custom":
            if not payload.custom_scale_factor:
                raise ValueError("自定义比例必须填写正数换算系数（米/图元单位）。")
            scale_text = str(decimal(payload.custom_scale_factor, "比例系数", maximum=Decimal("1000000")))
            if Decimal(scale_text) <= 0:
                raise ValueError("比例系数必须大于 0。")
        else:
            scale_text = cad_scale.UNIT_FACTORS[payload.unit]
        prev_cal = canvas.get("calibration")
        prev_scale_val: str | None = None
        if prev_cal:
            prev_scale_val = calibration_scale(prev_cal)
        elif study.get("scale_factor"):
            prev_scale_val = str(study["scale_factor"])
        elif (plan.get("cleanup_report") or {}).get("suggestedScaleFactor"):
            prev_scale_val = str(plan["cleanup_report"]["suggestedScaleFactor"])
        cal = {"drawing_id": plan["id"], "page": 1, "points": [[0.0, 0.0], [1.0, 0.0]], "length_m": scale_text}
        canvas["calibration"] = cal
        if canvas.get("spatial3d") is not None and canvas.get("zones"):
            canvas["spatial3d"] = spatial_3d.build_spatial_topology(
                canvas["zones"],
                scale_text,
                constraints=canvas.get("constraints", []),
                prev_spatial3d=canvas.get("spatial3d"),
                prev_scale_factor=prev_scale_val,
                drawing_id=plan["id"],
                drawing_revision=1,
                page_index=plan.get("page_index", 0),
            )
        new_changes = {**active_study["changes"], "canvas": canvas}
        updated_plan = {**plan, "confirmed_inference": cal}
        report = dict(updated_plan.get("cleanup_report") or {})
        report.update(activeUnit=payload.unit, suggestedScaleFactor=scale_text, scaleProvenance="calibrated", scaleConfirmed=True)
        updated_plan["cleanup_report"] = report
        normalized, scale = normalized_changes(store, workspace, {**study, "floorplan": updated_plan}, new_changes)
        updates = {"floorplan": updated_plan, "canvas_changes": normalized, "scale_factor": scale}
        result(store, active({**study, **updates}))
        saved = store.write(workspace, COLLECTION, updates, study["id"], study["revision"], "cad_apply_unit")
        return result(store, active(saved))

    @router.post(prefix + "/drawing/pick-room")
    async def pick_room_at_point(payload: PickRoomRequest, workspace: workspace_type = default_workspace,
                                 study_id: str = "legacy"):
        store, study = get(workspace, study_id)
        if payload.expected_revision != study["revision"]:
            raise Conflict("试算版本已变化，请重开最新版本。")
        plan = study.get("floorplan")
        if not plan:
            raise ValueError("请先导入底图再使用魔棒识房。")
        asset_id = plan.get("asset_id", plan["id"])
        src_path = asset_dir(store, workspace, study, asset_id) / ("source." + plan["format"])
        if not src_path.is_file():
            raise HTTPException(404, "底图原件不存在。")
        active_study = active(study)
        canvas = active_study["changes"].get("canvas") or {}
        cal = canvas.get("calibration")
        scale_val: float | None = None
        scale_confirmed = False
        if payload.unit_override and payload.unit_override != "auto":
            scale_val = float(cad_scale.UNIT_FACTORS[payload.unit_override])
        elif cal:
            scale_val = float(calibration_scale(cal))
            scale_confirmed = True
        elif plan.get("cleanup_report", {}).get("suggestedScaleFactor"):
            scale_val = float(plan["cleanup_report"]["suggestedScaleFactor"])

        def _run():
            t0 = time.perf_counter()
            bundle = room_segmentation.build_wall_mask(
                src_path, plan["format"], plan["bounds"], page_index=plan.get("page_index", 0)
            )
            return room_segmentation.pick_room(
                bundle, payload.point, strength=payload.strength,
                manual_seals=payload.manual_seals,
                existing_zones=canvas.get("zones", []),
                draft_zone_rings=payload.draft_zones,
                scale_factor=scale_val, scale_confirmed=scale_confirmed,
                t0_override=t0,
            )

        return await run_in_threadpool(_run)

    @router.post(prefix + "/drawing/auto-rooms")
    async def auto_detect_study_rooms(payload: AutoRoomsRequest, workspace: workspace_type = default_workspace,
                                      study_id: str = "legacy"):
        store, study = get(workspace, study_id)
        if payload.expected_revision != study["revision"]:
            raise Conflict("试算版本已变化，请重开最新版本。")
        plan = study.get("floorplan")
        if not plan:
            raise ValueError("请先导入底图再执行自动房间识别。")
        asset_id = plan.get("asset_id", plan["id"])
        src_path = asset_dir(store, workspace, study, asset_id) / ("source." + plan["format"])
        if not src_path.is_file():
            raise HTTPException(404, "底图原件不存在。")
        active_study = active(study)
        canvas = active_study["changes"].get("canvas") or {}
        cal = canvas.get("calibration")
        scale_val: float | None = None
        scale_confirmed = False
        if payload.unit_override and payload.unit_override != "auto":
            scale_val = float(cad_scale.UNIT_FACTORS[payload.unit_override])
        elif cal:
            scale_val = float(calibration_scale(cal))
            scale_confirmed = True
        elif plan.get("cleanup_report", {}).get("suggestedScaleFactor"):
            scale_val = float(plan["cleanup_report"]["suggestedScaleFactor"])

        def _run():
            bundle = room_segmentation.build_wall_mask(
                src_path, plan["format"], plan["bounds"], page_index=plan.get("page_index", 0)
            )
            rooms = room_segmentation.auto_detect_rooms(
                bundle, strength=payload.strength, existing_zones=canvas.get("zones", []),
                draft_zone_rings=payload.draft_zones,
                scale_factor=scale_val, scale_confirmed=scale_confirmed,
            )
            return {"analysis_id": bundle.analysis_id, "rooms": rooms, "count": len(rooms)}

        return await run_in_threadpool(_run)

    @router.post(prefix + "/spatial/topology")
    def rebuild_spatial_topology(expected_revision: Annotated[int, Field(ge=1)],
                                 workspace: workspace_type = default_workspace,
                                 study_id: str = "legacy"):
        store, study = get(workspace, study_id)
        if expected_revision != study["revision"]:
            raise Conflict("试算版本已变化，请重开最新版本。")
        active_study = active(study)
        canvas = deepcopy(active_study["changes"].get("canvas") or {"zones": [], "calibration": None, "constraints": []})
        plan = study.get("floorplan")
        zones = canvas.get("zones") or []
        cal = canvas.get("calibration")
        scale_val = float(calibration_scale(cal)) if cal else (float(study["scale_factor"]) if study.get("scale_factor") else None)
        topo = spatial_3d.build_spatial_topology(
            zones, scale_val,
            constraints=canvas.get("constraints", []),
            prev_spatial3d=canvas.get("spatial3d"),
            drawing_id=(plan or {}).get("id", zones[0]["drawing_id"] if zones else ""),
            drawing_revision=1,
            page_index=(plan or {}).get("page_index", 0),
        ) if zones else None
        canvas["spatial3d"] = topo
        new_changes = {**active_study["changes"], "canvas": canvas}
        normalized, scale = normalized_changes(store, workspace, study, new_changes)
        updates = {"canvas_changes": normalized, "scale_factor": scale}
        result(store, active({**study, **updates}))
        saved = store.write(workspace, COLLECTION, updates, study["id"], study["revision"], "spatial_topology_rebuild")
        return result(store, active(saved))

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
