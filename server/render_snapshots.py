"""Immutable spatial render snapshots, 4-pass capture storage, atomic idempotency, and split image/pricing freshness."""

from decimal import Decimal
import hashlib
import io
import json
from pathlib import Path
import re
import sqlite3
from typing import Annotated, Any, Literal
from uuid import uuid4

from fastapi import Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from PIL import Image
from pydantic import Field, StrictInt, StrictStr
from starlette.concurrency import run_in_threadpool

from . import ai_policy, ai_render, poc_canvas, poc_spatial, room_segmentation
from .db import Conflict, now
from .spatial_3d import CameraPreset, DecimalText
from .workbench import Input

_MAX_PASS_BYTES = 10 * 1024 * 1024
_ID_RE = re.compile(r"^[a-z0-9_-]{6,64}$")


class CreateSpatialRender(Input):
    expected_revision: StrictInt = Field(ge=1)
    capture_id: StrictStr = Field(min_length=6, max_length=64)
    mode: Literal["verified_base", "ai_enhance"] = "verified_base"
    scheme: Literal["baseline", "replacement"] = "replacement"
    provider: Literal["gemini", "openai"] = "gemini"
    model: StrictStr | None = Field(default=None, max_length=120)
    max_cost_usd: DecimalText = "0.15"
    idempotency_key: StrictStr = Field(min_length=4, max_length=128)


def _canonical(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def _sha(value: Any) -> str:
    return hashlib.sha256(_canonical(value).encode("utf-8")).hexdigest()[:24]


def _pool_map(study: dict[str, Any]) -> dict[str, dict[str, Any]]:
    raw = study.get("pool_materials") or {}
    if isinstance(raw, dict):
        return {str(k): v for k, v in raw.items() if isinstance(v, dict)}
    if isinstance(raw, list):
        return {str(c.get("id")): c for c in raw if isinstance(c, dict) and c.get("id")}
    return {}


def _ensure_tables(store) -> None:
    with store.connect() as conn:
        conn.executescript("""
            CREATE TABLE IF NOT EXISTS spatial_render_snapshots (
                id TEXT PRIMARY KEY,
                workspace TEXT NOT NULL,
                study TEXT NOT NULL,
                idempotency_key TEXT NOT NULL,
                created TEXT NOT NULL,
                payload TEXT NOT NULL
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_spatial_render_idem
                ON spatial_render_snapshots(workspace, study, idempotency_key);
            CREATE INDEX IF NOT EXISTS idx_spatial_render_study
                ON spatial_render_snapshots(workspace, study, created DESC);
        """)


def _render_root(store, workspace: str, study_id: str) -> Path:
    return store.root / "spatial-renders" / workspace / study_id


def _capture_dir(store, workspace: str, study_id: str, capture_id: str) -> Path:
    if not _ID_RE.fullmatch(capture_id):
        raise HTTPException(422, "无效的捕获编号。")
    return _render_root(store, workspace, study_id) / "captures" / capture_id


def _snapshot_dir(store, workspace: str, study_id: str, render_id: str) -> Path:
    if not _ID_RE.fullmatch(render_id):
        raise HTTPException(422, "无效的效果图编号。")
    return _render_root(store, workspace, study_id) / "snapshots" / render_id


def _validate_png(raw: bytes, label: str) -> tuple[int, int]:
    if not raw or len(raw) > _MAX_PASS_BYTES:
        raise ValueError(f"{label} 为空或超过 10 MB 限制。")
    if not raw.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ValueError(f"{label} 必须为有效 PNG 格式。")
    try:
        with Image.open(io.BytesIO(raw)) as im:
            im.load()
            w, h = im.size
    except Exception:
        raise ValueError(f"{label} 图像解码失败。") from None
    if w < 16 or h < 16 or w > 2560 or h > 2560:
        raise ValueError(f"{label} 分辨率超出允许范围（16–2560px）。")
    return w, h


def _scheme_spatial_and_assignments(
    study: dict[str, Any],
    study_result: dict[str, Any],
    scheme: Literal["baseline", "replacement"] = "replacement",
) -> tuple[dict[str, Any], dict[str, str], list[dict[str, Any]], dict[str, Any]]:
    """Return (spatial_out, assignments, board_zones, effective_spatial_cfg) for the requested scheme."""
    active_study = poc_canvas.active(study)
    changes = active_study.get("changes") or {}
    spatial_cfg = poc_spatial.config_for(active_study)
    if scheme == "baseline":
        baseline_zones = ((study_result.get("baseline") or {}).get("board") or {}).get("zones") or []
        inputs = study_result.get("spatial_inputs")
        baseline_cfg = {**spatial_cfg, "splices": {}}
        quantities = {z["id"]: z.get("quantity") for z in baseline_zones if isinstance(z, dict) and z.get("id")}
        effective_measurements = {
            zid: {**m, "quantity": quantities[zid] if zid in quantities else m.get("quantity")}
            for zid, m in (changes.get("measurements") or {}).items()
        }
        effective_changes = {**changes, "measurements": effective_measurements}
        base_assignments = (
            dict(poc_canvas.confirmed_baseline(active_study))
            if "baseline_assignments" in study
            else dict.fromkeys(effective_changes.get("assignments") or {}, "poc-tile-01")
        )
        if inputs and baseline_zones:
            base_spatial = poc_spatial.calculate(
                {**effective_changes, "assignments": base_assignments, "spatial_config": baseline_cfg},
                baseline_zones,
                inputs,
            )
        else:
            base_spatial = study_result.get("spatial") or {}
        return base_spatial, base_assignments, baseline_zones, baseline_cfg

    rep_zones = ((study_result.get("replacement") or {}).get("board") or {}).get("zones") or []
    rep_spatial = study_result.get("spatial") or {}
    return rep_spatial, dict(changes.get("assignments") or {}), rep_zones, spatial_cfg


def compute_dependency_hashes(
    study: dict[str, Any],
    study_result: dict[str, Any],
    scheme: Literal["baseline", "replacement"] = "replacement",
) -> dict[str, str]:
    """Compute independent geometry, material, and pricing dependency hashes for split STALE detection."""
    active_study = poc_canvas.active(study)
    changes = active_study.get("changes") or {}
    canvas = changes.get("canvas") or {}
    plan = study.get("floorplan") or {}
    spatial_out, assignments, board_zones, spatial_cfg = _scheme_spatial_and_assignments(study, study_result, scheme)

    geom_payload = {
        "floorplanId": plan.get("id"),
        "pageIndex": plan.get("page_index", 0),
        "scaleFactor": str(study.get("scale_factor")) if study.get("scale_factor") is not None else None,
        "zones": [
            {"id": z.get("id"), "points": z.get("points")}
            for z in (canvas.get("zones") or board_zones)
        ],
        "spatial3d": canvas.get("spatial3d"),
        "wallHeights": {
            zid: str((w or {}).get("heightM", ""))
            for zid, w in (spatial_cfg.get("walls") or {}).items()
        },
    }

    selections = study.get("selections") or {}
    pool = _pool_map(study)
    catalog = (study_result.get("spatial_inputs") or {}).get("catalog") or {}
    wall_cat = {w["id"]: w for w in catalog.get("wall", []) if isinstance(w, dict) and w.get("id")}
    ceil_cat = {c["id"]: c for c in catalog.get("ceiling", []) if isinstance(c, dict) and c.get("id")}

    assigned_floor_meta = {}
    for zid, fkey in sorted(assignments.items()):
        sel = (selections.get(fkey) or {}).get("material") or {}
        pcard = pool.get(fkey) or {}
        assigned_floor_meta[zid] = {
            "id": fkey,
            "name": pcard.get("name") or sel.get("name"),
            "spec": pcard.get("spec") or sel.get("spec"),
            "color": pcard.get("color") or sel.get("color"),
            "imageUrl": pcard.get("imageUrl") or pcard.get("swatchUrl") or sel.get("imageUrl") or sel.get("image_url"),
            "referenceImageUrl": pcard.get("referenceImageUrl") or sel.get("referenceImageUrl"),
            "materialType": pcard.get("materialType") or sel.get("category"),
        }

    assigned_wall_meta = {}
    for zid, w in sorted((spatial_cfg.get("walls") or {}).items()):
        wid = (w or {}).get("materialId")
        wcard = pool.get(str(wid)) or wall_cat.get(str(wid)) or {}
        assigned_wall_meta[zid] = {
            "enabled": bool((w or {}).get("enabled")),
            "materialId": wid,
            "name": wcard.get("name"),
            "color": wcard.get("color"),
            "spec": wcard.get("spec"),
            "imageUrl": wcard.get("imageUrl") or wcard.get("swatchUrl"),
            "referenceImageUrl": wcard.get("referenceImageUrl"),
        }

    assigned_ceil_meta = {}
    for zid, c in sorted((spatial_cfg.get("ceilings") or {}).items()):
        cid = (c or {}).get("materialId")
        ccard = pool.get(str(cid)) or ceil_cat.get(str(cid)) or {}
        assigned_ceil_meta[zid] = {
            "enabled": bool((c or {}).get("enabled")),
            "materialId": cid,
            "moduleSize": (c or {}).get("moduleSize"),
            "name": ccard.get("name"),
            "color": ccard.get("color"),
            "spec": ccard.get("spec"),
            "imageUrl": ccard.get("imageUrl") or ccard.get("swatchUrl"),
            "referenceImageUrl": ccard.get("referenceImageUrl"),
        }

    mat_payload = {
        "scheme": scheme,
        "floors": assigned_floor_meta,
        "walls": assigned_wall_meta,
        "ceilings": assigned_ceil_meta,
        "splices": spatial_cfg.get("splices") or {},
    }

    floor_rules = (study_result.get("spatial_inputs") or {}).get("floorRules") or {}
    pricing_payload = {
        "scheme": scheme,
        "budget": changes.get("budget"),
        "total": spatial_out.get("total"),
        "knownSubtotal": spatial_out.get("knownSubtotal"),
        "unpricedCount": spatial_out.get("unpricedCount"),
        "rows": [
            {
                "surface": r.get("surface"),
                "layer": r.get("layer"),
                "id": r.get("id"),
                "zoneIds": r.get("zoneIds"),
                "netQuantity": r.get("netQuantity"),
                "grossQuantity": r.get("grossQuantity"),
                "packSize": r.get("packSize"),
                "packCount": r.get("packCount"),
                "packUnit": r.get("packUnit"),
                "unitPrice": r.get("unitPrice"),
                "amount": r.get("amount"),
                "rangeAmountLow": r.get("rangeAmountLow"),
                "rangeAmountHigh": r.get("rangeAmountHigh"),
                "scenarioEstimate": r.get("scenarioEstimate"),
                "status": r.get("status"),
                "priceTier": r.get("priceTier"),
            }
            for r in (spatial_out.get("rows") or [])
        ],
        "floorRules": {
            k: {
                "unitPrice": (v or {}).get("unitPrice"),
                "rangeLow": (v or {}).get("rangeLow"),
                "rangeHigh": (v or {}).get("rangeHigh"),
                "pack": (v or {}).get("pack"),
                "packUnit": (v or {}).get("packUnit"),
                "priceTier": (v or {}).get("priceTier"),
            }
            for k, v in sorted(floor_rules.items())
            if k in set(assignments.values())
        },
    }

    return {
        "geometryHash": _sha(geom_payload),
        "materialHash": _sha(mat_payload),
        "pricingHash": _sha(pricing_payload),
    }


def evaluate_render_freshness(
    snapshot: dict[str, Any],
    study: dict[str, Any],
    study_result: dict[str, Any],
) -> dict[str, Any]:
    scheme = snapshot.get("scheme") or (snapshot.get("evidence") or {}).get("scheme") or "replacement"
    if scheme not in ("baseline", "replacement"):
        scheme = "replacement"
    live = compute_dependency_hashes(study, study_result, scheme=scheme)
    reasons: list[str] = []
    image_stale = False
    pricing_stale = False

    if live["geometryHash"] != snapshot.get("geometryHash"):
        image_stale = True
        reasons.append("空间几何、房间边界或门窗洞口已变更")
    if live["materialHash"] != snapshot.get("materialHash"):
        image_stale = True
        reasons.append("地面、墙面或吊顶选材已变更")
    if live["pricingHash"] != snapshot.get("pricingHash"):
        pricing_stale = True
        reasons.append("单价、报价、预算或采购算量结果已变更")

    return {
        "imageStatus": "STALE" if image_stale else "FRESH",
        "pricingStatus": "STALE" if pricing_stale else "FRESH",
        "staleReasons": reasons,
    }


def _build_evidence(
    study: dict[str, Any],
    study_result: dict[str, Any],
    scheme: Literal["baseline", "replacement"] = "replacement",
) -> dict[str, Any]:
    spatial_out, assignments, board_zones, spatial_cfg = _scheme_spatial_and_assignments(study, study_result, scheme)
    floor_rules = (study_result.get("spatial_inputs") or {}).get("floorRules") or {}
    catalog = (study_result.get("spatial_inputs") or {}).get("catalog") or {}
    wall_by_id = {w["id"]: w["name"] for w in catalog.get("wall", [])}
    ceil_by_id = {c["id"]: c["name"] for c in catalog.get("ceiling", [])}
    selections = study.get("selections") or {}
    pool = _pool_map(study)

    rooms = []
    for z in board_zones:
        zid = z["id"]
        fkey = assignments.get(zid, "")
        frule = floor_rules.get(fkey) or {}
        fsel = (selections.get(fkey) or {}).get("material") or {}
        pcard = pool.get(fkey) or {}
        wcfg = (spatial_cfg.get("walls") or {}).get(zid) or {}
        ccfg = (spatial_cfg.get("ceilings") or {}).get(zid) or {}
        wid = wcfg.get("materialId")
        cid = ccfg.get("materialId")
        rooms.append({
            "zoneId": zid,
            "zoneName": z.get("name", zid),
            "areaM2": (spatial_out.get("rooms") or {}).get(zid, {}).get("floor"),
            "floorMaterial": frule.get("name") or pcard.get("name") or fsel.get("name") or "待选地面材料",
            "floorSpec": pcard.get("spec") or fsel.get("spec") or "见规格书",
            "wallMaterial": (
                (pool.get(str(wid)) or {}).get("name") or wall_by_id.get(wid)
                if wcfg.get("enabled") and wid != "wall-none"
                else None
            ),
            "ceilingMaterial": (
                (pool.get(str(cid)) or {}).get("name") or ceil_by_id.get(cid)
                if ccfg.get("enabled")
                else None
            ),
        })

    rows = [
        {
            "surface": r.get("surface", ""),
            "name": r.get("name", ""),
            "zoneIds": r.get("zoneIds") or [],
            "netQuantity": r.get("netQuantity"),
            "packCount": r.get("packCount"),
            "packUnit": r.get("packUnit"),
            "unitPrice": r.get("unitPrice"),
            "amount": r.get("amount"),
            "status": r.get("status", ""),
        }
        for r in (spatial_out.get("rows") or [])
    ]

    return {
        "studyName": study.get("name", "空间方案"),
        "scheme": scheme,
        "totalAmount": spatial_out.get("total"),
        "knownSubtotal": spatial_out.get("knownSubtotal", "0.00"),
        "rooms": rooms,
        "procurementRows": rows,
    }


def _collect_local_swatches(
    store,
    workspace: str,
    study: dict[str, Any],
    scheme: Literal["baseline", "replacement"] = "replacement",
) -> tuple[list[bytes], list[str]]:
    """Read local swatch reference PNGs for assigned floor/wall/ceiling intake materials."""
    active_study = poc_canvas.active(study)
    changes = active_study.get("changes") or {}
    spatial_cfg = changes.get("spatial_config") or {}
    assigned_ids: set[str] = set()
    if scheme == "baseline" and "baseline_assignments" in study:
        assigned_ids.update(str(v) for v in poc_canvas.confirmed_baseline(study).values() if v)
    else:
        assigned_ids.update(str(v) for v in (changes.get("assignments") or {}).values() if v)
    for w in (spatial_cfg.get("walls") or {}).values():
        if (w or {}).get("enabled") and (w or {}).get("materialId"):
            assigned_ids.add(str(w["materialId"]))
    for c in (spatial_cfg.get("ceilings") or {}).values():
        if (c or {}).get("enabled") and (c or {}).get("materialId"):
            assigned_ids.add(str(c["materialId"]))

    swatch_dir = store.root / workspace / "swatches" / study["id"]
    images: list[bytes] = []
    labels: list[str] = []
    for cid, card in _pool_map(study).items():
        if assigned_ids and cid not in assigned_ids:
            continue
        if re.fullmatch(r"intake-[a-f0-9]{32}", str(cid)):
            ref_path = swatch_dir / f"{cid}.ref.png"
            sq_path = swatch_dir / f"{cid}.png"
            target = ref_path if ref_path.is_file() else sq_path
            if target.is_file():
                images.append(target.read_bytes())
                labels.append(f"{card.get('name', cid)} ({card.get('spec', '')})")
        if len(images) >= 4:
            break
    return images, labels


def _is_pending_payload(raw_payload: str) -> bool:
    try:
        obj = json.loads(raw_payload)
        return isinstance(obj, dict) and obj.get("_status") == "pending"
    except Exception:
        return False


def add_routes(router, prefix, store, get, result, workspace_type, default_workspace):
    _ensure_tables(store)

    @router.post(prefix + "/spatial/captures")
    async def upload_capture(
        expected_revision: Annotated[int, Form(ge=1)],
        camera_json: Annotated[str, Form(max_length=4000)],
        base: UploadFile,
        edges: UploadFile,
        depth: UploadFile,
        surface_ids: UploadFile,
        scheme: Annotated[Literal["baseline", "replacement"], Form()] = "replacement",
        workspace: workspace_type = default_workspace,
        study_id: str = "legacy",
    ):
        study = get(workspace, study_id)
        if expected_revision != study["revision"]:
            raise Conflict("试算版本已变化，请重开最新版本。")
        try:
            camera = CameraPreset.model_validate(json.loads(camera_json)).model_dump()
        except Exception as exc:
            raise ValueError(f"相机参数无效：{exc}") from None

        raw_passes = {
            "base": await base.read(_MAX_PASS_BYTES + 1),
            "edges": await edges.read(_MAX_PASS_BYTES + 1),
            "depth": await depth.read(_MAX_PASS_BYTES + 1),
            "surface_ids": await surface_ids.read(_MAX_PASS_BYTES + 1),
        }
        dims = {}
        for name, raw in raw_passes.items():
            dims[name] = _validate_png(raw, name)
        if len(set(dims.values())) != 1:
            raise ValueError("四通道渲染帧（base/edges/depth/surface_ids）分辨率必须完全一致。")

        live_res = result(store, poc_canvas.active(study))
        hashes = compute_dependency_hashes(study, live_res, scheme=scheme)

        cap_id = "cap-" + uuid4().hex[:14]
        cap_dir = _capture_dir(store, workspace, study["id"], cap_id)
        cap_dir.mkdir(parents=True, exist_ok=True)
        for name, raw in raw_passes.items():
            (cap_dir / f"{name}.png").write_bytes(raw)
        capture_hash = hashlib.sha256(
            raw_passes["base"] + raw_passes["edges"] + raw_passes["depth"] + raw_passes["surface_ids"]
        ).hexdigest()[:24]
        meta = {
            "captureId": cap_id,
            "studyRevision": study["revision"],
            "scheme": scheme,
            "camera": camera,
            "size": list(dims["base"]),
            "captureHash": capture_hash,
            "geometryHash": hashes["geometryHash"],
            "materialHash": hashes["materialHash"],
            "createdAt": now(),
        }
        (cap_dir / "meta.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
        return meta

    @router.post(prefix + "/spatial/renders")
    async def create_render(
        payload: CreateSpatialRender,
        workspace: workspace_type = default_workspace,
        study_id: str = "legacy",
    ):
        study = get(workspace, study_id)
        if payload.expected_revision != study["revision"]:
            raise Conflict("试算版本已变化，请重开最新版本。")

        cap_dir = _capture_dir(store, workspace, study["id"], payload.capture_id)
        meta_path = cap_dir / "meta.json"
        if not meta_path.is_file():
            raise HTTPException(404, "找不到对应的空间捕获帧，请重新捕获视角。")
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except Exception:
            raise Conflict("三维捕获帧元数据损坏，请重新抓取。") from None
        if not isinstance(meta, dict):
            raise Conflict("三维捕获帧元数据损坏，请重新抓取。")
        cap_id_meta = meta.get("captureId")
        cap_rev = meta.get("studyRevision")
        cap_scheme = meta.get("scheme")
        cap_geom = meta.get("geometryHash")
        cap_mat = meta.get("materialHash")
        cap_camera = meta.get("camera")
        cap_hash = meta.get("captureHash")
        if (
            not isinstance(cap_id_meta, str)
            or cap_id_meta != payload.capture_id
            or cap_rev is None
            or cap_scheme not in ("baseline", "replacement")
            or not cap_geom
            or not cap_mat
            or not isinstance(cap_camera, dict)
            or not isinstance(cap_hash, str)
            or not cap_hash
        ):
            raise Conflict("三维捕获帧元数据不完整或编号不匹配，请重新抓取。")
        try:
            validated_camera = CameraPreset.model_validate(cap_camera).model_dump()
        except Exception:
            raise Conflict("三维捕获帧相机参数无效，请重新抓取。") from None
        if cap_rev != study["revision"]:
            raise Conflict("三维捕获帧与当前研究版本不一致，请重新抓取。")
        if cap_scheme != payload.scheme:
            raise Conflict("三维捕获帧对应的 A/B 方案与当前请求不一致，请重新抓取。")

        live_res = result(store, poc_canvas.active(study))
        hashes = compute_dependency_hashes(study, live_res, scheme=payload.scheme)
        if cap_geom != hashes["geometryHash"]:
            raise Conflict("捕获帧之后空间几何已变化，请重新抓取。")
        if cap_mat != hashes["materialHash"]:
            raise Conflict("捕获帧之后材质选型已变化，请重新抓取。")

        evidence = _build_evidence(study, live_res, scheme=payload.scheme)

        # Prepare and strictly validate all 4 pass PNGs + fingerprint BEFORE atomic claim / budget reservation!
        pass_files = ("base", "edges", "depth", "surface_ids")
        loaded_passes: dict[str, bytes] = {}
        loaded_dims: dict[str, tuple[int, int]] = {}
        for pname in pass_files:
            ppath = cap_dir / f"{pname}.png"
            if not ppath.is_file():
                raise Conflict("三维捕获帧通道文件缺失，请重新抓取。")
            raw_p = ppath.read_bytes()
            try:
                loaded_dims[pname] = _validate_png(raw_p, pname)
            except ValueError as exc:
                raise Conflict(f"三维捕获帧通道图像损坏：{exc}") from None
            loaded_passes[pname] = raw_p
        if len(set(loaded_dims.values())) != 1:
            raise Conflict("三维捕获帧四通道分辨率不一致，请重新抓取。")
        base_bytes = loaded_passes["base"]
        edges_bytes = loaded_passes["edges"]
        depth_bytes = loaded_passes["depth"]
        sid_bytes = loaded_passes["surface_ids"]
        recomputed_cap_hash = hashlib.sha256(base_bytes + edges_bytes + depth_bytes + sid_bytes).hexdigest()[:24]
        if cap_hash != recomputed_cap_hash:
            raise Conflict("三维捕获帧校验指纹不匹配，请重新抓取。")
        meta["camera"] = validated_camera

        prompt = ""
        ai_inputs: list[bytes] = []
        est_cost = Decimal("0")
        if payload.mode == "ai_enhance":
            ai_policy.require_cloud_ai_allowed("空间效果图生成")
            est_cost = ai_render.GEMINI_ESTIMATED_COST_USD if payload.provider == "gemini" else ai_render.OPENAI_ESTIMATED_COST_USD
            swatches, swatch_labels = _collect_local_swatches(store, workspace, study, scheme=payload.scheme)
            prompt = ai_render.build_render_prompt(evidence, swatch_labels)
            ai_inputs = [base_bytes, edges_bytes, depth_bytes, *swatches]

        # Atomic idempotency claim BEFORE reserving budget or invoking cloud provider
        render_id = "rnd-" + uuid4().hex[:14]
        created_at = now()
        pending_payload = json.dumps({"_status": "pending", "id": render_id}, ensure_ascii=False)
        claimed = False
        with store.connect() as conn:
            try:
                conn.execute(
                    "INSERT INTO spatial_render_snapshots(id, workspace, study, idempotency_key, created, payload) VALUES (?, ?, ?, ?, ?, ?)",
                    (render_id, workspace, study["id"], payload.idempotency_key, created_at, pending_payload),
                )
                claimed = True
            except sqlite3.IntegrityError:
                existing = conn.execute(
                    "SELECT payload FROM spatial_render_snapshots WHERE workspace=? AND study=? AND idempotency_key=?",
                    (workspace, study["id"], payload.idempotency_key),
                ).fetchone()
                if existing and not _is_pending_payload(existing[0]):
                    snap = json.loads(existing[0])
                    if (
                        snap.get("scheme", "replacement") != payload.scheme
                        or snap.get("mode") != payload.mode
                        or snap.get("captureId") != payload.capture_id
                        or (payload.mode == "ai_enhance" and snap.get("provider") != payload.provider)
                    ):
                        raise HTTPException(409, "该幂等键已被其他方案、模式或捕获帧的渲染快照占用，请更换幂等键。") from None
                    snap["freshness"] = evaluate_render_freshness(snap, study, live_res)
                    return snap
                raise HTTPException(409, "相同幂等键的渲染请求正在处理中，请稍候重试。") from None

        def _cleanup_pending():
            with store.connect() as conn:
                conn.execute(
                    "DELETE FROM spatial_render_snapshots WHERE id=? AND workspace=? AND study=?",
                    (render_id, workspace, study["id"]),
                )

        provider_succeeded = False
        try:
            out_dir = _snapshot_dir(store, workspace, study["id"], render_id)
            out_dir.mkdir(parents=True, exist_ok=True)
            (out_dir / "base.png").write_bytes(base_bytes)
            (out_dir / "edges.png").write_bytes(edges_bytes)
            (out_dir / "depth.png").write_bytes(depth_bytes)
            (out_dir / "surface_ids.png").write_bytes(sid_bytes)

            if payload.mode == "verified_base":
                output_bytes = base_bytes
                provider_used = "local"
                requested_model = "threejs-pbr-local"
                resolved_model = "threejs-pbr-local"
                cost_usd = Decimal("0")
                verification = "verified_base"
                ver_metrics = {
                    "edgeOverlap": 1.0,
                    "colorDelta": 0.0,
                    "notes": ["本地确定性真实尺度三维基准图（离线 · 零云端费用）。"],
                }
            else:
                max_cost = Decimal(payload.max_cost_usd)
                reserved_day = ai_policy.check_and_reserve_budget(est_cost, max_cost)
                provider_info: dict[str, Any] = {"model": payload.model or payload.provider, "cost": est_cost}

                def _mark_provider_success(resolved_m: str, billed_cost: Decimal) -> None:
                    nonlocal provider_succeeded
                    provider_succeeded = True
                    provider_info["model"] = resolved_m
                    provider_info["cost"] = billed_cost

                def _call_provider():
                    if payload.provider == "gemini":
                        return ai_render.call_gemini_image(
                            prompt, ai_inputs, payload.model, on_provider_success=_mark_provider_success
                        )
                    return ai_render.call_openai_image(
                        prompt, ai_inputs, payload.model, on_provider_success=_mark_provider_success
                    )

                local_encode_err: str | None = None
                try:
                    output_bytes, resolved_model, actual_cost = await run_in_threadpool(_call_provider)
                    provider_succeeded = True
                except Exception as exc:
                    if not provider_succeeded:
                        ai_policy.release_budget(est_cost, day=reserved_day)
                        raise HTTPException(502, f"云端效果图生成失败：{exc}") from None
                    # Provider returned HTTP 200 with payload, but local PNG decode/encode failed:
                    # keep reservation + SQLite idempotency claim and degrade cleanly to concept!
                    output_bytes = base_bytes
                    resolved_model = str(provider_info["model"])
                    actual_cost = provider_info["cost"]
                    local_encode_err = str(exc)

                provider_used = payload.provider
                requested_model = payload.model or resolved_model
                cost_usd = actual_cost
                if local_encode_err is not None:
                    verification = "concept"
                    ver_metrics = {
                        "edgeOverlap": None,
                        "colorDelta": None,
                        "notes": [f"云端模型已返回图像，但本地图像解码/编码失败（{local_encode_err}），已保守降级为概念参考并保留幂等记录。"],
                    }
                else:
                    try:
                        val = await run_in_threadpool(
                            ai_render.validate_rendered_output, base_bytes, edges_bytes, sid_bytes, output_bytes
                        )
                        verification = val["verification"]
                        ver_metrics = {
                            "edgeOverlap": val["edgeOverlap"],
                            "colorDelta": val["colorDelta"],
                            "notes": val["notes"],
                        }
                    except Exception as val_exc:
                        verification = "concept"
                        ver_metrics = {
                            "edgeOverlap": None,
                            "colorDelta": None,
                            "notes": [f"后验图像校验未能完成（{val_exc}），已保守降级标注为概念参考。"],
                        }

            (out_dir / "output.png").write_bytes(output_bytes)
            base_api = f"/api/poc/studies/{study['id']}/spatial/renders/{render_id}/asset" if prefix.startswith("/{study_id}") else f"/api/poc/spatial/renders/{render_id}/asset"
            snapshot = {
                "version": 1,
                "id": render_id,
                "studyId": study["id"],
                "studyRevision": study["revision"],
                "scheme": payload.scheme,
                "captureId": payload.capture_id,
                "createdAt": created_at,
                "mode": payload.mode,
                "camera": meta["camera"],
                "geometryHash": hashes["geometryHash"],
                "materialHash": hashes["materialHash"],
                "pricingHash": hashes["pricingHash"],
                "captureHash": meta["captureHash"],
                "provider": provider_used,
                "requestedModel": requested_model,
                "resolvedModel": resolved_model,
                "verification": verification,
                "verificationMetrics": ver_metrics,
                "costUsd": format(cost_usd, "f"),
                "assets": {
                    "output": f"{base_api}/output?workspace={workspace}",
                    "base": f"{base_api}/base?workspace={workspace}",
                    "edges": f"{base_api}/edges?workspace={workspace}",
                    "depth": f"{base_api}/depth?workspace={workspace}",
                },
                "evidence": evidence,
            }
            with store.connect() as conn:
                conn.execute(
                    "UPDATE spatial_render_snapshots SET payload=? WHERE id=? AND workspace=? AND study=?",
                    (json.dumps(snapshot, ensure_ascii=False), render_id, workspace, study["id"]),
                )
            snapshot["freshness"] = evaluate_render_freshness(snapshot, study, live_res)
            return snapshot
        except Exception:
            if claimed and not provider_succeeded:
                _cleanup_pending()
            raise

    @router.get(prefix + "/spatial/renders")
    def list_renders(workspace: workspace_type = default_workspace, study_id: str = "legacy"):
        study = get(workspace, study_id)
        live_res = result(store, poc_canvas.active(study))
        with store.connect() as conn:
            rows = conn.execute(
                "SELECT payload FROM spatial_render_snapshots WHERE workspace=? AND study=? ORDER BY created DESC LIMIT 30",
                (workspace, study["id"]),
            ).fetchall()
        items = []
        for r in rows:
            if _is_pending_payload(r[0]):
                continue
            snap = json.loads(r[0])
            snap["freshness"] = evaluate_render_freshness(snap, study, live_res)
            items.append(snap)
        return items

    @router.get(prefix + "/spatial/renders/{render_id}")
    def get_render(render_id: str, workspace: workspace_type = default_workspace, study_id: str = "legacy"):
        study = get(workspace, study_id)
        with store.connect() as conn:
            row = conn.execute(
                "SELECT payload FROM spatial_render_snapshots WHERE id=? AND workspace=? AND study=?",
                (render_id, workspace, study["id"]),
            ).fetchone()
        if not row or _is_pending_payload(row[0]):
            raise HTTPException(404, "找不到对应的空间效果图快照。")
        snap = json.loads(row[0])
        live_res = result(store, poc_canvas.active(study))
        snap["freshness"] = evaluate_render_freshness(snap, study, live_res)
        return snap

    @router.get(prefix + "/spatial/renders/{render_id}/freshness")
    def get_render_freshness(render_id: str, workspace: workspace_type = default_workspace, study_id: str = "legacy"):
        study = get(workspace, study_id)
        with store.connect() as conn:
            row = conn.execute(
                "SELECT payload FROM spatial_render_snapshots WHERE id=? AND workspace=? AND study=?",
                (render_id, workspace, study["id"]),
            ).fetchone()
        if not row or _is_pending_payload(row[0]):
            raise HTTPException(404, "找不到对应的空间效果图快照。")
        snap = json.loads(row[0])
        live_res = result(store, poc_canvas.active(study))
        return evaluate_render_freshness(snap, study, live_res)

    @router.get(prefix + "/spatial/renders/{render_id}/asset/{kind}")
    def get_render_asset(
        render_id: str,
        kind: Literal["output", "base", "edges", "depth", "surface_ids"],
        workspace: workspace_type = default_workspace,
        study_id: str = "legacy",
    ):
        study = get(workspace, study_id)
        snap_dir = _snapshot_dir(store, workspace, study["id"], render_id)
        file_path = snap_dir / f"{kind}.png"
        if not file_path.is_file():
            raise HTTPException(404, "渲染图像文件不存在。")
        return FileResponse(file_path, media_type="image/png", headers={"X-Content-Type-Options": "nosniff"})

    @router.post(prefix + "/drawing/vision-hints")
    async def drawing_vision_hints(
        expected_revision: Annotated[int, Form(ge=1)] | None = None,
        workspace: workspace_type = default_workspace,
        study_id: str = "legacy",
    ):
        """Optional vision-assisted room label / scale hint extractor (explicitly gated by ai_policy)."""
        study = get(workspace, study_id)
        if expected_revision is not None and expected_revision != study["revision"]:
            raise Conflict("试算版本已变化，请重开最新版本。")
        plan = study.get("floorplan")
        if not plan:
            raise ValueError("请先导入底图再执行视觉语义标注辅助。")
        ai_policy.require_cloud_ai_allowed("图纸视觉语义标注辅助")
        asset_id = plan.get("asset_id", plan["id"])
        asset_folder = poc_canvas.asset_dir(store, workspace, study, asset_id)
        preview_path = asset_folder / "preview"
        src_path = asset_folder / ("source." + plan["format"])
        if plan.get("format") == "dxf":
            if not src_path.is_file():
                raise HTTPException(404, "底图原件不存在。")
            try:
                raw = await run_in_threadpool(room_segmentation.rasterize_dxf_for_vision, src_path, plan["bounds"], 1536)
            except Exception:
                raise HTTPException(422, "DXF 底图光栅化失败，已阻止不必要的云端视觉调用。") from None
        elif preview_path.is_file():
            raw = preview_path.read_bytes()
        elif src_path.is_file() and plan.get("format") in ("png", "jpg", "jpeg", "webp"):
            raw = src_path.read_bytes()
        elif not src_path.is_file():
            raise HTTPException(404, "底图原件不存在。")
        else:
            raise HTTPException(422, "当前底图格式缺少可视觉识别的栅格预览图。")
        try:
            with Image.open(io.BytesIO(raw)) as probe:
                probe.verify()
        except Exception:
            raise HTTPException(422, "底图预览图像无法解码，已阻止不必要的云端视觉调用。") from None
        with ai_policy.guard_paid_call("图纸视觉语义标注辅助", Decimal("0.01")):
            return await run_in_threadpool(ai_render.extract_vision_hints, raw, plan["bounds"])
