"""Geometry in source units. No drawing-span-dependent snapping."""
from __future__ import annotations

from collections import defaultdict
import math

from . import drawings


def ring_key(points):
    """Preserve edge ordering, ignoring winding and cyclic start vertex."""
    ring = [tuple(float(v) or 0.0 for v in p) for p in points]
    if ring and ring[-1] == ring[0]:
        ring.pop()
    if not ring:
        return ()
    i = ring.index(min(ring))
    ordered = ring[i:] + ring[:i]
    return tuple(min(ordered, ordered[:1] + ordered[:0:-1]))


def bounds_of(points):
    xs, ys = zip(*points)
    return min(xs), min(ys), max(xs), max(ys)


def contains(outer, inner):
    a, b, c, d = outer["box"]
    x, y, z, w = inner["box"]
    if not (a < x and b < y and z < c and w < d):
        return False
    poly, small = outer["points"], inner["points"]
    if not point_in_polygon(*small[0], poly):
        return False
    # A concave envelope can cut across a chord even if both ends are inside.
    return not any(drawings._intersects(p, q, r, s)
                   for p, q in zip(poly, poly[1:]) for r, s in zip(small, small[1:])
                   if max(p[0], q[0]) >= min(r[0], s[0]) and max(r[0], s[0]) >= min(p[0], q[0])
                   and max(p[1], q[1]) >= min(r[1], s[1]) and max(r[1], s[1]) >= min(p[1], q[1]))


def overlapping_rooms(rooms):
    """Flag interior intersections, excluding shared walls and point contacts."""
    budget = 2_000_000
    for i, first in enumerate(rooms):
        x, y, a, b = first["box"]
        p = first["points"]
        for second in rooms[i+1:]:
            u, v, c, d = second["box"]
            if min(a, c) <= max(x, u) or min(b, d) <= max(y, v):
                continue
            q = second["points"]
            budget -= len(p)*len(q)
            if budget < 0:
                return None
            for start, end in zip(p, p[1:]):
                for r, s in zip(q, q[1:]):
                    if (drawings._cross(start, end, r)*drawings._cross(start, end, s) < 0 and
                            drawings._cross(r, s, start)*drawings._cross(r, s, end) < 0):
                        return True
            for outer, inner in ((p, q), (q, p)):
                for r, s in zip(inner, inner[1:]):
                    mid = ((r[0]+s[0])/2, (r[1]+s[1])/2)
                    for pt in (r, mid):
                        if point_in_polygon(*pt, outer) and not any(
                                drawings._on_segment(k, l, pt) for k, l in zip(outer, outer[1:])):
                            return True
    return False


def classify_rings(rings, report, warn):
    """Build a containment forest. Only simple, unambiguous leaves are adoptable."""
    ordered = sorted(rings, key=lambda r: r["areaRaw"])
    parents = {}
    hatch_depth = defaultdict(int)
    ambiguous = set()
    checks = 0
    edge_budget = 4_000_000
    for i, small in enumerate(ordered):
        for big in ordered[i+1:]:
            shared = small["hatches"] & big["hatches"]
            if not shared and (big["areaRaw"] <= small["areaRaw"] or small["id"] in parents):
                continue
            checks += 1
            if checks > 1_000_000:
                raise ValueError("嵌套轮廓过多，请按图层拆分。")
            a, b, c, d = big["box"]
            x, y, z, w = small["box"]
            if min(z, c) < max(a, x) or min(w, d) < max(b, y):
                continue
            if not shared and not (a < x and b < y and z < c and w < d):
                continue
            edge_budget -= len(big["points"])*len(small["points"])
            if edge_budget < 0:
                raise ValueError("嵌套边界过于复杂，请分图层识别。")
            if contains(big, small):
                parents.setdefault(small["id"], big)
                for group in shared:
                    hatch_depth[small["id"], group] += 1
            elif shared and any(drawings._intersects(p, q, r, s)
                                for p, q in zip(big["points"], big["points"][1:])
                                for r, s in zip(small["points"], small["points"][1:])):
                # Touching or intersecting loops cannot be classified by
                # parity. Suppress the entire ambiguous hatch instance.
                ambiguous.update(shared)
    children = {p["id"] for p in parents.values()}
    accepted = []
    for ring in reversed(ordered):
        rid = ring["id"]
        parent = parents.get(rid)
        depth = parent["depth"] + 1 if parent else 0
        ring["depth"] = depth
        # HATCH parity is local to one hatch instance, independent of other
        # polylines that may sit between its loops in the containment tree.
        is_void = any(hatch_depth[rid, g] % 2 for g in ring["hatches"])
        if is_void:
            report["excludedVoids"] += 1
        review = rid in children or (parent and not ring["hatches"]) or ring["hatches"] & ambiguous
        role = "void" if is_void else "review" if review else "island" if any(
            hatch_depth[rid, g] for g in ring["hatches"]) else "exterior"
        if role in ("exterior", "island"):
            accepted.append(ring)
        else:
            report["excludedReview"] += int(not is_void)
        report["rings"].append({
            "id": rid, "parentId": parent["id"] if parent else None, "depth": depth, "role": role,
            "areaRaw": ring["areaRaw"], "sources": ring["sources"],
        })
    if report["excludedVoids"] or report["excludedReview"]:
        warn("nested_rings", "发现孔洞或嵌套边界。含孔外圈、内部空洞及不明确的嵌套区域已排除，请核对并分区描绘。")
    return accepted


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
            if dot < 0 and cross / (l1 * l2) < 1e-10:
                return None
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
    closed = [[round(x, 9), round(y, 9)] for x, y in dedup]
    closed.append(closed[0][:])
    try:
        drawings.geometry_area(closed, "1")
    except ValueError:
        return None
    return closed


def _bridge_wall_openings(adj, node_coords, *, snap_tol, door_gap_tol, repairs):
    """Only join aligned jambs already connected by a wall path.

    A short gap alone is insufficient evidence to join independent corridors.
    """
    if door_gap_tol <= snap_tol:
        return 0
    visited = set()
    bridged = 0
    budget = 5_000_000
    for root in adj:
        if root in visited:
            continue
        stack = [root]
        tips = []
        while stack:
            u = stack.pop()
            if u in visited:
                continue
            visited.add(u)
            stack.extend(adj[u] - visited)
            if len(adj[u]) == 1:
                a = node_coords[u]
                b = node_coords[next(iter(adj[u]))]
                length = _dist(a, b)
                tips.append((a, u, ((a[0]-b[0])/length, (a[1]-b[1])/length)))
        pairs = []
        tips.sort()
        for i, (a, u, du) in enumerate(tips):
            for j in range(i+1, len(tips)):
                b, v, dv = tips[j]
                if b[0]-a[0] > door_gap_tol:
                    break
                budget -= 1
                if budget < 0:
                    raise ValueError("缺口过多，请关闭自动桥接。")
                distance = _dist(a, b)
                if v in adj[u] or not snap_tol < distance <= door_gap_tol:
                    continue
                x, y = (b[0]-a[0])/distance, (b[1]-a[1])/distance
                dot1, dot2 = du[0]*x + du[1]*y, -dv[0]*x - dv[1]*y
                if max(dot1, dot2) > .9999 and (min(dot1, dot2) > .9999 or abs(min(dot1, dot2)) < .015):
                    if len(pairs) >= 20000:
                        raise ValueError("候选缺口过多，请关闭自动桥接。")
                    pairs.append((distance, u, v))
        for _, u, v in sorted(pairs):
            if len(adj[u]) != 1 or len(adj[v]) != 1:
                continue
            a, b = node_coords[u], node_coords[v]
            budget -= len(adj)
            if budget < 0:
                raise ValueError("缺口过多，请关闭自动桥接。")
            if any(drawings._intersects(a, b, node_coords[p], node_coords[q])
                   for p in adj if p not in (u, v) for q in adj[p] if q > p and q not in (u, v)):
                continue
            adj[u].add(v)
            adj[v].add(u)
            repairs.append((a, b))
            bridged += 1
    return bridged


Point = tuple[float, float]
Segment = tuple[Point, Point]


def _split_planar_segments(segments: list[Segment], snap_tol: float, origins=None) -> list[Segment]:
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
    pairs = 0
    for pos, (_, right, low, high, i) in enumerate(boxes):
        a, b = walls[i]
        dx, dy = vectors[i]
        for jpos in range(pos + 1, len(boxes)):
            left, _, bottom, top, j = boxes[jpos]
            if left > right + snap_tol:
                break
            if bottom > high + snap_tol or top < low - snap_tol:
                continue
            pairs += 1
            if pairs > 100000:
                raise ValueError("交叉线段过多，请分图层识别。")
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
    source = dict(origins or {})
    for index, wall_cuts in enumerate(cuts):
        points = [snapped[p][1] if p in snapped else p for _, p in sorted(wall_cuts)]
        for a, b in zip(points, points[1:]):
            if a != b:
                key = min(a, b), max(a, b)
                fragments[key] = None
                if origins is not None:
                    origins.setdefault(key, set()).update(source[walls[index]])
                if len(fragments) > 30000:
                    raise ValueError("切分后的墙线过多，请分图层识别。")
    return list(fragments)


def extract_line_cycles(
    segments: list[tuple[tuple[float, float], tuple[float, float]]],
    *,
    snap_tol: float,
    door_gap_tol: float = 0.0,
    max_cycles: int = 40,
    origins=None, cycle_layers=None,
    stats_out: dict | None = None,
) -> list[list[tuple[float, float]]]:
    """Recover minimal closed room faces from disconnected CAD LINE segments via planar left-turn walk."""
    if len(segments) < 3 or len(segments) > 6000 or snap_tol <= 0:
        return []

    segments = _split_planar_segments(segments, snap_tol, origins)
    node_coords = {}
    buckets = defaultdict(list)
    edge_layers = defaultdict(set)

    def qkey(pt):
        x, y = math.floor(pt[0] / snap_tol), math.floor(pt[1] / snap_tol)
        for i in range(x-1, x+2):
            for j in range(y-1, y+2):
                for key in buckets.get((i, j), ()):
                    if _dist(node_coords[key], pt) <= snap_tol:
                        return key
        key = len(node_coords)
        buckets[x, y].append(key)
        node_coords[key] = pt
        return key

    adj = defaultdict(set)
    for a, b in segments:
        ka, kb = qkey(a), qkey(b)
        if ka == kb:
            continue
        if origins is not None:
            edge_layers[min(ka, kb), max(ka, kb)].update(origins[a, b])
        adj[ka].add(kb)
        adj[kb].add(ka)

    repairs = []
    bridged = _bridge_wall_openings(adj, node_coords, snap_tol=snap_tol, door_gap_tol=door_gap_tol, repairs=repairs)
    if stats_out is not None:
        stats_out["bridgedOpenings"] = bridged
        stats_out["inferredSegments"] = repairs

    # Iteratively prune degree-1 dangling walls/stubs
    dead = [k for k, nbrs in adj.items() if len(nbrs) < 2]
    while dead:
        k = dead.pop()
        for nb in adj.pop(k, ()):
            adj[nb].discard(k)
            if len(adj[nb]) == 1:
                dead.append(nb)

    if len(adj) < 3:
        return []

    # Sort outgoing edges around each node by polar angle
    sorted_nbrs = {}
    for u, nbrs in adj.items():
        ux, uy = node_coords[u]
        sorted_nbrs[u] = sorted(
            nbrs,
            key=lambda v: math.atan2(node_coords[v][1] - uy, node_coords[v][0] - ux),
        )

    visited_half_edges = set()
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
                    if cycle_layers is not None:
                        layers = set()
                        for i, k in enumerate(face_nodes):
                            other = face_nodes[i-1]
                            layers.update(edge_layers[min(k, other), max(k, other)])
                        cycle_layers.append(sorted(layers))
                    if len(cycles) >= max_cycles:
                        return cycles
    return cycles
