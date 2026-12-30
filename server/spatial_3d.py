"""Spatial 2.5D/3D shared-wall topology, door/window opening schema, and exact Decimal takeoff helpers."""
from __future__ import annotations

from decimal import Decimal, localcontext
import hashlib
import math
from typing import Annotated, Any, Literal

from pydantic import Field, StrictBool, StrictFloat, StrictInt, StrictStr, model_validator

from . import cad_openings
from .workbench import Input

Identity = Annotated[StrictStr, Field(min_length=1, max_length=200)]
DecimalText = Annotated[StrictStr, Field(max_length=64, pattern=r"^(0|[1-9]\d*)(\.\d+)?$")]
Finite = Annotated[StrictFloat, Field(allow_inf_nan=False)]
Point = tuple[Finite, Finite]


class EdgeRef3D(Input):
    zoneId: Identity
    edgeIndex: StrictInt = Field(ge=0, lt=500)
    startT: DecimalText | None = None
    endT: DecimalText | None = None
    startM: DecimalText | None = None
    endM: DecimalText | None = None

    @model_validator(mode="after")
    def _check_intervals(self) -> "EdgeRef3D":
        if (self.startT is None) != (self.endT is None):
            raise ValueError("墙面归一化区间 startT 与 endT 必须同时提供。")
        if self.startT is not None and self.endT is not None:
            st, et = Decimal(self.startT), Decimal(self.endT)
            if st < 0 or et > 1 or et <= st:
                raise ValueError("墙面归一化区间必须满足 0 <= startT < endT <= 1。")
        if (self.startM is None) != (self.endM is None):
            raise ValueError("墙面物理区间 startM 与 endM 必须同时提供。")
        if self.startM is not None and self.endM is not None:
            sm, em = Decimal(self.startM), Decimal(self.endM)
            if sm < 0 or em <= sm:
                raise ValueError("墙面物理区间必须满足 0 <= startM < endM。")
        return self


class WallRun(Input):
    id: Identity
    a: Point
    b: Point
    faces: list[EdgeRef3D] = Field(min_length=1, max_length=2)
    thicknessM: DecimalText = "0.1524"
    thicknessSource: Literal["measured", "inferred", "default", "manual"] = "default"
    boundaryMode: Literal["clear", "centerline", "unknown"] = "clear"


class Opening(Input):
    id: Identity
    wallId: Identity
    kind: Literal["door", "window"]
    offsetM: DecimalText
    widthM: DecimalText
    sillM: DecimalText
    headM: DecimalText
    source: Literal["cad_arc", "cad_block", "cv", "manual"] = "manual"
    confidence: Finite = Field(default=1.0, ge=0.0, le=1.0)
    status: Literal["proposed", "confirmed", "rejected"] = "confirmed"
    heightSource: Literal["default", "measured", "manual"] = "default"
    interruptsSkirting: StrictBool = True
    evidenceIds: list[Identity] = Field(default_factory=list, max_length=16)


class Room3DConfig(Input):
    zoneId: Identity
    openingMode: Literal["legacy", "structured"] = "legacy"
    fallbackHeightM: DecimalText = "2.8"
    heightSource: Literal["default", "measured", "manual"] = "default"
    flooringRotationDeg: Finite = 0.0
    flooringOrigin: Point | None = None
    groutMm: DecimalText = "2"


class CameraPreset(Input):
    id: Identity
    zoneId: StrictStr = Field(default="", max_length=200)
    mode: Literal["dollhouse", "interior"]
    anchor: Point
    eyeHeightM: DecimalText = "1.6"
    yawDeg: Finite = 35.0
    pitchDeg: Finite = Field(default=0.0, ge=-89.0, le=89.0)
    fovDeg: Finite = Field(default=60.0, ge=45.0, le=75.0)
    orthoHeightM: DecimalText | None = None


class Spatial3D(Input):
    version: Literal[1] = 1
    drawingId: StrictStr = Field(default="", max_length=200)
    drawingRevision: StrictInt = Field(default=1, ge=1)
    pageIndex: StrictInt = Field(default=0, ge=0, lt=100)
    topologyHash: StrictStr = Field(default="", max_length=128)
    walls: list[WallRun] = Field(default_factory=list, max_length=5000)
    rooms: dict[Identity, Room3DConfig] = Field(default_factory=dict, max_length=100)
    openings: list[Opening] = Field(default_factory=list, max_length=2000)


def _fmt_dec(val: Decimal) -> str:
    txt = format(val.quantize(Decimal("0.0001")), "f")
    if "." in txt:
        txt = txt.rstrip("0").rstrip(".")
    return txt or "0"


def _fmt_exact_dec(val: Decimal) -> str:
    """Format physical metre quantities with 12-decimal precision so clipping never introduces billing rounding drift."""
    q = val.quantize(Decimal("0.000000000001"))
    txt = format(q, "f")
    if "." in txt:
        txt = txt.rstrip("0").rstrip(".")
    return txt or "0"


def _fmt_t(val: float) -> str:
    txt = format(Decimal(f"{val:.12f}"), "f")
    if "." in txt:
        txt = txt.rstrip("0").rstrip(".")
    return txt or "0"


def _exact_face_interval_m(
    wall: dict[str, Any],
    face: dict[str, Any],
    scale_m: Decimal,
    zone_points_by_id: dict[str, list[Any]] | None,
) -> tuple[Decimal, Decimal] | None:
    """Compute exact physical [start_m, end_m] for a room face along wall a->b using Decimal geometry."""
    if zone_points_by_id is None:
        return None
    pts = zone_points_by_id.get(str(face.get("zoneId") or ""))
    if not pts:
        return None
    eidx = int(face.get("edgeIndex", -1))
    if eidx < 0 or eidx >= len(pts) - 1:
        return None
    zero = Decimal(0)
    with localcontext(prec=60):
        ax = Decimal(str(wall["a"][0]))
        ay = Decimal(str(wall["a"][1]))
        bx = Decimal(str(wall["b"][0]))
        by = Decimal(str(wall["b"][1]))
        p0x = Decimal(str(pts[eidx][0]))
        p0y = Decimal(str(pts[eidx][1]))
        p1x = Decimal(str(pts[eidx + 1][0]))
        p1y = Decimal(str(pts[eidx + 1][1]))
        wdx = bx - ax
        wdy = by - ay
        if wdy == zero and wdx != zero:
            sign = Decimal(1) if wdx > zero else Decimal(-1)
            wlen_src = abs(wdx)
            d0 = (p0x - ax) * sign
            d1 = (p1x - ax) * sign
        elif wdx == zero and wdy != zero:
            sign = Decimal(1) if wdy > zero else Decimal(-1)
            wlen_src = abs(wdy)
            d0 = (p0y - ay) * sign
            d1 = (p1y - ay) * sign
        else:
            sq = wdx * wdx + wdy * wdy
            if sq <= zero:
                return None
            wlen_src = sq.sqrt()
            d0 = ((p0x - ax) * wdx + (p0y - ay) * wdy) / wlen_src
            d1 = ((p1x - ax) * wdx + (p1y - ay) * wdy) / wlen_src
        lo = max(zero, min(wlen_src, min(d0, d1)))
        hi = max(lo, min(wlen_src, max(d0, d1)))
        return lo * scale_m, hi * scale_m


def _canonical_wall_id(a: tuple[float, float], b: tuple[float, float], faces: list[dict[str, Any]]) -> str:
    f_sig = ",".join(sorted(f"{f['zoneId']}:{f['edgeIndex']}" for f in faces))
    sig = f"{f_sig}|{round(a[0], 3)},{round(a[1], 3)}->{round(b[0], 3)},{round(b[1], 3)}".encode()
    return "w-" + hashlib.sha256(sig).hexdigest()[:12]


def _order_pts(a: tuple[float, float], b: tuple[float, float]) -> tuple[tuple[float, float], tuple[float, float]]:
    return (a, b) if (a[0] < b[0] - 1e-6 or (abs(a[0] - b[0]) <= 1e-6 and a[1] <= b[1])) else (b, a)


def build_spatial_topology(
    zones: list[dict[str, Any]],
    scale_factor: Decimal | str | float | None,
    constraints: list[dict[str, Any]] = (),
    raw_openings: list[dict[str, Any]] = (),
    prev_spatial3d: dict[str, Any] | None = None,
    prev_scale_factor: Decimal | str | float | None = None,
    drawing_id: str = "",
    drawing_revision: int = 1,
    page_index: int = 0,
    default_opening_status: str = "proposed",
) -> dict[str, Any]:
    """Build deduplicated shared-wall WallRun topology and project/carry-forward Opening records."""
    scale_dec = Decimal(str(scale_factor)) if scale_factor is not None and Decimal(str(scale_factor)) > 0 else Decimal("0.001")
    scale = float(scale_dec)
    edges: list[dict[str, Any]] = []
    for z in zones:
        pts = z.get("points")
        if not pts or len(pts) < 4:
            continue
        zid = z["id"]
        n = len(pts) - 1
        for idx in range(n):
            a = (float(pts[idx][0]), float(pts[idx][1]))
            b = (float(pts[idx + 1][0]), float(pts[idx + 1][1]))
            length = math.hypot(b[0] - a[0], b[1] - a[1])
            if length <= 1e-6:
                continue
            p0, p1 = _order_pts(a, b)
            dx, dy = p1[0] - p0[0], p1[1] - p0[1]
            ux, uy = dx / length, dy / length
            u0 = p0[0] * ux + p0[1] * uy
            u1 = p1[0] * ux + p1[1] * uy
            v = -p0[0] * uy + p0[1] * ux
            edges.append({
                "zoneId": zid,
                "edgeIndex": idx,
                "a": p0,
                "b": p1,
                "ux": ux,
                "uy": uy,
                "u0": min(u0, u1),
                "u1": max(u0, u1),
                "v": v,
                "length": length,
                "used": False,
            })

    # Index explicit shared_edge constraints for priority pairing
    shared_pairs: dict[tuple[str, int], tuple[tuple[str, int], float | None]] = {}
    for c in constraints or ():
        if c.get("kind") == "shared_edge" and c.get("active", True):
            ra = (c["a"]["zoneId"], int(c["a"]["edgeIndex"]))
            rb = (c["b"]["zoneId"], int(c["b"]["edgeIndex"]))
            off = float(c["offsetM"]) if c.get("mode") == "offset" and c.get("offsetM") is not None else 0.0
            shared_pairs[ra] = (rb, off)
            shared_pairs[rb] = (ra, off)

    edge_by_ref = {(e["zoneId"], e["edgeIndex"]): e for e in edges}
    walls: list[dict[str, Any]] = []
    max_wall_gap_src = 0.42 / scale

    for e in edges:
        if e["used"]:
            continue
        ref = (e["zoneId"], e["edgeIndex"])
        partner = None
        measured_t: float | None = None
        source_t = "default"

        # 1. Check explicit shared_edge constraint
        if ref in shared_pairs:
            p_ref, off_m = shared_pairs[ref]
            cand = edge_by_ref.get(p_ref)
            if cand and not cand["used"]:
                partner = cand
                if off_m and 0.05 <= off_m <= 0.45:
                    measured_t = off_m
                    source_t = "measured"

        # 2. Geometric parallel/coincident shared-wall search across different zones
        if partner is None:
            best_gap = float("inf")
            for cand in edges:
                if cand is e or cand["used"] or cand["zoneId"] == e["zoneId"]:
                    continue
                cross = abs(e["ux"] * cand["uy"] - e["uy"] * cand["ux"])
                if cross > 0.025:  # ~1.4 deg tolerance
                    continue
                overlap = min(e["u1"], cand["u1"]) - max(e["u0"], cand["u0"])
                min_overlap_src = min(0.25 / scale, 0.35 * min(e["length"], cand["length"]))
                if overlap <= max(0.05 / scale, 1e-6) or overlap < min_overlap_src:
                    continue
                gap_src = abs(e["v"] - cand["v"])
                if gap_src <= max_wall_gap_src and gap_src < best_gap:
                    best_gap = gap_src
                    partner = cand
            if partner is not None:
                gap_m = best_gap * scale
                if 0.05 <= gap_m <= 0.42:
                    measured_t = gap_m
                    source_t = "measured"

        e["used"] = True
        participating = [e]
        wa, wb = e["a"], e["b"]
        if partner is not None:
            partner["used"] = True
            participating.append(partner)
            # Center wall centerline between the two room faces across their combined span
            mid_v = (e["v"] + partner["v"]) * 0.5
            min_u = min(e["u0"], partner["u0"])
            max_u = max(e["u1"], partner["u1"])
            ux, uy = e["ux"], e["uy"]
            wa = (round(min_u * ux - mid_v * uy, 4), round(min_u * uy + mid_v * ux, 4))
            wb = (round(max_u * ux - mid_v * uy, 4), round(max_u * uy + mid_v * ux, 4))
            wa, wb = _order_pts(wa, wb)

        wdx = wb[0] - wa[0]
        wdy = wb[1] - wa[1]
        wlen_src = math.hypot(wdx, wdy)
        faces = []
        for item in participating:
            if wlen_src > 1e-6:
                ta = ((item["a"][0] - wa[0]) * wdx + (item["a"][1] - wa[1]) * wdy) / (wlen_src * wlen_src)
                tb = ((item["b"][0] - wa[0]) * wdx + (item["b"][1] - wa[1]) * wdy) / (wlen_src * wlen_src)
                s_t = max(0.0, min(1.0, min(ta, tb)))
                e_t = max(s_t, min(1.0, max(ta, tb)))
            else:
                s_t, e_t = 0.0, 1.0
            faces.append({
                "zoneId": item["zoneId"],
                "edgeIndex": item["edgeIndex"],
                "startT": _fmt_t(s_t),
                "endT": _fmt_t(e_t),
            })

        thickness_str = _fmt_dec(Decimal(str(measured_t))) if measured_t is not None else "0.1524"
        walls.append({
            "id": _canonical_wall_id(wa, wb, faces),
            "a": [wa[0], wa[1]],
            "b": [wb[0], wb[1]],
            "faces": faces,
            "thicknessM": thickness_str,
            "thicknessSource": source_t,
            "boundaryMode": "clear",
        })

    # Map walls by face ref for opening retention
    wall_by_id = {w["id"]: w for w in walls}
    wall_by_face: dict[tuple[str, int], dict[str, Any]] = {}
    for w in walls:
        for f in w["faces"]:
            wall_by_face[(f["zoneId"], f["edgeIndex"])] = w

    # Preserve existing rooms config and valid/clamped openings
    prev_rooms = (prev_spatial3d or {}).get("rooms") or {}
    rooms: dict[str, dict[str, Any]] = {}
    for z in zones:
        zid = z["id"]
        old = prev_rooms.get(zid)
        if old:
            rooms[zid] = {
                "zoneId": zid,
                "openingMode": old.get("openingMode", "legacy"),
                "fallbackHeightM": str(old.get("fallbackHeightM", "2.8")),
                "heightSource": old.get("heightSource", "default"),
                "flooringRotationDeg": float(old.get("flooringRotationDeg", 0.0)),
                "flooringOrigin": old.get("flooringOrigin"),
                "groutMm": str(old.get("groutMm", "2")),
            }
        else:
            rooms[zid] = {
                "zoneId": zid,
                "openingMode": "legacy",
                "fallbackHeightM": "2.8",
                "heightSource": "default",
                "flooringRotationDeg": 0.0,
                "flooringOrigin": None,
                "groutMm": "2",
            }

    openings: list[dict[str, Any]] = []
    seen_op_ids: set[str] = set()
    prev_walls = {w["id"]: w for w in (prev_spatial3d or {}).get("walls") or []}
    old_scale_dec = (
        Decimal(str(prev_scale_factor))
        if prev_scale_factor is not None and Decimal(str(prev_scale_factor)) > 0
        else scale_dec
    )
    old_scale = float(old_scale_dec)
    unit_changed = abs(old_scale - scale) / max(scale, 1e-12) > 1e-6

    for old_op in (prev_spatial3d or {}).get("openings") or []:
        old_w = prev_walls.get(old_op["wallId"])
        off = float(old_op["offsetM"])
        wid = float(old_op["widthM"])
        if wid <= 0:
            continue
        is_cad = old_op.get("source") in ("cad_arc", "cad_block")
        status = "proposed" if (unit_changed and is_cad) else old_op.get("status", "confirmed")

        same_w = wall_by_id.get(old_op["wallId"])
        if (
            same_w is not None
            and old_w is not None
            and not unit_changed
            and old_w["a"] == same_w["a"]
            and old_w["b"] == same_w["b"]
        ):
            wlen_m = math.hypot(float(same_w["b"][0]) - float(same_w["a"][0]), float(same_w["b"][1]) - float(same_w["a"][1])) * scale
            if off >= 0 and off + wid <= wlen_m + 1e-4:
                oid = old_op["id"]
                if oid not in seen_op_ids:
                    seen_op_ids.add(oid)
                    openings.append({**old_op, "wallId": same_w["id"], "status": status})
            elif off < wlen_m - 1e-4:
                zero = Decimal(0)
                with localcontext(prec=60):
                    wdx_d = Decimal(str(same_w["b"][0])) - Decimal(str(same_w["a"][0]))
                    wdy_d = Decimal(str(same_w["b"][1])) - Decimal(str(same_w["a"][1]))
                    if wdy_d == zero:
                        wlen_src_d = abs(wdx_d)
                    elif wdx_d == zero:
                        wlen_src_d = abs(wdy_d)
                    else:
                        wlen_src_d = (wdx_d * wdx_d + wdy_d * wdy_d).sqrt()
                    wlen_m_d = wlen_src_d * scale_dec
                    off_d = Decimal(str(old_op["offsetM"]))
                    wid_d = Decimal(str(old_op["widthM"]))
                    clip_s_d = max(zero, off_d)
                    clip_e_d = min(wlen_m_d, off_d + wid_d)
                    clip_w_d = clip_e_d - clip_s_d
                if clip_w_d > Decimal("0.0001"):
                    oid = old_op["id"]
                    if oid not in seen_op_ids:
                        seen_op_ids.add(oid)
                        openings.append({
                            **old_op,
                            "wallId": same_w["id"],
                            "offsetM": _fmt_exact_dec(clip_s_d),
                            "widthM": _fmt_exact_dec(clip_w_d),
                            "status": status,
                        })
            continue

        candidates: list[dict[str, Any]] = []
        cand_seen: set[str] = set()
        if same_w is not None:
            candidates.append(same_w)
            cand_seen.add(same_w["id"])
        if old_w is not None:
            for f in old_w.get("faces", []):
                cw = wall_by_face.get((f["zoneId"], int(f["edgeIndex"])))
                if cw is not None and cw["id"] not in cand_seen:
                    candidates.append(cw)
                    cand_seen.add(cw["id"])
        if not candidates or old_w is None:
            continue

        oax, oay = float(old_w["a"][0]), float(old_w["a"][1])
        obx, oby = float(old_w["b"][0]), float(old_w["b"][1])
        odx, ody = obx - oax, oby - oay
        olen_src = math.hypot(odx, ody)
        olen_old_m = olen_src * old_scale
        if olen_src <= 1e-6 or olen_old_m <= 1e-6:
            continue
        t0_old = off / olen_old_m
        t1_old = (off + wid) / olen_old_m
        p0x, p0y = oax + t0_old * odx, oay + t0_old * ody
        p1x, p1y = oax + t1_old * odx, oay + t1_old * ody
        perp_tol_src = 0.25 / scale

        matched_idx = 0
        for target_wall in candidates:
            ax, ay = float(target_wall["a"][0]), float(target_wall["a"][1])
            bx, by = float(target_wall["b"][0]), float(target_wall["b"][1])
            wdx, wdy = bx - ax, by - ay
            wlen_src = math.hypot(wdx, wdy)
            if wlen_src <= 1e-6:
                continue
            cross_dir = abs((odx * wdy - ody * wdx) / (olen_src * wlen_src))
            if cross_dir > 0.088:
                continue
            perp0 = abs((p0x - ax) * wdy - (p0y - ay) * wdx) / wlen_src
            perp1 = abs((p1x - ax) * wdy - (p1y - ay) * wdx) / wlen_src
            if max(perp0, perp1) > perp_tol_src:
                continue

            zero = Decimal(0)
            with localcontext(prec=60):
                off_dec = Decimal(str(old_op["offsetM"]))
                wid_dec = Decimal(str(old_op["widthM"]))
                oax_d, oay_d = Decimal(str(old_w["a"][0])), Decimal(str(old_w["a"][1]))
                obx_d, oby_d = Decimal(str(old_w["b"][0])), Decimal(str(old_w["b"][1]))
                ax_d, ay_d = Decimal(str(target_wall["a"][0])), Decimal(str(target_wall["a"][1]))
                bx_d, by_d = Decimal(str(target_wall["b"][0])), Decimal(str(target_wall["b"][1]))
                odx_d, ody_d = obx_d - oax_d, oby_d - oay_d
                wdx_d, wdy_d = bx_d - ax_d, by_d - ay_d
                same_scale = scale_dec == old_scale_dec

                if ody_d == zero and wdy_d == zero and odx_d != zero and wdx_d != zero:
                    sign_old = Decimal(1) if odx_d > zero else Decimal(-1)
                    sign_tgt = Decimal(1) if wdx_d > zero else Decimal(-1)
                    wlen_m_d = abs(wdx_d) * scale_dec
                    scale_ratio = Decimal(1) if same_scale else (scale_dec / old_scale_dec)
                    d0 = (oax_d - ax_d) * sign_tgt * scale_dec + (sign_old * sign_tgt) * off_dec * scale_ratio
                    d1 = (oax_d - ax_d) * sign_tgt * scale_dec + (sign_old * sign_tgt) * (off_dec + wid_dec) * scale_ratio
                elif odx_d == zero and wdx_d == zero and ody_d != zero and wdy_d != zero:
                    sign_old = Decimal(1) if ody_d > zero else Decimal(-1)
                    sign_tgt = Decimal(1) if wdy_d > zero else Decimal(-1)
                    wlen_m_d = abs(wdy_d) * scale_dec
                    scale_ratio = Decimal(1) if same_scale else (scale_dec / old_scale_dec)
                    d0 = (oay_d - ay_d) * sign_tgt * scale_dec + (sign_old * sign_tgt) * off_dec * scale_ratio
                    d1 = (oay_d - ay_d) * sign_tgt * scale_dec + (sign_old * sign_tgt) * (off_dec + wid_dec) * scale_ratio
                else:
                    olen_src_d = (odx_d * odx_d + ody_d * ody_d).sqrt()
                    wlen_src_d = (wdx_d * wdx_d + wdy_d * wdy_d).sqrt()
                    if olen_src_d <= zero or wlen_src_d <= zero:
                        continue
                    olen_old_m_d = olen_src_d * old_scale_dec
                    wlen_m_d = wlen_src_d * scale_dec
                    p0x_d = oax_d + (off_dec / olen_old_m_d) * odx_d
                    p0y_d = oay_d + (off_dec / olen_old_m_d) * ody_d
                    p1x_d = oax_d + ((off_dec + wid_dec) / olen_old_m_d) * odx_d
                    p1y_d = oay_d + ((off_dec + wid_dec) / olen_old_m_d) * ody_d
                    d0 = (((p0x_d - ax_d) * wdx_d + (p0y_d - ay_d) * wdy_d) / wlen_src_d) * scale_dec
                    d1 = (((p1x_d - ax_d) * wdx_d + (p1y_d - ay_d) * wdy_d) / wlen_src_d) * scale_dec

                ns_m_d = min(d0, d1)
                ne_m_d = max(d0, d1)
                clip_s_d = max(zero, ns_m_d)
                clip_e_d = min(wlen_m_d, ne_m_d)
                clip_w_d = clip_e_d - clip_s_d
                if clip_w_d <= Decimal("0.0001"):
                    continue
                off_str = _fmt_exact_dec(clip_s_d)
                wid_str = _fmt_exact_dec(clip_w_d)
            oid = old_op["id"] if matched_idx == 0 else f"{old_op['id']}-s{matched_idx}"
            if oid in seen_op_ids:
                continue
            seen_op_ids.add(oid)
            matched_idx += 1
            openings.append({
                **old_op,
                "id": oid,
                "wallId": target_wall["id"],
                "offsetM": off_str,
                "widthM": wid_str,
                "status": status,
            })

    if raw_openings and scale_factor and float(scale_factor) > 0:
        projected = cad_openings.project_openings_to_walls(
            raw_openings, walls, float(scale_factor), default_status=default_opening_status
        )
        for op in projected:
            if op["id"] not in seen_op_ids:
                seen_op_ids.add(op["id"])
                openings.append(op)

    openings = _demote_overlapping_confirmed_openings(openings)

    topo_sig = hashlib.sha256(
        "|".join(sorted(w["id"] for w in walls)).encode()
    ).hexdigest()[:16]

    return {
        "version": 1,
        "drawingId": drawing_id or (zones[0].get("drawing_id", "") if zones else ""),
        "drawingRevision": drawing_revision,
        "pageIndex": page_index,
        "topologyHash": topo_sig,
        "walls": walls,
        "rooms": rooms,
        "openings": openings,
    }


def _demote_overlapping_confirmed_openings(openings: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Ensure merged or clipped walls never carry two overlapping confirmed openings."""
    confirmed_by_wall: dict[str, list[tuple[Decimal, Decimal]]] = {}
    out: list[dict[str, Any]] = []
    for op in openings:
        if op.get("status") != "confirmed":
            out.append(op)
            continue
        s = Decimal(str(op["offsetM"]))
        e = s + Decimal(str(op["widthM"]))
        intervals = confirmed_by_wall.setdefault(op["wallId"], [])
        if any(not (e <= a + Decimal("0.01") or s >= b - Decimal("0.01")) for a, b in intervals):
            out.append({**op, "status": "proposed"})
        else:
            intervals.append((s, e))
            out.append(op)
    return out


def validate_spatial3d(
    spatial3d: dict[str, Any] | None,
    zones: dict[str, dict[str, Any]],
    zone_scales: dict[str, float],
) -> dict[str, Any] | None:
    """Validate Spatial3D payload references, bounds, and opening intervals."""
    if spatial3d is None:
        return None
    wall_map: dict[str, dict[str, Any]] = {}
    for w in spatial3d.get("walls", []):
        wid = w["id"]
        if wid in wall_map:
            raise ValueError("空间墙体编号重复。")
        for face in w.get("faces", []):
            z = zones.get(face["zoneId"])
            if not z or not z.get("points") or face["edgeIndex"] >= len(z["points"]) - 1:
                raise ValueError("空间墙体引用了不存在的分区或边。")
            st_raw, et_raw = face.get("startT"), face.get("endT")
            if (st_raw is None) != (et_raw is None):
                raise ValueError("墙面归一化区间不完整。")
            if st_raw is not None and et_raw is not None:
                st, et = Decimal(str(st_raw)), Decimal(str(et_raw))
                if st < 0 or et > 1 or et <= st:
                    raise ValueError("墙面归一化区间必须满足 0 <= startT < endT <= 1。")
            sm_raw, em_raw = face.get("startM"), face.get("endM")
            if (sm_raw is None) != (em_raw is None):
                raise ValueError("墙面物理区间不完整。")
            if sm_raw is not None and em_raw is not None:
                sm, em = Decimal(str(sm_raw)), Decimal(str(em_raw))
                if sm < 0 or em <= sm:
                    raise ValueError("墙面物理区间必须满足 0 <= startM < endM。")
        if Decimal(str(w["thicknessM"])) <= 0:
            raise ValueError("墙厚必须大于 0。")
        wall_map[wid] = w

    for zid, cfg in (spatial3d.get("rooms") or {}).items():
        if zid not in zones:
            raise ValueError("空间房间配置引用了不存在的分区。")
        if Decimal(str(cfg["fallbackHeightM"])) <= 0:
            raise ValueError("房间默认层高必须大于 0。")

    seen_ops: set[str] = set()
    by_wall: dict[str, list[tuple[Decimal, Decimal]]] = {}
    for op in spatial3d.get("openings", []):
        oid = op["id"]
        if oid in seen_ops:
            raise ValueError("洞口编号重复。")
        seen_ops.add(oid)
        w = wall_map.get(op["wallId"])
        if w is None:
            raise ValueError("洞口引用了不存在的墙体。")
        width_m = Decimal(str(op["widthM"]))
        offset_m = Decimal(str(op["offsetM"]))
        sill_m = Decimal(str(op["sillM"]))
        head_m = Decimal(str(op["headM"]))
        if width_m <= 0:
            raise ValueError("门窗洞口宽度必须大于 0。")
        if sill_m < 0 or head_m <= sill_m:
            raise ValueError("门窗洞口下沿与上沿高度关系无效。")
        # Verify physical fit when wall zone has a confirmed scale
        first_zid = w["faces"][0]["zoneId"]
        sc = zone_scales.get(first_zid, 0.0)
        if sc > 0:
            wlen_m = Decimal(str(math.hypot(w["b"][0] - w["a"][0], w["b"][1] - w["a"][1]) * sc))
            if offset_m + width_m > wlen_m + Decimal("0.02"):
                raise ValueError("门窗洞口超出所在墙体长度范围。")
        if op.get("status") == "confirmed":
            intervals = by_wall.setdefault(op["wallId"], [])
            end_m = offset_m + width_m
            for a, b in intervals:
                if not (end_m <= a + Decimal("0.01") or offset_m >= b - Decimal("0.01")):
                    raise ValueError("同一墙体上存在相互重叠的已确认洞口。")
            intervals.append((offset_m, end_m))
    return spatial3d


def sanitize_spatial3d_for_zones(
    spatial3d: dict[str, Any] | None,
    zones: dict[str, dict[str, Any]] | list[dict[str, Any]],
    zone_scales: dict[str, Any],
    constraints: list[dict[str, Any]] = (),
) -> dict[str, Any] | None:
    """Prune stale zone/edge references, sync edited polygon geometry, and clip scale-shrunk openings."""
    if not spatial3d or not isinstance(spatial3d, dict):
        return spatial3d
    zone_list = list(zones.values()) if isinstance(zones, dict) else list(zones)
    zone_ids = {z["id"] for z in zone_list if isinstance(z, dict) and z.get("id")}
    if not zone_ids:
        return None
    rooms_raw = spatial3d.get("rooms") or {}
    walls_raw = spatial3d.get("walls") or []
    has_stale_room = any(zid not in zone_ids for zid in rooms_raw)
    has_stale_wall = any(
        any(f.get("zoneId") not in zone_ids for f in (w.get("faces") or []))
        for w in walls_raw
    )
    scale_val = next((s for s in zone_scales.values() if s is not None and Decimal(str(s)) > 0), None)

    geometry_stale = False
    if not has_stale_room and not has_stale_wall and walls_raw:
        expected_edges: dict[tuple[str, int], tuple[tuple[float, float], tuple[float, float]]] = {}
        for z in zone_list:
            zid = z.get("id")
            pts = z.get("points") or []
            if not zid or len(pts) < 4:
                continue
            for idx in range(len(pts) - 1):
                p0 = (float(pts[idx][0]), float(pts[idx][1]))
                p1 = (float(pts[idx + 1][0]), float(pts[idx + 1][1]))
                if math.hypot(p1[0] - p0[0], p1[1] - p0[1]) > 1e-6:
                    expected_edges[(zid, idx)] = (p0, p1)

        face_refs: set[tuple[str, int]] = set()
        for w in walls_raw:
            faces = w.get("faces") or []
            if not faces:
                geometry_stale = True
                break
            wa = (float(w["a"][0]), float(w["a"][1]))
            wb = (float(w["b"][0]), float(w["b"][1]))
            wdx, wdy = wb[0] - wa[0], wb[1] - wa[1]
            wlen = math.hypot(wdx, wdy)
            if wlen <= 1e-6:
                geometry_stale = True
                break
            if len(faces) == 1:
                f = faces[0]
                ref = (f.get("zoneId"), f.get("edgeIndex"))
                if ref not in expected_edges:
                    geometry_stale = True
                    break
                face_refs.add(ref)
                p0, p1 = expected_edges[ref]
                oa, ob = _order_pts(p0, p1)
                wa_o, wb_o = _order_pts(wa, wb)
                if math.hypot(wa_o[0] - oa[0], wa_o[1] - oa[1]) > 1e-2 or math.hypot(wb_o[0] - ob[0], wb_o[1] - ob[1]) > 1e-2:
                    geometry_stale = True
                    break
            else:
                min_st = 1.0
                max_et = 0.0
                max_perp = (0.25 / float(scale_val)) if (scale_val is not None and float(scale_val) > 0) else None
                for f in faces:
                    ref = (f.get("zoneId"), f.get("edgeIndex"))
                    if ref not in expected_edges:
                        geometry_stale = True
                        break
                    face_refs.add(ref)
                    p0, p1 = expected_edges[ref]
                    ta = ((p0[0] - wa[0]) * wdx + (p0[1] - wa[1]) * wdy) / (wlen * wlen)
                    tb = ((p1[0] - wa[0]) * wdx + (p1[1] - wa[1]) * wdy) / (wlen * wlen)
                    s_t, e_t = min(ta, tb), max(ta, tb)
                    min_st = min(min_st, s_t)
                    max_et = max(max_et, e_t)
                    st_stored = float(f["startT"]) if f.get("startT") is not None else 0.0
                    et_stored = float(f["endT"]) if f.get("endT") is not None else 1.0
                    if 0.0 <= st_stored < et_stored <= 1.0:
                        if abs(s_t - st_stored) > 2e-3 or abs(e_t - et_stored) > 2e-3:
                            geometry_stale = True
                            break
                    if max_perp is not None:
                        perp0 = abs((p0[0] - wa[0]) * wdy - (p0[1] - wa[1]) * wdx) / wlen
                        perp1 = abs((p1[0] - wa[0]) * wdy - (p1[1] - wa[1]) * wdx) / wlen
                        if max(perp0, perp1) > max_perp:
                            geometry_stale = True
                            break
                if geometry_stale or min_st > 2e-3 or max_et < 1.0 - 2e-3:
                    geometry_stale = True
                    break
        if not geometry_stale and face_refs != set(expected_edges.keys()):
            geometry_stale = True

    if has_stale_room or has_stale_wall or geometry_stale:
        return build_spatial_topology(
            zone_list,
            scale_val,
            constraints=constraints,
            prev_spatial3d=spatial3d,
            drawing_id=str(spatial3d.get("drawingId") or ""),
            drawing_revision=int(spatial3d.get("drawingRevision") or 1),
            page_index=int(spatial3d.get("pageIndex") or 0),
        )

    # Geometry unchanged: only clip/drop openings that overflow due to downward scale re-calibration
    openings_raw = spatial3d.get("openings") or []
    if not openings_raw:
        return spatial3d
    wall_by_id = {w["id"]: w for w in walls_raw if isinstance(w, dict) and w.get("id")}
    needs_opening_clean = False
    confirmed_intervals_by_wall: dict[str, list[tuple[Decimal, Decimal]]] = {}
    wall_len_m_cache: dict[str, Decimal | None] = {}

    def _wall_len_m_dec(wall: dict[str, Any]) -> Decimal | None:
        wid = wall["id"]
        if wid in wall_len_m_cache:
            return wall_len_m_cache[wid]
        faces = wall.get("faces") or []
        raw_sc = zone_scales.get(faces[0]["zoneId"]) if faces else None
        if raw_sc is None or Decimal(str(raw_sc)) <= 0:
            wall_len_m_cache[wid] = None
            return None
        sc_d = Decimal(str(raw_sc))
        zero = Decimal(0)
        with localcontext(prec=60):
            wdx_d = Decimal(str(wall["b"][0])) - Decimal(str(wall["a"][0]))
            wdy_d = Decimal(str(wall["b"][1])) - Decimal(str(wall["a"][1]))
            if wdy_d == zero:
                wlen_src_d = abs(wdx_d)
            elif wdx_d == zero:
                wlen_src_d = abs(wdy_d)
            else:
                wlen_src_d = (wdx_d * wdx_d + wdy_d * wdy_d).sqrt()
            wlen_m_d = wlen_src_d * sc_d
        wall_len_m_cache[wid] = wlen_m_d
        return wlen_m_d

    for op in openings_raw:
        w = wall_by_id.get(op.get("wallId"))
        if w is None:
            needs_opening_clean = True
            break
        off_d = Decimal(str(op["offsetM"]))
        wid_d = Decimal(str(op["widthM"]))
        wlen_m_d = _wall_len_m_dec(w)
        if wlen_m_d is not None and (off_d < 0 or off_d + wid_d > wlen_m_d + Decimal("0.001")):
            needs_opening_clean = True
            break
        if op.get("status") == "confirmed":
            intervals = confirmed_intervals_by_wall.setdefault(w["id"], [])
            end_d = off_d + wid_d
            if any(not (end_d <= a + Decimal("0.01") or off_d >= b - Decimal("0.01")) for a, b in intervals):
                needs_opening_clean = True
                break
            intervals.append((off_d, end_d))

    if not needs_opening_clean:
        return spatial3d

    zero = Decimal(0)
    cleaned_openings: list[dict[str, Any]] = []
    for op in openings_raw:
        w = wall_by_id.get(op.get("wallId"))
        if w is None:
            continue
        wlen_m_d = _wall_len_m_dec(w)
        if wlen_m_d is None:
            cleaned_openings.append(op)
            continue
        off_d = Decimal(str(op["offsetM"]))
        wid_d = Decimal(str(op["widthM"]))
        if off_d >= zero and off_d + wid_d <= wlen_m_d + Decimal("0.001"):
            cleaned_openings.append(op)
            continue
        with localcontext(prec=60):
            clip_s_d = max(zero, off_d)
            clip_e_d = min(wlen_m_d, off_d + wid_d)
            clip_w_d = clip_e_d - clip_s_d
        if clip_w_d > Decimal("0.0001"):
            cleaned_openings.append({
                **op,
                "offsetM": _fmt_exact_dec(clip_s_d),
                "widthM": _fmt_exact_dec(clip_w_d),
            })

    cleaned_openings = _demote_overlapping_confirmed_openings(cleaned_openings)
    return {**spatial3d, "openings": cleaned_openings}


def structured_opening_deductions(
    spatial3d: dict[str, Any] | None,
    zone_id: str,
    wall_height_m: Decimal,
    scale_m: Decimal | None = None,
    canvas_zones: list[dict[str, Any]] | None = None,
) -> tuple[Decimal, Decimal] | None:
    """Return (opening_area_m2, skirting_cut_m) for structured opening mode, or None for legacy mode."""
    if not spatial3d:
        return None
    room_cfg = (spatial3d.get("rooms") or {}).get(zone_id)
    if not room_cfg or room_cfg.get("openingMode") != "structured":
        return None
    wall_meta: dict[str, tuple[dict[str, Any], list[dict[str, Any]]]] = {}
    for w in spatial3d.get("walls", []):
        matching = [f for f in w.get("faces", []) if f.get("zoneId") == zone_id]
        if matching:
            wall_meta[w["id"]] = (w, matching)
    zone_points_by_id: dict[str, list[Any]] | None = None
    if canvas_zones:
        zone_points_by_id = {
            str(z["id"]): z["points"]
            for z in canvas_zones
            if isinstance(z, dict) and z.get("id") and z.get("points")
        }
    zero = Decimal(0)
    area_deduct = zero
    skirting_cut = zero
    for op in spatial3d.get("openings", []):
        if op.get("status") != "confirmed":
            continue
        entry = wall_meta.get(op.get("wallId"))
        if not entry:
            continue
        w, faces = entry
        op_start = Decimal(str(op["offsetM"]))
        op_width = Decimal(str(op["widthM"]))
        op_end = op_start + op_width
        sill_m = Decimal(str(op["sillM"]))
        head_m = min(wall_height_m, Decimal(str(op["headM"])))
        eff_h = max(zero, head_m - sill_m)
        wlen_m: Decimal | None = None
        if scale_m is not None and scale_m > zero:
            with localcontext(prec=60):
                wdx = Decimal(str(w["b"][0])) - Decimal(str(w["a"][0]))
                wdy = Decimal(str(w["b"][1])) - Decimal(str(w["a"][1]))
                if wdy == zero:
                    wlen_m = abs(wdx) * scale_m
                elif wdx == zero:
                    wlen_m = abs(wdy) * scale_m
                else:
                    wlen_m = (wdx * wdx + wdy * wdy).sqrt() * scale_m
        eff_w = zero
        for f in faces:
            exact_span = (
                _exact_face_interval_m(w, f, scale_m, zone_points_by_id)
                if (scale_m is not None and scale_m > zero)
                else None
            )
            if exact_span is not None:
                f_start, f_end = exact_span
                eff_w += max(zero, min(op_end, f_end) - max(op_start, f_start))
            elif f.get("startM") is not None and f.get("endM") is not None:
                f_start = Decimal(str(f["startM"]))
                f_end = Decimal(str(f["endM"]))
                eff_w += max(zero, min(op_end, f_end) - max(op_start, f_start))
            elif f.get("startT") is not None and f.get("endT") is not None and wlen_m is not None:
                f_start = Decimal(str(f["startT"])) * wlen_m
                f_end = Decimal(str(f["endT"])) * wlen_m
                eff_w += max(zero, min(op_end, f_end) - max(op_start, f_start))
            else:
                eff_w += op_width
        eff_w = min(op_width, eff_w)
        if eff_w <= zero:
            continue
        area_deduct += eff_w * eff_h
        if op.get("interruptsSkirting") and sill_m <= Decimal("0.05"):
            skirting_cut += eff_w
    return area_deduct, skirting_cut
