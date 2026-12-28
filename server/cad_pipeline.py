"""End-to-end CAD contour extraction, geometric cleanup, room-text labeling, and R2010 DXF export."""
from __future__ import annotations

from collections import defaultdict
import hashlib
import io
import math
from pathlib import Path
import re
from typing import Any

from . import drawings

PREFERRED_ROOM_LAYERS = ("room", "area", "floor", "zone", "space", "finish", "wall", "房间", "区域", "地面", "功能", "墙")
NOISE_LAYER_PATTERNS = re.compile(
    r"dim|标注|axis|轴|text|文字|furn|家具|door|门|window|窗|title|图框|border|frame|grid|网格|note|说明|sanit|洁具|卫浴|plant|绿植|equip|设备",
    re.I,
)
NOISE_BLOCK_PATTERNS = re.compile(
    r"(?:^|[\s_\-])(?:door|window|furn|bed|sofa|chair|table|desk|wc|toilet|sink|basin|bath|tree|plant|car|north|arrow|title|stamp|sym|axis|dim)(?:$|[\s_\-\d])|门|窗|家具|床|沙发|桌|椅|洁具|卫浴|树|车|指北|图框|图签|轴号|标高",
    re.I,
)
DIMENSION_TEXT_RE = re.compile(r"^[+\-±]?\d+(?:\.\d+)?(?:\s*(?:mm|cm|m|m²|㎡|%))?$", re.I)


def _dist(a: tuple[float, float], b: tuple[float, float]) -> float:
    return math.hypot(b[0] - a[0], b[1] - a[1])


def _signed_area(pts: list[tuple[float, float]]) -> float:
    if len(pts) < 3:
        return 0.0
    # Shift to local origin so survey-coordinate drawings at (1e9, 1e9) keep full float64 precision
    ox, oy = pts[0]
    area2 = 0.0
    n = len(pts)
    for i in range(n):
        x1, y1 = pts[i][0] - ox, pts[i][1] - oy
        x2, y2 = pts[(i + 1) % n][0] - ox, pts[(i + 1) % n][1] - oy
        area2 += x1 * y2 - x2 * y1
    return 0.5 * area2


def polygon_centroid(pts: list[list[float]] | list[tuple[float, float]]) -> tuple[float, float]:
    """Compute interior centroid (falls back to interior midpoint for concave L-shapes)."""
    ring = [(float(p[0]), float(p[1])) for p in pts[:-1]] if len(pts) >= 4 and pts[0] == pts[-1] else [(float(p[0]), float(p[1])) for p in pts]
    if not ring:
        return (0.0, 0.0)
    ox, oy = ring[0]
    a2 = 0.0
    cx = 0.0
    cy = 0.0
    n = len(ring)
    for i in range(n):
        x0, y0 = ring[i][0] - ox, ring[i][1] - oy
        x1, y1 = ring[(i + 1) % n][0] - ox, ring[(i + 1) % n][1] - oy
        cross = x0 * y1 - x1 * y0
        a2 += cross
        cx += (x0 + x1) * cross
        cy += (y0 + y1) * cross
    if abs(a2) > 1e-12:
        cand = (ox + cx / (3.0 * a2), oy + cy / (3.0 * a2))
        if point_in_polygon(cand[0], cand[1], ring):
            return cand
    # Concave polygon fallback: scan horizontal centerline for longest interior chord
    xs = [p[0] for p in ring]
    ys = [p[1] for p in ring]
    mid_y = 0.5 * (min(ys) + max(ys))
    intersections: list[float] = []
    for i in range(n):
        x0, y0 = ring[i]
        x1, y1 = ring[(i + 1) % n]
        if (y0 <= mid_y < y1) or (y1 <= mid_y < y0):
            t = (mid_y - y0) / (y1 - y0)
            intersections.append(x0 + t * (x1 - x0))
    intersections.sort()
    best_x = 0.5 * (min(xs) + max(xs))
    best_span = -1.0
    for i in range(0, len(intersections) - 1, 2):
        span = intersections[i + 1] - intersections[i]
        if span > best_span:
            best_span = span
            best_x = 0.5 * (intersections[i] + intersections[i + 1])
    return (best_x, mid_y)


def point_in_polygon(px: float, py: float, poly: list[tuple[float, float]] | list[list[float]]) -> bool:
    ring = poly[:-1] if len(poly) >= 4 and poly[0] == poly[-1] else poly
    inside = False
    n = len(ring)
    if n < 3:
        return False
    j = n - 1
    for i in range(n):
        xi, yi = float(ring[i][0]), float(ring[i][1])
        xj, yj = float(ring[j][0]), float(ring[j][1])
        if ((yi > py) != (yj > py)) and (px < (xj - xi) * (py - yi) / ((yj - yi) or 1e-18) + xi):
            inside = not inside
        j = i
    return inside


def clean_polygon(
    raw_pts: list[tuple[float, float]] | list[list[float]],
    *,
    merge_tol: float = 1e-3,
    close_tol: float | None = None,
    simplify_sin: float = 2e-3,
) -> list[list[float]] | None:
    """Clean a raw CAD/PDF polyline: deduplicate, snap-close, remove collinear vertices, validate simple polygon."""
    pts = [(float(p[0]), float(p[1])) for p in raw_pts if len(p) >= 2 and math.isfinite(float(p[0])) and math.isfinite(float(p[1]))]
    if len(pts) < 3:
        return None
    # Remove consecutive near-duplicate points
    dedup: list[tuple[float, float]] = [pts[0]]
    for pt in pts[1:]:
        if _dist(pt, dedup[-1]) > merge_tol:
            dedup.append(pt)
    if len(dedup) < 3:
        return None
    # Snap closure if near-closed
    snap = close_tol if close_tol is not None else merge_tol * 5.0
    if _dist(dedup[0], dedup[-1]) <= snap:
        dedup.pop()
    if len(dedup) < 3:
        return None

    # Remove collinear redundant vertices iteratively
    changed = True
    while changed and len(dedup) >= 4:
        changed = False
        next_ring: list[tuple[float, float]] = []
        n = len(dedup)
        for i in range(n):
            prev_pt = dedup[(i - 1) % n]
            cur_pt = dedup[i]
            next_pt = dedup[(i + 1) % n]
            v1x, v1y = cur_pt[0] - prev_pt[0], cur_pt[1] - prev_pt[1]
            v2x, v2y = next_pt[0] - cur_pt[0], next_pt[1] - cur_pt[1]
            l1 = math.hypot(v1x, v1y)
            l2 = math.hypot(v2x, v2y)
            if l1 <= merge_tol or l2 <= merge_tol:
                changed = True
                continue
            cross = abs(v1x * v2y - v1y * v2x)
            dot = v1x * v2x + v1y * v2y
            # Drop collinear straight-through vertex (keep 180-deg spike to be rejected if self-overlapping)
            if dot > 0 and (cross / (l1 * l2)) < simplify_sin:
                changed = True
                continue
            next_ring.append(cur_pt)
        if len(next_ring) < 3:
            return None
        dedup = next_ring

    if len(dedup) < 3 or len(dedup) > 500:
        return None

    # Normalize CCW winding
    if _signed_area(dedup) < 0:
        dedup.reverse()

    # Round cleanly to avoid floating-point dust
    closed = [[round(x, 4), round(y, 4)] for x, y in dedup]
    closed.append(closed[0][:])
    try:
        drawings.geometry_area(closed, "1")
    except ValueError:
        return None
    return closed


def _bridge_wall_openings(
    adj: dict[tuple[int, int], set[tuple[int, int]]],
    node_coords: dict[tuple[int, int], tuple[float, float]],
    *,
    snap_tol: float,
    door_gap_tol: float,
) -> int:
    """Bridge doorway / wall-opening gaps between dangling wall endpoints so open-door rooms close cleanly."""
    if door_gap_tol <= snap_tol:
        return 0

    def outward_dir(u: tuple[int, int]) -> tuple[float, float] | None:
        nbrs = adj.get(u)
        if not nbrs or len(nbrs) != 1:
            return None
        nb = next(iter(nbrs))
        ux, uy = node_coords[u]
        nx, ny = node_coords[nb]
        dx, dy = ux - nx, uy - ny
        length = math.hypot(dx, dy)
        if length <= 1e-9:
            return None
        return (dx / length, dy / length)

    dangling = [k for k, nbrs in adj.items() if len(nbrs) == 1]
    if not dangling:
        return 0

    # Pass 1: match collinear opposing jambs (classic doorway opening) and perpendicular corner openings
    pair_candidates: list[tuple[int, float, tuple[int, int], tuple[int, int]]] = []
    dirs = {u: outward_dir(u) for u in dangling}
    for i, u in enumerate(dangling):
        du = dirs[u]
        if du is None:
            continue
        ux, uy = node_coords[u]
        for v in dangling[i + 1:]:
            if v in adj[u]:
                continue
            dv = dirs[v]
            if dv is None:
                continue
            vx, vy = node_coords[v]
            dist = math.hypot(vx - ux, vy - uy)
            if dist <= snap_tol or dist > door_gap_tol:
                continue
            gx, gy = (vx - ux) / dist, (vy - uy) / dist
            dot_u = du[0] * gx + du[1] * gy
            dot_v = dv[0] * (-gx) + dv[1] * (-gy)
            if dot_u >= 0.92 and dot_v >= 0.92:
                # Priority 0: straight collinear doorway jambs
                pair_candidates.append((0, dist, u, v))
            elif (dot_u >= 0.94 and abs(dot_v) <= 0.25) or (dot_v >= 0.94 and abs(dot_u) <= 0.25):
                # Priority 1: doorway flush against a perpendicular corner wall
                pair_candidates.append((1, dist, u, v))

    pair_candidates.sort(key=lambda item: (item[0], item[1]))
    used: set[tuple[int, int]] = set()
    bridged = 0
    for _, _, u, v in pair_candidates:
        if u in used or v in used:
            continue
        adj[u].add(v)
        adj[v].add(u)
        used.add(u)
        used.add(v)
        bridged += 1

    # Pass 2: remaining dangling jambs that point straight into an existing corridor T-junction vertex
    remaining = [u for u in dangling if u not in used and len(adj.get(u, ())) == 1]
    all_nodes = list(adj.keys())
    for u in remaining:
        du = outward_dir(u)
        if du is None:
            continue
        ux, uy = node_coords[u]
        best_target: tuple[float, tuple[int, int]] | None = None
        for w in all_nodes:
            if w == u or w in adj[u] or len(adj.get(w, ())) < 2:
                continue
            wx, wy = node_coords[w]
            dist = math.hypot(wx - ux, wy - uy)
            if dist <= snap_tol or dist > door_gap_tol:
                continue
            gx, gy = (wx - ux) / dist, (wy - uy) / dist
            if du[0] * gx + du[1] * gy >= 0.96:
                if best_target is None or dist < best_target[0]:
                    best_target = (dist, w)
        if best_target is not None:
            w = best_target[1]
            adj[u].add(w)
            adj[w].add(u)
            bridged += 1

    return bridged


Point = tuple[float, float]
Segment = tuple[Point, Point]


def _split_planar_segments(segments: list[Segment], snap_tol: float) -> list[Segment]:
    """Node wall crossings and T-junctions before the face walk."""
    walls = list(dict.fromkeys((min(a, b), max(a, b)) for a, b in segments if a != b))
    if not walls:
        return []
    vectors = [(b[0] - a[0], b[1] - a[1]) for a, b in walls]
    lengths2 = [dx * dx + dy * dy for dx, dy in vectors]
    cuts = [[(0.0, a), (1.0, b)] for a, b in walls]
    snapped: dict[Point, tuple[float, Point]] = {}
    tol2 = snap_tol * snap_tol

    def split_at_endpoint(i: int, pt: Point) -> None:
        a, b = walls[i]
        if pt == a or pt == b:
            return
        dx, dy = vectors[i]
        t = ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / lengths2[i]
        if 0 < t < 1:
            projected = (a[0] + t * dx, a[1] + t * dy)
            dist2 = (pt[0] - projected[0]) ** 2 + (pt[1] - projected[1]) ** 2
            if dist2 <= tol2:
                if pt not in snapped or dist2 < snapped[pt][0]:
                    snapped[pt] = (dist2, projected)
                cuts[i].append((t, pt))

    # Sweep along the axis on which the average box covers the least of the plan.
    def coverage(axis: int) -> float:
        span = max(max(a[axis], b[axis]) for a, b in walls) - min(min(a[axis], b[axis]) for a, b in walls)
        return sum(abs(v[axis]) + snap_tol for v in vectors) / max(span, snap_tol)

    axis = min((0, 1), key=coverage)
    other = 1 - axis
    boxes = sorted((min(a[axis], b[axis]), max(a[axis], b[axis]),
                    min(a[other], b[other]), max(a[other], b[other]), i)
                   for i, (a, b) in enumerate(walls))
    for pos, (_, right, low, high, i) in enumerate(boxes):
        a, b = walls[i]
        dx, dy = vectors[i]
        for jpos in range(pos + 1, len(boxes)):
            left, _, bottom, top, j = boxes[jpos]
            if left > right + snap_tol:
                break
            if bottom > high + snap_tol or top < low - snap_tol:
                continue
            c, d = walls[j]
            ex, ey = vectors[j]
            det = dx * ey - dy * ex
            if det:
                cx, cy = c[0] - a[0], c[1] - a[1]
                t = (cx * ey - cy * ex) / det
                u = (cx * dy - cy * dx) / det
                if 0 < t < 1 and 0 < u < 1:
                    cross = (a[0] + t * dx, a[1] + t * dy)
                    cuts[i].append((t, cross))
                    cuts[j].append((u, cross))
                    continue
            # Also splits partial and nested collinear overlaps at both ends.
            split_at_endpoint(i, c)
            split_at_endpoint(i, d)
            split_at_endpoint(j, a)
            split_at_endpoint(j, b)

    fragments: dict[Segment, None] = {}
    for wall_cuts in cuts:
        points = [snapped[p][1] if p in snapped else p for _, p in sorted(wall_cuts)]
        for a, b in zip(points, points[1:]):
            if a != b:
                fragments[(min(a, b), max(a, b))] = None
    return list(fragments)


def extract_line_cycles(
    segments: list[tuple[tuple[float, float], tuple[float, float]]],
    *,
    snap_tol: float,
    door_gap_tol: float = 0.0,
    max_cycles: int = 40,
    stats_out: dict[str, int] | None = None,
) -> list[list[tuple[float, float]]]:
    """Recover minimal closed room faces from disconnected CAD LINE segments via planar left-turn walk."""
    if len(segments) < 3 or len(segments) > 6000 or snap_tol <= 0:
        return []

    def qkey(pt: tuple[float, float]) -> tuple[int, int]:
        return (round(pt[0] / snap_tol), round(pt[1] / snap_tol))

    segments = _split_planar_segments(segments, snap_tol)
    node_coords: dict[tuple[int, int], tuple[float, float]] = {}
    adj: dict[tuple[int, int], set[tuple[int, int]]] = defaultdict(set)
    for a, b in segments:
        ka, kb = qkey(a), qkey(b)
        if ka == kb:
            continue
        node_coords.setdefault(ka, a)
        node_coords.setdefault(kb, b)
        adj[ka].add(kb)
        adj[kb].add(ka)

    bridged = _bridge_wall_openings(adj, node_coords, snap_tol=snap_tol, door_gap_tol=door_gap_tol)
    if stats_out is not None:
        stats_out["bridgedOpenings"] = bridged

    # Iteratively prune degree-1 dangling walls/stubs
    pruned = True
    while pruned:
        pruned = False
        dead = [k for k, nbrs in adj.items() if len(nbrs) < 2]
        for k in dead:
            for nb in list(adj[k]):
                adj[nb].discard(k)
            del adj[k]
            pruned = True

    if len(adj) < 3:
        return []

    # Sort outgoing edges around each node by polar angle
    sorted_nbrs: dict[tuple[int, int], list[tuple[int, int]]] = {}
    for u, nbrs in adj.items():
        ux, uy = node_coords[u]
        sorted_nbrs[u] = sorted(
            nbrs,
            key=lambda v: math.atan2(node_coords[v][1] - uy, node_coords[v][0] - ux),
        )

    visited_half_edges: set[tuple[tuple[int, int], tuple[int, int]]] = set()
    cycles: list[list[tuple[float, float]]] = []

    for u, nbrs in sorted_nbrs.items():
        for v in nbrs:
            if (u, v) in visited_half_edges:
                continue
            face_nodes = []
            cur_u, cur_v = u, v
            while (cur_u, cur_v) not in visited_half_edges:
                visited_half_edges.add((cur_u, cur_v))
                face_nodes.append(cur_u)
                ring = sorted_nbrs.get(cur_v)
                if not ring or len(ring) < 2:
                    break
                try:
                    back_idx = ring.index(cur_u)
                except ValueError:
                    break
                # Next clockwise edge after incoming gives minimal CCW interior face
                next_v = ring[(back_idx - 1) % len(ring)]
                cur_u, cur_v = cur_v, next_v
            if (cur_u, cur_v) == (u, v) and len(face_nodes) >= 3:
                poly = [node_coords[k] for k in face_nodes]
                # Positive signed area = interior face (negative = outer boundary face)
                if _signed_area(poly) > 0:
                    cycles.append(poly)
                    if len(cycles) >= max_cycles:
                        return cycles
    return cycles


def _clean_cad_text(raw: str) -> str:
    # Strip AutoCAD MTEXT formatting codes like \P, \fArial;, {\C1;...}
    txt = re.sub(r"\\[A-Za-z][^;]*;", " ", raw or "")
    txt = txt.replace("\\P", " ").replace("{", "").replace("}", "")
    txt = re.sub(r"\s+", " ", txt).strip()
    if not txt or len(txt) > 36 or DIMENSION_TEXT_RE.match(txt):
        return ""
    return txt


def _filter_and_name_contours(
    raw_candidates: list[dict[str, Any]],
    text_labels: list[tuple[float, float, str]],
    bbox_area: float,
    span: float,
    *,
    min_area_ratio: float,
    max_frame_ratio: float,
    max_contours: int,
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    merge_tol = max(span * 1e-4, 1e-4)
    close_tol = max(span * 5e-3, 1e-3)

    stats = {
        "rawCount": len(raw_candidates),
        "cleanedCount": 0,
        "removedInvalid": 0,
        "removedNoise": 0,
        "removedFrames": 0,
        "removedDuplicates": 0,
        "namedFromText": 0,
    }

    cleaned: list[dict[str, Any]] = []
    for item in raw_candidates:
        poly = clean_polygon(item["points"], merge_tol=merge_tol, close_tol=close_tol)
        if not poly:
            stats["removedInvalid"] += 1
            continue
        area = abs(_signed_area([(p[0], p[1]) for p in poly[:-1]]))
        if bbox_area > 0 and area < bbox_area * min_area_ratio:
            stats["removedNoise"] += 1
            continue
        cx, cy = polygon_centroid(poly)
        layer = str(item.get("layer") or "")
        layer_cf = layer.casefold()
        layer_score = 2 if any(k in layer_cf for k in PREFERRED_ROOM_LAYERS) else (0 if NOISE_LAYER_PATTERNS.search(layer) else 1)
        xs_p = [p[0] for p in poly[:-1]]
        ys_p = [p[1] for p in poly[:-1]]
        cleaned.append({
            "points": poly,
            "area_raw": area,
            "bbox_wh": (max(xs_p) - min(xs_p), max(ys_p) - min(ys_p)),
            "centroid": (cx, cy),
            "layer": layer,
            "source_kind": item.get("source_kind", "polyline"),
            "layer_score": layer_score,
        })

    # Drop outer border/titleblock frames if smaller interior rooms exist, or if explicitly on a frame/noise layer
    if bbox_area > 0 and cleaned:
        explicit_frames = [c for c in cleaned if c["layer_score"] == 0 and c["area_raw"] > bbox_area * max_frame_ratio]
        if explicit_frames:
            stats["removedFrames"] += len(explicit_frames)
            cleaned = [c for c in cleaned if not (c["layer_score"] == 0 and c["area_raw"] > bbox_area * max_frame_ratio)]
    if len(cleaned) > 1 and bbox_area > 0:
        non_frame = [c for c in cleaned if c["area_raw"] <= bbox_area * max_frame_ratio]
        if non_frame:
            stats["removedFrames"] += len(cleaned) - len(non_frame)
            cleaned = non_frame

    # Deduplicate overlapping polygons (same centroid & area within 5%)
    cleaned.sort(key=lambda c: (-c["layer_score"], -c["area_raw"], len(c["points"])))
    deduped: list[dict[str, Any]] = []
    cent_tol = max(span * 0.02, 1e-2)
    for cand in cleaned:
        cx, cy = cand["centroid"]
        is_dup = False
        for kept in deduped:
            kx, ky = kept["centroid"]
            if _dist((cx, cy), (kx, ky)) <= cent_tol:
                ratio = abs(cand["area_raw"] - kept["area_raw"]) / max(kept["area_raw"], 1e-9)
                cw, ch = cand["bbox_wh"]
                kw, kh = kept["bbox_wh"]
                w_ratio = abs(cw - kw) / max(kw, 1e-9)
                h_ratio = abs(ch - kh) / max(kh, 1e-9)
                if ratio <= 0.06 and w_ratio <= 0.08 and h_ratio <= 0.08:
                    is_dup = True
                    break
        if is_dup:
            stats["removedDuplicates"] += 1
        else:
            deduped.append(cand)

    # Sort spatially (top-to-bottom, left-to-right) and auto-name from interior text labels
    deduped.sort(key=lambda c: (-round(c["centroid"][1], 1), round(c["centroid"][0], 1)))
    deduped = deduped[:max_contours]

    used_names: dict[str, int] = defaultdict(int)
    used_ids: dict[str, int] = defaultdict(int)
    contours: list[dict[str, Any]] = []
    for idx, cand in enumerate(deduped, 1):
        poly = cand["points"]
        matched_texts = [txt for tx, ty, txt in text_labels if point_in_polygon(tx, ty, poly)]
        if matched_texts:
            # Prefer shortest meaningful room label (e.g. "客厅" over long construction notes)
            base_name = min(matched_texts, key=len)
            stats["namedFromText"] += 1
        else:
            base_name = f"房间 {idx:02d}"
        used_names[base_name] += 1
        final_name = base_name if used_names[base_name] == 1 else f"{base_name} #{used_names[base_name]}"
        ring_sig = sorted((round(p[0], 2), round(p[1], 2)) for p in poly[:-1])
        geom_sig = f"{ring_sig}|{round(cand['area_raw'], 2)}"
        base_id = "cad-" + hashlib.sha1(geom_sig.encode("utf-8")).hexdigest()[:8]
        used_ids[base_id] += 1
        stable_id = base_id if used_ids[base_id] == 1 else f"{base_id}-{used_ids[base_id]}"
        contours.append({
            "id": stable_id,
            "name": final_name,
            "layer": cand["layer"],
            "sourceKind": cand["source_kind"],
            "vertexCount": len(poly) - 1,
            "areaRaw": round(cand["area_raw"], 4),
            "centroid": cand["centroid"],
            "points": poly,
        })

    stats["cleanedCount"] = len(contours)
    return contours, stats


def extract_and_clean_contours(
    path: Path,
    format_name: str,
    bounds: dict[str, Any],
    *,
    min_area_ratio: float = 0.005,
    max_frame_ratio: float = 0.92,
    include_lines: bool = True,
    bridge_openings: bool = True,
    include_blocks: bool = True,
    include_layers: list[str] | None = None,
    max_contours: int = 36,
) -> dict[str, Any]:
    """Extract, geometrically clean, deduplicate, and text-name room contours from DXF or PDF."""
    width = float(bounds.get("width") or 0)
    height = float(bounds.get("height") or 0)
    bbox_area = max(width * height, 1e-6)
    span = max(width, height, 1.0)
    raw_candidates: list[dict[str, Any]] = []
    text_labels: list[tuple[float, float, str]] = []
    sources_used: set[str] = set()
    layer_counts: dict[str, int] = defaultdict(int)
    allowed_layers = {s.strip() for s in include_layers if s and s.strip()} if include_layers is not None else None
    unit = "unknown"
    suggested_scale: str | None = None
    skipped_noise_blocks = 0
    line_stats: dict[str, int] = {"bridgedOpenings": 0}

    if format_name == "dxf":
        import ezdxf
        from ezdxf import path as ezpath

        doc = ezdxf.readfile(path)
        unit_code = int(doc.header.get("$INSUNITS", 0))
        declared = drawings.UNIT_CODES.get(unit_code)
        if declared:
            unit, suggested_scale = declared

        msp = doc.modelspace()
        line_segments: list[tuple[tuple[float, float], tuple[float, float]]] = []
        flatten_dist = max(span * 0.004, 1e-3)

        virtual_budget = 3000

        def collect_entity(entity: Any, inherited_layer: str | None = None, depth: int = 0) -> None:
            nonlocal skipped_noise_blocks, virtual_budget
            kind = entity.dxftype()
            raw_layer = str(getattr(entity.dxf, "layer", "") or "")
            layer = inherited_layer if (inherited_layer and raw_layer in ("", "0")) else raw_layer
            if kind == "INSERT":
                if NOISE_BLOCK_PATTERNS.search(entity.dxf.name) or NOISE_LAYER_PATTERNS.search(layer):
                    skipped_noise_blocks += 1
                    return
                if include_blocks and virtual_budget > 0 and depth < 16:
                    try:
                        for index, child in enumerate(entity.virtual_entities()):
                            if index >= 400 or virtual_budget <= 0:
                                break
                            virtual_budget -= 1
                            collect_entity(child, layer, depth + 1)
                    except ezdxf.DXFError:
                        pass
                return
            if kind in ("TEXT", "MTEXT"):
                try:
                    raw_str = entity.plain_text() if kind == "MTEXT" else str(entity.dxf.get("text", ""))
                    cleaned_str = _clean_cad_text(raw_str)
                    if cleaned_str:
                        ins = entity.dxf.insert
                        text_labels.append((float(ins.x), float(ins.y), cleaned_str))
                except Exception:
                    return
                return

            if kind in ("LWPOLYLINE", "POLYLINE", "HATCH", "LINE"):
                layer_counts[layer or "0"] += 1
                if allowed_layers is not None and (layer or "0") not in allowed_layers:
                    return

            if kind in ("LWPOLYLINE", "POLYLINE"):
                pts: list[tuple[float, float]] | None = None
                try:
                    if kind == "LWPOLYLINE":
                        has_bulge = any(p[4] != 0 for p in entity.get_points("xyseb"))
                        if has_bulge:
                            p = ezpath.make_path(entity)
                            pts = [(v.x, v.y) for v in p.flattening(flatten_dist)]
                        else:
                            pts = [(p[0], p[1]) for p in entity.get_points("xy")]
                    else:
                        if entity.is_2d_polyline:
                            pts = [(v.dxf.location.x, v.dxf.location.y) for v in entity.vertices]
                except Exception:
                    return
                if pts and len(pts) == 2 and include_lines and (allowed_layers is not None or not NOISE_LAYER_PATTERNS.search(layer)):
                    line_segments.append((pts[0], pts[1]))
                elif pts and len(pts) >= 3:
                    is_closed = bool(entity.closed if kind == "LWPOLYLINE" else entity.is_closed)
                    near_closed = _dist(pts[0], pts[-1]) <= max(span * 0.008, 1e-3)
                    if is_closed or near_closed:
                        raw_candidates.append({"points": pts, "layer": layer, "source_kind": "polyline"})
                        sources_used.add("polyline")
                    elif include_lines and (allowed_layers is not None or not NOISE_LAYER_PATTERNS.search(layer)):
                        # Open wall polylines also contribute segments to room-cycle reconstruction
                        for i in range(len(pts) - 1):
                            line_segments.append((pts[i], pts[i + 1]))
            elif kind == "HATCH":
                for bpath in entity.paths:
                    try:
                        boundary = ezpath.from_hatch_boundary_path(bpath, entity.ocs(), entity.dxf.elevation.z)
                        for loop in boundary.sub_paths():
                            pts = [(v.x, v.y) for v in loop.flattening(flatten_dist)]
                            if len(pts) >= 3 and (loop.is_closed or _dist(pts[0], pts[-1]) <= max(span * 0.008, 1e-3)):
                                raw_candidates.append({"points": pts, "layer": layer, "source_kind": "hatch"})
                                sources_used.add("hatch")
                    except (ValueError, TypeError, ArithmeticError):
                        continue
            elif kind == "LINE" and include_lines and (allowed_layers is not None or not NOISE_LAYER_PATTERNS.search(layer)):
                try:
                    s = entity.dxf.start
                    e = entity.dxf.end
                    line_segments.append(((float(s.x), float(s.y)), (float(e.x), float(e.y))))
                except Exception:
                    return

        for entity in msp:
            collect_entity(entity)

        if include_lines and line_segments:
            door_gap_tol = 0.0
            if bridge_openings:
                if suggested_scale:
                    try:
                        # 1.5 m doorway opening tolerance converted to drawing units
                        door_gap_tol = 1.5 / float(suggested_scale)
                    except (ValueError, ZeroDivisionError):
                        door_gap_tol = span * 0.08
                else:
                    door_gap_tol = span * 0.08
            line_cycles = extract_line_cycles(
                line_segments,
                snap_tol=max(span * 0.004, 1e-3),
                door_gap_tol=door_gap_tol,
                stats_out=line_stats,
            )
            for cyc in line_cycles:
                raw_candidates.append({"points": cyc, "layer": "LINE_LOOP", "source_kind": "line_cycle"})
                sources_used.add("line_cycle")

    elif format_name == "pdf":
        import pdfplumber

        unit = "pt"
        with pdfplumber.open(path) as pdf:
            if pdf.pages:
                page = pdf.pages[0]
                for rect in page.rects:
                    x0, x1, top, bottom = rect["x0"], rect["x1"], rect["top"], rect["bottom"]
                    raw_candidates.append({
                        "points": [(x0, top), (x1, top), (x1, bottom), (x0, bottom)],
                        "layer": "PDF_RECT",
                        "source_kind": "pdf_rect",
                    })
                    sources_used.add("pdf_rect")
                pdf_close_tol = 1.0
                for curve in page.curves:
                    pts = curve.get("pts") or []
                    if len(pts) >= 4:
                        xy = [(float(p[0]), float(p[1])) for p in pts]
                        if _dist(xy[0], xy[-1]) <= pdf_close_tol:
                            raw_candidates.append({
                                "points": xy,
                                "layer": "PDF_CURVE",
                                "source_kind": "pdf_curve",
                            })
                            sources_used.add("pdf_curve")
                for word in page.extract_words() or []:
                    txt = _clean_cad_text(word.get("text", ""))
                    if txt:
                        wx = 0.5 * (float(word["x0"]) + float(word["x1"]))
                        wy = 0.5 * (float(word["top"]) + float(word["bottom"]))
                        text_labels.append((wx, wy, txt))

    if format_name == "pdf" and allowed_layers is not None:
        raw_candidates = [c for c in raw_candidates if c["layer"] in allowed_layers]
    contours, stats = _filter_and_name_contours(
        raw_candidates,
        text_labels,
        bbox_area,
        span,
        min_area_ratio=min_area_ratio,
        max_frame_ratio=max_frame_ratio,
        max_contours=max_contours,
    )
    scale_num = float(suggested_scale) if suggested_scale else None
    for c in contours:
        if scale_num and scale_num > 0:
            c["areaM2"] = round(c["areaRaw"] * (scale_num ** 2), 2)
        else:
            c["areaM2"] = None
    layers_summary = [
        {
            "name": lname,
            "entityCount": cnt,
            "recommended": not bool(NOISE_LAYER_PATTERNS.search(lname)),
        }
        for lname, cnt in sorted(layer_counts.items(), key=lambda kv: (-kv[1], kv[0]))
    ]
    return {
        "contours": contours,
        "layers": layers_summary,
        "report": {
            **stats,
            "bridgedOpenings": line_stats.get("bridgedOpenings", 0),
            "skippedNoiseBlocks": skipped_noise_blocks,
            "sourcesUsed": sorted(sources_used),
            "unit": unit,
            "suggestedScaleFactor": suggested_scale,
        },
    }


def _hatch_pattern_for_material(name: str, category: str) -> str:
    hay = f"{name} {category}".casefold()
    if any(k in hay for k in ("木", "竹", "地板", "wood", "oak", "bamboo", "laminate")):
        return "diagonal"
    if any(k in hay for k in ("砖", "陶瓷", "tile", "岩板", "瓷")):
        return "cross"
    if any(k in hay for k in ("石", "水磨石", "terrazzo", "stone", "quartz", "水泥")):
        return "dots"
    return "solid"


def export_study_cad_dxf(
    study: dict[str, Any],
    board: dict[str, Any],
    spatial: dict[str, Any],
    *,
    source_dxf_path: Path | None = None,
    mode: str = "overlay",
    scale_factor: float | None = None,
    zone_scales: dict[str, str | None] | None = None,
) -> tuple[bytes, dict[str, Any]]:
    """Export clean layered AutoCAD R2010 DXF with boundaries, material hatches, centered room tags, and schedule legend."""
    import ezdxf
    from ezdxf.colors import rgb2int

    zones = [z for z in board.get("zones", []) if z.get("points") and len(z["points"]) >= 4]
    if not zones:
        raise ValueError("当前方案没有可导出的闭合空间分区。")

    plan = study.get("floorplan")
    is_y_down = bool(plan and plan.get("bounds", {}).get("coordinate_system") == "page_xy_y_down")
    page_h = float(plan["bounds"]["height"]) if (plan and plan.get("bounds")) else 0.0
    page_x0 = float(plan["bounds"].get("x_min", 0.0)) if (plan and plan.get("bounds")) else 0.0
    page_y0 = float(plan["bounds"].get("y_min", 0.0)) if (plan and plan.get("bounds")) else 0.0

    use_source_copy = (
        mode == "source_copy"
        and source_dxf_path is not None
        and source_dxf_path.is_file()
        and source_dxf_path.suffix.lower() == ".dxf"
    )
    unit_mult = 1.0
    if use_source_copy:
        doc = ezdxf.readfile(source_dxf_path)
        if doc.dxfversion < "AC1018":
            doc = ezdxf.new("R2010")
            use_source_copy = False
    else:
        doc = ezdxf.new("R2010")
        if source_dxf_path and source_dxf_path.is_file() and source_dxf_path.suffix.lower() == ".dxf":
            src = ezdxf.readfile(source_dxf_path)
            doc.header["$INSUNITS"] = int(src.header.get("$INSUNITS", 4))
        elif scale_factor and scale_factor > 0:
            # Convert calibrated units into real-world millimeters (AutoCAD $INSUNITS = 4)
            unit_mult = float(scale_factor) * 1000.0
            doc.header["$INSUNITS"] = 4
        else:
            doc.header["$INSUNITS"] = 4

    layers = {
        "boundary": "AURORA_BOUNDARY",
        "hatch": "AURORA_MATERIAL_HATCH",
        "text": "AURORA_ROOM_TAG",
        "legend": "AURORA_SCHEDULE_LEGEND",
    }
    for lname in layers.values():
        if lname not in doc.layers:
            doc.layers.new(lname)

    # Register TrueType SimSun CJK style so Chinese room names & material labels render cleanly in English AutoCAD
    cjk_style = "AURORA_CJK"
    if cjk_style not in doc.styles:
        doc.styles.add(cjk_style, font="simsun.ttc")
    doc.header["$DWGCODEPAGE"] = "ANSI_936"

    msp = doc.modelspace()
    materials_by_id = {m["id"]: m for m in board.get("materials", [])}
    finishes_by_id = {f["id"]: f for f in board.get("finishes", [])}
    pool_by_id = study.get("pool_materials", {})
    selections_by_id = study.get("selections", {})
    assignments = study.get("changes", {}).get("assignments", {})
    measurements = study.get("changes", {}).get("measurements", {})

    all_xs: list[float] = []
    all_ys: list[float] = []
    legend_rows: list[tuple[str, str, str, str]] = []

    for idx, zone in enumerate(zones, 1):
        zid = zone["id"]
        mid = assignments.get(zid)
        finish = finishes_by_id.get(zone.get("finish_id")) or {}
        finish_mat_id = finish.get("material_id")
        sel_mat = (selections_by_id.get(mid) or {}).get("material") if mid else None
        mat = (
            pool_by_id.get(mid)
            or (materials_by_id.get(finish_mat_id) if finish_mat_id else None)
            or sel_mat
            or materials_by_id.get(mid)
            or {}
        )
        mat_name = mat.get("name") or "待选材料"
        mat_brand = mat.get("brand") or ""
        mat_cat = mat.get("materialType") or mat.get("category") or ""
        color = mat.get("color") or "#6F8FA6"
        if not re.fullmatch(r"#[0-9a-fA-F]{6}", str(color)):
            color = "#6F8FA6"
        rgb = (int(color[1:3], 16), int(color[3:5], 16), int(color[5:7], 16))
        tc = rgb2int(rgb)

        has_source_dxf = bool(source_dxf_path and source_dxf_path.is_file() and source_dxf_path.suffix.lower() == ".dxf")
        zone_mult = unit_mult
        if not use_source_copy and not has_source_dxf and zone_scales and zone_scales.get(zid):
            try:
                zs = float(zone_scales[zid])
                if zs > 0:
                    zone_mult = zs * 1000.0
            except (TypeError, ValueError):
                pass
        raw_ring = zone["points"][:-1] if zone["points"][0] == zone["points"][-1] else zone["points"]
        pts: list[tuple[float, float]] = []
        for x, y in raw_ring:
            fx, fy = float(x), float(y)
            if is_y_down:
                fx = (fx - page_x0) * zone_mult
                fy = (page_h - (fy - page_y0)) * zone_mult
            else:
                fx = fx * zone_mult
                fy = fy * zone_mult
            pts.append((fx, fy))
            all_xs.append(fx)
            all_ys.append(fy)

        # 1. Clean closed room boundary
        msp.add_lwpolyline(pts, close=True, dxfattribs={"layer": layers["boundary"], "true_color": tc})

        # 2. Material hatch pattern
        hatch = msp.add_hatch(dxfattribs={"layer": layers["hatch"], "true_color": tc})
        hatch.transparency = 0.55
        pattern = _hatch_pattern_for_material(mat_name, mat_cat)
        xs_z, ys_z = zip(*pts)
        z_span = max(max(xs_z) - min(xs_z), max(ys_z) - min(ys_z), 1.0)
        if pattern == "solid":
            hatch.set_solid_fill(rgb=rgb)
        else:
            spacing = max(z_span * 0.045, 0.001)
            defs = {
                "diagonal": [(45, (0, 0), (0, spacing), [])],
                "cross": [(45, (0, 0), (0, spacing), []), (135, (0, 0), (0, spacing), [])],
                "dots": [(0, (0, 0), (spacing / 2, spacing), [0, -spacing])],
            }
            hatch.set_pattern_fill("AURORA_" + pattern.upper(), pattern_type=0, definition=defs[pattern])
        hatch.paths.add_polyline_path(pts, is_closed=True)

        # 3. Centered room annotation tag
        cx, cy = polygon_centroid(pts)
        m_rec = measurements.get(zid, {})
        qty = zone.get("quantity") if zone.get("quantity") not in (None, "") else (m_rec.get("quantity") if m_rec.get("confirmed") else None)
        qty_str = f"{float(qty):.2f} m2" if qty not in (None, "") else "Area Pending"
        code = finish.get("code") or f"FL-{idx:02d}"
        text_h = max(z_span * 0.032, 0.01)
        label_lines = f"{code} | {zone['name']}\\P{mat_name}\\P{qty_str}"
        mtext = msp.add_mtext(
            label_lines,
            dxfattribs={
                "layer": layers["text"],
                "style": cjk_style,
                "char_height": text_h,
                "insert": (cx, cy),
                "attachment_point": 5,  # Middle-Center
                "true_color": tc,
            },
        )
        mtext.dxf.width = z_span * 0.72
        legend_rows.append((code, zone["name"], f"{mat_brand + ' ' if mat_brand else ''}{mat_name}", qty_str))

    # 4. Draw clean right-hand CAD Material Schedule Legend
    if all_xs and all_ys:
        min_x, max_x = min(all_xs), max(all_xs)
        min_y, max_y = min(all_ys), max(all_ys)
        plan_w = max(max_x - min_x, 1.0)
        plan_h = max(max_y - min_y, 1.0)
        base_h = max(min(plan_w, plan_h) * 0.024, 0.01)
        leg_x = max_x + plan_w * 0.08
        leg_w = plan_w * 0.52
        row_h = base_h * 2.2
        total_rows = len(legend_rows) + 2
        leg_h = row_h * total_rows
        leg_top = max_y
        leg_bot = leg_top - leg_h
        frame_color = rgb2int((45, 52, 64))

        msp.add_lwpolyline(
            [(leg_x, leg_top), (leg_x + leg_w, leg_top), (leg_x + leg_w, leg_bot), (leg_x, leg_bot)],
            close=True,
            dxfattribs={"layer": layers["legend"], "true_color": frame_color},
        )
        msp.add_text(
            f"AURORA MATERIAL SCHEDULE (v{study.get('revision', 1)})",
            dxfattribs={"layer": layers["legend"], "style": cjk_style, "height": base_h * 1.1, "insert": (leg_x + base_h, leg_top - row_h * 0.72), "true_color": frame_color},
        )
        for r_idx, (code, zname, mlabel, qstr) in enumerate(legend_rows, 1):
            y_line = leg_top - row_h * r_idx
            msp.add_line((leg_x, y_line), (leg_x + leg_w, y_line), dxfattribs={"layer": layers["legend"], "true_color": frame_color})
            row_txt = f"{code}  {zname}  |  {mlabel}  |  {qstr}"[:120]
            msp.add_text(
                row_txt,
                dxfattribs={"layer": layers["legend"], "style": cjk_style, "height": base_h * 0.85, "insert": (leg_x + base_h, y_line - row_h * 0.7), "true_color": frame_color},
            )
        y_foot = leg_top - row_h * (len(legend_rows) + 1)
        msp.add_line((leg_x, y_foot), (leg_x + leg_w, y_foot), dxfattribs={"layer": layers["legend"], "true_color": frame_color})
        total_val = spatial.get("total")
        foot_txt = f"ESTIMATE TOTAL: CNY {total_val}" if total_val is not None else "ESTIMATE TOTAL: PENDING UNPRICED ITEMS"
        msp.add_text(
            foot_txt,
            dxfattribs={"layer": layers["legend"], "style": cjk_style, "height": base_h * 0.9, "insert": (leg_x + base_h, y_foot - row_h * 0.7), "true_color": frame_color},
        )

    out = io.StringIO()
    doc.write(out)
    raw = out.getvalue().encode(doc.output_encoding, errors="dxfreplace")
    return raw, {
        "mode": "source_copy" if use_source_copy else "overlay",
        "zonesExported": len(zones),
        "layers": layers,
        "bytes": len(raw),
    }
