"""Semantic door and window extraction from DXF entities and projection onto wall runs."""
from __future__ import annotations

import hashlib
import math
import re
from typing import Any

DOOR_RE = re.compile(r"(?:^|[\s_\-])(?:door|dr|swing)(?:$|[\s_\-\d])|a-door|门", re.I)
WINDOW_RE = re.compile(r"(?:^|[\s_\-])(?:window|win|glaz)(?:$|[\s_\-\d])|a-wind|窗", re.I)


class OpeningCollector:
    """Collects door arcs and window symbols before noise-layer filtering skips them."""

    def __init__(self, max_items: int = 1200):
        self.max_items = max_items
        self.arcs: list[dict[str, Any]] = []
        self.window_boxes: list[dict[str, Any]] = []
        self.door_boxes: list[dict[str, Any]] = []

    def record_arc(self, entity: Any, matrix: Any, layer: str, block_name: str = "") -> None:
        if len(self.arcs) >= self.max_items:
            return
        try:
            radius = abs(float(entity.dxf.radius))
            if radius <= 1e-6:
                return
            start_deg = float(entity.dxf.start_angle)
            end_deg = float(entity.dxf.end_angle)
            sweep = (end_deg - start_deg) % 360.0
            if sweep <= 0:
                sweep = 360.0
            # Transform center and two endpoints to account for block scale/mirror/rotation
            center_local = entity.dxf.center
            ocs = entity.ocs()
            c_wcs = matrix.transform(ocs.to_wcs(center_local))
            a0 = math.radians(start_deg)
            a1 = math.radians(end_deg)
            p0_local = (center_local.x + radius * math.cos(a0), center_local.y + radius * math.sin(a0), center_local.z)
            p1_local = (center_local.x + radius * math.cos(a1), center_local.y + radius * math.sin(a1), center_local.z)
            p0 = matrix.transform(ocs.to_wcs(p0_local))
            p1 = matrix.transform(ocs.to_wcs(p1_local))
            world_r = (math.hypot(p0.x - c_wcs.x, p0.y - c_wcs.y) + math.hypot(p1.x - c_wcs.x, p1.y - c_wcs.y)) * 0.5
            if not math.isfinite(world_r) or world_r <= 1e-6:
                return
            is_door_hint = bool(DOOR_RE.search(layer) or DOOR_RE.search(block_name))
            # Door swing center sits at hinge; doorway opening runs from hinge to closed leaf tip (p0 or p1).
            mid_x = (p0.x + p1.x) * 0.5
            mid_y = (p0.y + p1.y) * 0.5
            self.arcs.append({
                "center": (float(c_wcs.x), float(c_wcs.y)),
                "p0": (float(p0.x), float(p0.y)),
                "p1": (float(p1.x), float(p1.y)),
                "chordMid": (float(mid_x), float(mid_y)),
                "radius": float(world_r),
                "sweepDeg": float(sweep),
                "layer": layer,
                "blockName": block_name,
                "isDoorHint": is_door_hint,
            })
        except Exception:
            return

    def record_symbol_box(
        self,
        kind: str,
        pts: list[tuple[float, float]],
        layer: str,
        block_name: str = "",
    ) -> None:
        if len(pts) < 2:
            return
        xs = [p[0] for p in pts]
        ys = [p[1] for p in pts]
        min_x, max_x = min(xs), max(xs)
        min_y, max_y = min(ys), max(ys)
        w, h = max_x - min_x, max_y - min_y
        span = max(w, h)
        thick = min(w, h)
        if span <= 1e-6:
            return
        item = {
            "center": ((min_x + max_x) * 0.5, (min_y + max_y) * 0.5),
            "span": float(span),
            "thickness": float(thick),
            "horizontal": w >= h,
            "layer": layer,
            "blockName": block_name,
        }
        if kind == "window" and len(self.window_boxes) < self.max_items:
            self.window_boxes.append(item)
        elif kind == "door" and len(self.door_boxes) < self.max_items:
            self.door_boxes.append(item)

    def inspect_block_insert(self, ref: Any, block: Any, transform: Any, layer: str, block_name: str) -> None:
        """Inspect a skipped door/window block insert for semantic openings without polluting room lines."""
        is_door = bool(DOOR_RE.search(block_name) or DOOR_RE.search(layer))
        is_window = bool(WINDOW_RE.search(block_name) or WINDOW_RE.search(layer))
        if not (is_door or is_window):
            return
        pts: list[tuple[float, float]] = []
        found_arc = False
        for child in block:
            ctype = child.dxftype()
            clayer = child.dxf.get("layer", "0") or layer
            if clayer == "0":
                clayer = layer
            if ctype == "ARC":
                self.record_arc(child, transform, clayer, block_name)
                found_arc = True
            elif ctype == "LINE":
                try:
                    p0 = transform.transform(child.dxf.start)
                    p1 = transform.transform(child.dxf.end)
                    pts.append((float(p0.x), float(p0.y)))
                    pts.append((float(p1.x), float(p1.y)))
                except Exception:
                    pass
            elif ctype in ("LWPOLYLINE", "POLYLINE"):
                try:
                    verts = child.vertices_in_wcs() if ctype == "LWPOLYLINE" else child.points_in_wcs()
                    for v in verts:
                        tv = transform.transform(v)
                        pts.append((float(tv.x), float(tv.y)))
                except Exception:
                    pass
        if is_window and pts:
            self.record_symbol_box("window", pts, layer, block_name)
        elif is_door and not found_arc and pts:
            self.record_symbol_box("door", pts, layer, block_name)

    def finalize(self, scale_factor: float | None) -> list[dict[str, Any]]:
        """Filter collected candidates using physical architectural dimensions under scale_factor."""
        if not scale_factor or scale_factor <= 0:
            return []
        raw: list[dict[str, Any]] = []
        dedup_tol = 0.40 / scale_factor

        def _is_dup(kind: str, cx: float, cy: float) -> bool:
            for existing in raw:
                if existing["kind"] == kind and math.hypot(existing["center"][0] - cx, existing["center"][1] - cy) <= dedup_tol:
                    return True
            return False

        for arc in self.arcs:
            if not (55.0 <= arc["sweepDeg"] <= 115.0):
                continue
            width_m = arc["radius"] * scale_factor
            if not (0.55 <= width_m <= 1.25):
                continue
            # Anchor near midpoint between hinge and first arc endpoint (typical wall opening span)
            hx, hy = arc["center"]
            p0x, p0y = arc["p0"]
            p1x, p1y = arc["p1"]
            cx = (hx + (p0x + p1x) * 0.5) * 0.5
            cy = (hy + (p0y + p1y) * 0.5) * 0.5
            if _is_dup("door", cx, cy):
                continue
            sig = f"door:{round(cx, 2)}:{round(cy, 2)}:{round(width_m, 2)}".encode()
            raw.append({
                "id": "op-" + hashlib.sha256(sig).hexdigest()[:12],
                "kind": "door",
                "center": [round(cx, 4), round(cy, 4)],
                "hinge": [round(hx, 4), round(hy, 4)],
                "endpoints": [[round(p0x, 4), round(p0y, 4)], [round(p1x, 4), round(p1y, 4)]],
                "widthM": f"{round(width_m, 3):.3f}".rstrip("0").rstrip("."),
                "sillM": "0",
                "headM": "2.1",
                "interruptsSkirting": True,
                "source": "cad_arc",
                "confidence": 0.90 if arc["isDoorHint"] else 0.72,
                "layer": arc["layer"],
            })

        for box in self.door_boxes:
            width_m = box["span"] * scale_factor
            if not (0.60 <= width_m <= 2.40):
                continue
            cx, cy = box["center"]
            if _is_dup("door", cx, cy):
                continue
            sig = f"doorb:{round(cx, 2)}:{round(cy, 2)}:{round(width_m, 2)}".encode()
            raw.append({
                "id": "op-" + hashlib.sha256(sig).hexdigest()[:12],
                "kind": "door",
                "center": [round(cx, 4), round(cy, 4)],
                "widthM": f"{round(width_m, 3):.3f}".rstrip("0").rstrip("."),
                "sillM": "0",
                "headM": "2.1",
                "interruptsSkirting": True,
                "source": "cad_block",
                "confidence": 0.78,
                "layer": box["layer"],
            })

        for box in self.window_boxes:
            width_m = box["span"] * scale_factor
            thick_m = box["thickness"] * scale_factor
            if not (0.45 <= width_m <= 4.80) or thick_m > 0.50:
                continue
            cx, cy = box["center"]
            if _is_dup("window", cx, cy):
                continue
            sig = f"win:{round(cx, 2)}:{round(cy, 2)}:{round(width_m, 2)}".encode()
            raw.append({
                "id": "op-" + hashlib.sha256(sig).hexdigest()[:12],
                "kind": "window",
                "center": [round(cx, 4), round(cy, 4)],
                "widthM": f"{round(width_m, 3):.3f}".rstrip("0").rstrip("."),
                "sillM": "0.9",
                "headM": "2.4",
                "interruptsSkirting": False,
                "source": "cad_block",
                "confidence": 0.80,
                "layer": box["layer"],
            })

        return raw


def project_openings_to_walls(
    raw_openings: list[dict[str, Any]],
    walls: list[dict[str, Any]],
    scale_factor: float,
    default_status: str = "proposed",
) -> list[dict[str, Any]]:
    """Project raw CAD opening detections onto the nearest physical WallRun segments."""
    if not raw_openings or not walls or scale_factor <= 0:
        return []

    projected: list[dict[str, Any]] = []
    occupied: dict[str, list[tuple[float, float]]] = {}

    for item in raw_openings:
        cx, cy = float(item["center"][0]), float(item["center"][1])
        width_m = float(item["widthM"])
        hinge = item.get("hinge")
        endpoints = item.get("endpoints")
        best_wall = None
        best_dist_m = float("inf")
        best_offset_m = 0.0
        best_wall_len_m = 0.0

        for wall in walls:
            ax, ay = float(wall["a"][0]), float(wall["a"][1])
            bx, by = float(wall["b"][0]), float(wall["b"][1])
            dx, dy = bx - ax, by - ay
            len_src = math.hypot(dx, dy)
            if len_src <= 1e-6:
                continue
            len_m = len_src * scale_factor
            if len_m < width_m + 0.05:
                continue
            ux, uy = dx / len_src, dy / len_src
            max_tol_m = max(0.45, float(wall.get("thicknessM", "0.1524")) * 2.5, width_m * 0.65)

            # Exact door arc resolution: align hinge + closed-leaf endpoint directly along the wall
            matched_arc = False
            if item.get("kind") == "door" and hinge and endpoints and len(endpoints) == 2:
                hx, hy = float(hinge[0]), float(hinge[1])
                t_h = ((hx - ax) * dx + (hy - ay) * dy) / (len_src * len_src)
                if -0.08 <= t_h <= 1.08:
                    px_h = ax + t_h * dx
                    py_h = ay + t_h * dy
                    dist_h_m = math.hypot(hx - px_h, hy - py_h) * scale_factor
                    if dist_h_m <= max_tol_m:
                        best_ep = None
                        best_align = 0.0
                        for ex_raw, ey_raw in endpoints:
                            ex, ey = float(ex_raw), float(ey_raw)
                            vx, vy = ex - hx, ey - hy
                            vlen = math.hypot(vx, vy)
                            if vlen <= 1e-6:
                                continue
                            align = abs(vx * ux + vy * uy) / vlen
                            t_e = ((ex - ax) * dx + (ey - ay) * dy) / (len_src * len_src)
                            px_e = ax + t_e * dx
                            py_e = ay + t_e * dy
                            dist_e_m = math.hypot(ex - px_e, ey - py_e) * scale_factor
                            if align >= 0.85 and dist_e_m <= max_tol_m and align > best_align:
                                best_align = align
                                best_ep = (t_e, dist_e_m)
                        if best_ep is not None:
                            t_e, dist_e_m = best_ep
                            score_dist = max(dist_h_m, dist_e_m)
                            if score_dist < best_dist_m:
                                t_min = max(0.0, min(1.0, min(t_h, t_e)))
                                t_max = max(0.0, min(1.0, max(t_h, t_e)))
                                span_mid_m = ((t_min + t_max) * 0.5) * len_m
                                cand_off = max(0.02, min(len_m - width_m - 0.02, span_mid_m - width_m * 0.5))
                                best_dist_m = score_dist
                                best_wall = wall
                                best_offset_m = cand_off
                                best_wall_len_m = len_m
                                matched_arc = True
            if matched_arc:
                continue

            t = ((cx - ax) * dx + (cy - ay) * dy) / (len_src * len_src)
            if t < -0.08 or t > 1.08:
                continue
            t_clamped = max(0.0, min(1.0, t))
            px = ax + t_clamped * dx
            py = ay + t_clamped * dy
            dist_m = math.hypot(cx - px, cy - py) * scale_factor
            if dist_m <= max_tol_m and dist_m < best_dist_m:
                best_dist_m = dist_m
                best_wall = wall
                best_offset_m = max(0.02, min(len_m - width_m - 0.02, t_clamped * len_m - width_m * 0.5))
                best_wall_len_m = len_m

        if best_wall is None:
            continue

        wid = best_wall["id"]
        offset_m = best_offset_m
        if offset_m < 0 or offset_m + width_m > best_wall_len_m + 1e-6:
            continue
        intervals = occupied.setdefault(wid, [])
        if any(not (offset_m + width_m <= a + 0.05 or offset_m >= b - 0.05) for a, b in intervals):
            continue
        intervals.append((offset_m, offset_m + width_m))

        projected.append({
            "id": item["id"],
            "wallId": wid,
            "kind": item["kind"],
            "offsetM": f"{round(offset_m, 3):.3f}".rstrip("0").rstrip(".") or "0",
            "widthM": f"{round(width_m, 3):.3f}".rstrip("0").rstrip("."),
            "sillM": str(item.get("sillM", "0" if item["kind"] == "door" else "0.9")),
            "headM": str(item.get("headM", "2.1" if item["kind"] == "door" else "2.4")),
            "source": item.get("source", "cad_arc"),
            "confidence": round(float(item.get("confidence", 0.75)), 2),
            "status": default_status,
            "heightSource": "default",
            "interruptsSkirting": bool(item.get("interruptsSkirting", item["kind"] == "door")),
            "evidenceIds": [item["id"]],
        })

    return projected
