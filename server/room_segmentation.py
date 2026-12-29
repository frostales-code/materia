"""Fast CPU room segmentation & 1-click magic-wand room picker using pure Pillow + NumPy."""
from __future__ import annotations

from collections import OrderedDict, deque
from dataclasses import dataclass
from decimal import Decimal
import hashlib
import io
import math
from pathlib import Path
from threading import Lock
import time
from typing import Any
from uuid import uuid4

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps

from . import cad_geometry, drawings
from .cad_pipeline import NOISE_LAYER_PATTERNS

_MASK_CACHE_LOCK = Lock()
_MASK_CACHE: OrderedDict[tuple, "WallMaskBundle"] = OrderedDict()
_MAX_CACHE = 16


_STRENGTH_KERNELS = {"strict": 3, "normal": 7, "aggressive": 15}


@dataclass
class WallMaskBundle:
    width: int
    height: int
    bounds: dict[str, Any]
    y_up: bool
    base_wall: np.ndarray
    masks: dict[str, np.ndarray]  # strength -> uint8 (1 = wall, 0 = free space)
    analysis_id: str

    def mask_for(self, strength: str) -> np.ndarray:
        if strength not in _STRENGTH_KERNELS:
            raise ValueError("不支持的闭合强度，请选择 strict、normal 或 aggressive。")
        cached = self.masks.get(strength)
        if cached is not None:
            return cached
        with _MASK_CACHE_LOCK:
            cached = self.masks.get(strength)
            if cached is None:
                cached = _morph_close(self.base_wall, _STRENGTH_KERNELS[strength])
                self.masks[strength] = cached
            return cached


def _integral_box_mean(img_f: np.ndarray, radius: int) -> np.ndarray:
    """Fast O(W*H) 2D box mean using NumPy cumsum integral image."""
    h, w = img_f.shape
    r = max(1, radius)
    padded = np.pad(img_f, ((r, r), (r, r)), mode="edge")
    cs = np.pad(padded, ((1, 0), (1, 0)), mode="constant", constant_values=0.0)
    cs = cs.cumsum(axis=0).cumsum(axis=1)
    y0, y1 = 0, h
    x0, x1 = 0, w
    k = 2 * r + 1
    total = (
        cs[y0 + k:y1 + k, x0 + k:x1 + k]
        - cs[y0:y1, x0 + k:x1 + k]
        - cs[y0 + k:y1 + k, x0:x1]
        + cs[y0:y1, x0:x1]
    )
    return total / float(k * k)


def _morph_close(wall_mask: np.ndarray, kernel_size: int) -> np.ndarray:
    """Morphological closing (dilate then erode) on binary wall mask using Pillow C filters."""
    k = kernel_size if kernel_size % 2 == 1 else kernel_size + 1
    if k <= 1:
        return wall_mask.copy()
    im = Image.fromarray((wall_mask * 255).astype(np.uint8), mode="L")
    closed = im.filter(ImageFilter.MaxFilter(k)).filter(ImageFilter.MinFilter(k))
    return (np.asarray(closed) > 127).astype(np.uint8)


def _rasterize_dxf_walls(src_path: Path, bounds: dict[str, Any], max_dim: int) -> np.ndarray:
    """Render thin structural DXF wall lines directly onto a clean analysis canvas."""
    bw = max(float(bounds.get("width") or 1.0), 1e-6)
    bh = max(float(bounds.get("height") or 1.0), 1e-6)
    x_min = float(bounds.get("x_min") or 0.0)
    y_min = float(bounds.get("y_min") or 0.0)
    scale = min(max_dim / bw, max_dim / bh)
    w = max(64, int(round(bw * scale)))
    h = max(64, int(round(bh * scale)))

    im = Image.new("L", (w, h), 255)
    draw = ImageDraw.Draw(im)
    doc = drawings.read_dxf(src_path)
    hidden = {l.dxf.name.casefold() for l in doc.layers if l.is_off() or l.is_frozen()}

    def to_px(pt: tuple[float, float]) -> tuple[float, float]:
        px = (pt[0] - x_min) * scale
        py = (bh - (pt[1] - y_min)) * scale
        return (px, py)

    def emit_polyline(pts: list[tuple[float, float]], closed: bool) -> None:
        if len(pts) < 2:
            return
        mapped = [to_px(p) for p in pts]
        if closed:
            mapped.append(mapped[0])
        draw.line(mapped, fill=0, width=2)

    for e in doc.modelspace():
        kind = e.dxftype()
        layer = e.dxf.get("layer", "0") or "0"
        if layer.casefold() in hidden or NOISE_LAYER_PATTERNS.search(layer):
            continue
        try:
            if kind == "LINE":
                emit_polyline([(e.dxf.start.x, e.dxf.start.y), (e.dxf.end.x, e.dxf.end.y)], False)
            elif kind == "LWPOLYLINE":
                pts = [(v.x, v.y) for v in e.vertices_in_wcs()]
                emit_polyline(pts, bool(e.closed))
            elif kind == "POLYLINE" and (e.is_2d_polyline or e.is_3d_polyline):
                pts = [(v.x, v.y) for v in e.points_in_wcs()]
                emit_polyline(pts, bool(e.is_closed))
        except Exception:
            continue
    return np.asarray(im, dtype=np.uint8)


def _load_vision_font(size: int = 18) -> ImageFont.ImageFont | ImageFont.FreeTypeFont:
    """Load a CJK-capable font so Chinese DXF room labels render legibly for cloud vision."""
    repo_root = Path(__file__).resolve().parents[1]
    candidates = [
        repo_root / "client" / "public" / "fonts" / "aurora" / "NotoSansSC-local-variable.woff2",
        repo_root / "client" / "dist" / "fonts" / "aurora" / "NotoSansSC-local-variable.woff2",
        Path(r"C:\Windows\Fonts\msyh.ttc"),
        Path(r"C:\Windows\Fonts\simhei.ttf"),
        Path(r"C:\Windows\Fonts\simsun.ttc"),
        Path("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"),
        Path("/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc"),
        Path("/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc"),
        Path("/System/Library/Fonts/PingFang.ttc"),
    ]
    for path in candidates:
        if path.is_file():
            try:
                return ImageFont.truetype(str(path), size=size)
            except Exception:
                continue
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def rasterize_dxf_for_vision(src_path: Path, bounds: dict[str, Any], max_dim: int = 1536) -> bytes:
    """Render DXF geometry together with visible TEXT/MTEXT/DIMENSION annotations for cloud vision hints."""
    bw = max(float(bounds.get("width") or 1.0), 1e-6)
    bh = max(float(bounds.get("height") or 1.0), 1e-6)
    x_min = float(bounds.get("x_min") or 0.0)
    y_min = float(bounds.get("y_min") or 0.0)
    scale = min(max_dim / bw, max_dim / bh)
    w = max(128, int(round(bw * scale)))
    h = max(128, int(round(bh * scale)))

    im = Image.new("RGB", (w, h), (255, 255, 255))
    draw = ImageDraw.Draw(im)
    font = _load_vision_font(18)
    doc = drawings.read_dxf(src_path)
    hidden = {l.dxf.name.casefold() for l in doc.layers if l.is_off() or l.is_frozen()}

    def to_px(pt: tuple[float, float]) -> tuple[float, float]:
        return ((pt[0] - x_min) * scale, (bh - (pt[1] - y_min)) * scale)

    def emit_polyline(pts: list[tuple[float, float]], closed: bool) -> None:
        if len(pts) < 2:
            return
        mapped = [to_px(p) for p in pts]
        if closed:
            mapped.append(mapped[0])
        draw.line(mapped, fill=(30, 30, 30), width=2)

    def emit_entity(e: Any, depth: int = 0) -> None:
        kind = e.dxftype()
        layer = e.dxf.get("layer", "0") or "0"
        if layer.casefold() in hidden:
            return
        try:
            if kind == "LINE":
                emit_polyline([(e.dxf.start.x, e.dxf.start.y), (e.dxf.end.x, e.dxf.end.y)], False)
            elif kind == "LWPOLYLINE":
                emit_polyline([(v.x, v.y) for v in e.vertices_in_wcs()], bool(e.closed))
            elif kind == "POLYLINE" and (e.is_2d_polyline or e.is_3d_polyline):
                emit_polyline([(v.x, v.y) for v in e.points_in_wcs()], bool(e.is_closed))
            elif kind == "TEXT":
                txt = str(e.dxf.get("text", "") or "").strip()
                if txt:
                    ins = e.dxf.get("insert")
                    if ins is not None:
                        px, py = to_px((float(ins.x), float(ins.y)))
                        draw.text((px, py), txt[:120], fill=(10, 40, 140), font=font)
            elif kind == "MTEXT":
                txt = (e.plain_text() if hasattr(e, "plain_text") else str(e.dxf.get("text", "") or "")).strip()
                if txt:
                    ins = e.dxf.get("insert")
                    if ins is not None:
                        px, py = to_px((float(ins.x), float(ins.y)))
                        draw.text((px, py), txt[:120], fill=(10, 40, 140), font=font)
            elif kind == "DIMENSION":
                txt = str(e.dxf.get("text", "") or "").strip()
                if not txt or txt == "<>":
                    try:
                        meas = e.get_measurement()
                        if isinstance(meas, (int, float)) and meas > 0:
                            txt = f"{meas:.2f}".rstrip("0").rstrip(".")
                    except Exception:
                        txt = ""
                if txt:
                    pt = e.dxf.get("text_midpoint") or e.dxf.get("defpoint")
                    if pt is not None:
                        px, py = to_px((float(pt.x), float(pt.y)))
                        draw.text((px, py), txt[:80], fill=(150, 30, 30), font=font)
            elif kind == "INSERT" and depth < 2:
                for sub in e.virtual_entities():
                    emit_entity(sub, depth + 1)
        except Exception:
            return

    for entity in doc.modelspace():
        emit_entity(entity, 0)

    buf = io.BytesIO()
    im.save(buf, format="PNG")
    return buf.getvalue()


def _load_grayscale(src_path: Path, fmt: str, bounds: dict[str, Any], page_index: int, max_dim: int) -> np.ndarray:
    if fmt == "dxf":
        return _rasterize_dxf_walls(src_path, bounds, max_dim)
    if fmt == "pdf":
        raw_png = drawings.render_pdf_page(src_path, page_index + 1)
        im = Image.open(io.BytesIO(raw_png)).convert("L")
    else:
        with Image.open(src_path) as raw_im:
            im = ImageOps.exif_transpose(raw_im).convert("L")
    if max(im.width, im.height) > max_dim:
        im.thumbnail((max_dim, max_dim), Image.Resampling.BILINEAR)
    return np.asarray(im, dtype=np.uint8)


def build_wall_mask(
    src_path: Path,
    fmt: str,
    bounds: dict[str, Any],
    page_index: int = 0,
    max_dim: int = 1024,
) -> WallMaskBundle:
    """Build or fetch cached multi-strength binary wall masks for fast room picking."""
    st = src_path.stat()
    key = (str(src_path), st.st_mtime_ns, st.st_size, fmt, page_index, max_dim)
    with _MASK_CACHE_LOCK:
        hit = _MASK_CACHE.get(key)
        if hit is not None:
            _MASK_CACHE.move_to_end(key)
            return hit

    gray = _load_grayscale(src_path, fmt, bounds, page_index, max_dim)
    h, w = gray.shape
    # Support dark-background floorplans automatically
    bg_median = float(np.median(gray))
    if bg_median < 110.0:
        gray = (255 - gray).astype(np.uint8)

    gray_f = gray.astype(np.float32)
    local_mean = _integral_box_mean(gray_f, radius=12)
    # Dark strokes relative to local neighborhood OR definitively dark ink
    base_wall = ((gray_f < (local_mean - 16.0)) | (gray < 145)).astype(np.uint8)

    # Precompute normal upfront; strict/aggressive computed lazily on demand
    sig = hashlib.sha256(f"{src_path}:{st.st_mtime_ns}:{page_index}:{w}x{h}".encode()).hexdigest()[:16]
    bundle = WallMaskBundle(
        width=w,
        height=h,
        bounds=dict(bounds),
        y_up=(bounds.get("coordinate_system") == "source_xy_y_up"),
        base_wall=base_wall,
        masks={"normal": _morph_close(base_wall, _STRENGTH_KERNELS["normal"])},
        analysis_id=f"seg-{sig}",
    )
    with _MASK_CACHE_LOCK:
        _MASK_CACHE[key] = bundle
        if len(_MASK_CACHE) > _MAX_CACHE:
            _MASK_CACHE.popitem(last=False)
    return bundle


def _source_to_pixel(bundle: WallMaskBundle, pt: tuple[float, float]) -> tuple[int, int]:
    bw = max(float(bundle.bounds.get("width") or 1.0), 1e-6)
    bh = max(float(bundle.bounds.get("height") or 1.0), 1e-6)
    x_min = float(bundle.bounds.get("x_min") or 0.0)
    y_min = float(bundle.bounds.get("y_min") or 0.0)
    nx = (pt[0] - x_min) / bw
    ny = (1.0 - (pt[1] - y_min) / bh) if bundle.y_up else ((pt[1] - y_min) / bh)
    px = max(0, min(bundle.width - 1, int(round(nx * (bundle.width - 1)))))
    py = max(0, min(bundle.height - 1, int(round(ny * (bundle.height - 1)))))
    return px, py


def _pixel_to_source(bundle: WallMaskBundle, px: float, py: float) -> tuple[float, float]:
    bw = float(bundle.bounds.get("width") or 1.0)
    bh = float(bundle.bounds.get("height") or 1.0)
    x_min = float(bundle.bounds.get("x_min") or 0.0)
    y_min = float(bundle.bounds.get("y_min") or 0.0)
    nx = px / max(1, bundle.width - 1)
    ny = py / max(1, bundle.height - 1)
    sx = x_min + nx * bw
    sy = (y_min + (1.0 - ny) * bh) if bundle.y_up else (y_min + ny * bh)
    return (round(sx, 4), round(sy, 4))


def _scanline_flood_fill(free: np.ndarray, sx: int, sy: int) -> tuple[np.ndarray, int, bool]:
    """C-vectorized NumPy row-span flood fill (~12-18 ms on 1024x1024, zero Python pixel loops)."""
    h, w = free.shape
    filled = np.zeros((h, w), dtype=np.uint8)
    if not free[sy, sx]:
        return filled, 0, False

    row_walls: dict[int, np.ndarray] = {}
    q: deque[tuple[int, int]] = deque([(sy, sx)])
    area = 0
    touches_border = False

    while q:
        y, x = q.popleft()
        if filled[y, x] or not free[y, x]:
            continue
        ws = row_walls.get(y)
        if ws is None:
            ws = np.flatnonzero(free[y] == 0)
            row_walls[y] = ws
        idx = int(np.searchsorted(ws, x))
        left = int(ws[idx - 1]) + 1 if idx > 0 else 0
        right = int(ws[idx]) - 1 if idx < len(ws) else w - 1

        filled[y, left:right + 1] = 1
        area += right - left + 1
        if y == 0 or y == h - 1 or left == 0 or right == w - 1:
            touches_border = True

        for ny in (y - 1, y + 1):
            if 0 <= ny < h:
                seg = free[ny, left:right + 1] & (filled[ny, left:right + 1] == 0)
                if seg.any():
                    d = np.diff(seg.astype(np.int8), prepend=0)
                    for off in np.flatnonzero(d == 1):
                        q.append((ny, left + int(off)))

    return filled, area, touches_border


def _rasterize_polygon(bundle: WallMaskBundle, ring: list[tuple[float, float]]) -> np.ndarray:
    """Rasterize a single adopted simple polygon (filled solid, matching how billing measures it)."""
    img = Image.new("L", (bundle.width, bundle.height), 0)
    if ring and len(ring) >= 4:
        px_pts = [_source_to_pixel(bundle, (float(p[0]), float(p[1]))) for p in ring]
        ImageDraw.Draw(img).polygon(px_pts, fill=1)
    return np.array(img, dtype=np.uint8, copy=True)


def _zone_centroids(
    existing_zones: list[dict[str, Any]] = (),
    draft_zone_rings: list[list[tuple[float, float]]] = (),
) -> list[tuple[float, float]]:
    centroids: list[tuple[float, float]] = []
    for z in existing_zones:
        pts = z.get("points")
        if pts and len(pts) >= 4:
            centroids.append(cad_geometry.polygon_centroid([(float(p[0]), float(p[1])) for p in pts]))
    for ring in draft_zone_rings:
        if ring and len(ring) >= 4:
            centroids.append(cad_geometry.polygon_centroid([(float(p[0]), float(p[1])) for p in ring]))
    return centroids


def _rasterize_zones_mask(
    bundle: WallMaskBundle,
    existing_zones: list[dict[str, Any]] = (),
    draft_zone_rings: list[list[tuple[float, float]]] = (),
) -> np.ndarray:
    """Rasterize saved & unsaved draft zone polygons into a binary pixel mask for fast overlap checks."""
    img = Image.new("L", (bundle.width, bundle.height), 0)
    draw = ImageDraw.Draw(img)
    for z in existing_zones:
        pts = z.get("points")
        if pts and len(pts) >= 4:
            px_pts = [_source_to_pixel(bundle, (float(p[0]), float(p[1]))) for p in pts]
            draw.polygon(px_pts, fill=1)
    for ring in draft_zone_rings:
        if ring and len(ring) >= 4:
            px_pts = [_source_to_pixel(bundle, (float(p[0]), float(p[1]))) for p in ring]
            draw.polygon(px_pts, fill=1)
    return np.array(img, dtype=np.uint8, copy=True)


def _trace_outer_contour(region: np.ndarray) -> list[tuple[float, float]]:
    """Trace outer closed boundary of a binary region mask via 8-connected Moore-neighbor walk."""
    ys, xs = np.nonzero(region)
    if len(ys) == 0:
        return []
    # Crop to bounding box padded by 1px for speed & boundary safety
    y0, y1 = int(ys.min()), int(ys.max())
    x0, x1 = int(xs.min()), int(xs.max())
    sub = np.pad(region[y0:y1 + 1, x0:x1 + 1], ((1, 1), (1, 1)), mode="constant", constant_values=0)
    # First foreground pixel in top-left scan order
    row1 = np.flatnonzero(sub[1])
    if len(row1) == 0:
        return []
    start_y, start_x = 1, int(row1[0])

    # Clockwise 8-neighborhood starting from West (index 0)
    dirs = [(0, -1), (-1, -1), (-1, 0), (-1, 1), (0, 1), (1, 1), (1, 0), (1, -1)]
    contour: list[tuple[float, float]] = [(float(start_x - 1 + x0), float(start_y - 1 + y0))]
    cy, cx = start_y, start_x
    back_dir = 0  # came from West (empty)
    max_steps = int(sub.shape[0] + sub.shape[1]) * 12

    for _ in range(max_steps):
        found = False
        for step in range(8):
            idx = (back_dir + step) % 8
            dy, dx = dirs[idx]
            ny, nx = cy + dy, cx + dx
            if sub[ny, nx]:
                cy, cx = ny, nx
                back_dir = (idx + 5) % 8  # backtrack to previous empty neighbor
                found = True
                break
        if not found:
            break
        if cy == start_y and cx == start_x and len(contour) > 2:
            break
        contour.append((float(cx - 1 + x0), float(cy - 1 + y0)))

    return contour


def _rdp(pts: list[tuple[float, float]], eps: float) -> list[tuple[float, float]]:
    """Iterative Ramer-Douglas-Peucker simplification."""
    if len(pts) <= 3:
        return pts
    keep = np.zeros(len(pts), dtype=np.bool_)
    keep[0] = True
    keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        s, e = stack.pop()
        if e - s <= 1:
            continue
        ax, ay = pts[s]
        bx, by = pts[e]
        dx, dy = bx - ax, by - ay
        denom = math.hypot(dx, dy)
        best_i = -1
        best_d = -1.0
        for i in range(s + 1, e):
            px, py = pts[i]
            if denom <= 1e-9:
                d = math.hypot(px - ax, py - ay)
            else:
                d = abs(dy * px - dx * py + bx * ay - by * ax) / denom
            if d > best_d:
                best_d = d
                best_i = i
        if best_d > eps and best_i != -1:
            keep[best_i] = True
            stack.append((s, best_i))
            stack.append((best_i, e))
    return [pts[i] for i in range(len(pts)) if keep[i]]


def _simplify_closed_ring(pts: list[tuple[float, float]], max_vertices: int = 54) -> list[tuple[float, float]]:
    if len(pts) < 3:
        return []
    perim = sum(math.hypot(pts[(i + 1) % len(pts)][0] - pts[i][0], pts[(i + 1) % len(pts)][1] - pts[i][1]) for i in range(len(pts)))
    # Split closed loop at farthest pair of vertices for symmetric RDP
    p0 = pts[0]
    far_idx = max(range(1, len(pts)), key=lambda i: (pts[i][0] - p0[0]) ** 2 + (pts[i][1] - p0[1]) ** 2)
    eps = max(1.6, perim * 0.0045)
    for _ in range(6):
        part1 = _rdp(pts[:far_idx + 1], eps)
        part2 = _rdp(pts[far_idx:] + [pts[0]], eps)
        ring = part1[:-1] + part2[:-1]
        if len(ring) <= max_vertices:
            break
        eps *= 1.45
    if len(ring) < 3:
        return []
    # Gentle orthogonal alignment for nearly horizontal/vertical wall edges (<= 2.5 deg)
    aligned = [list(p) for p in ring]
    n = len(aligned)
    for i in range(n):
        a = aligned[i]
        b = aligned[(i + 1) % n]
        dx, dy = b[0] - a[0], b[1] - a[1]
        length = math.hypot(dx, dy)
        if length < 6.0:
            continue
        ang = abs(math.degrees(math.atan2(dy, dx))) % 180.0
        if ang < 2.5 or ang > 177.5:
            mid_y = (a[1] + b[1]) * 0.5
            a[1] = b[1] = mid_y
        elif abs(ang - 90.0) < 2.5:
            mid_x = (a[0] + b[0]) * 0.5
            a[0] = b[0] = mid_x
    return [(p[0], p[1]) for p in aligned]


def _box_iou(poly_a: list[tuple[float, float]], poly_b: list[tuple[float, float]]) -> float:
    ax0, ay0, ax1, ay1 = cad_geometry.bounds_of(poly_a)
    bx0, by0, bx1, by1 = cad_geometry.bounds_of(poly_b)
    ix0, iy0 = max(ax0, bx0), max(ay0, by0)
    ix1, iy1 = min(ax1, bx1), min(ay1, by1)
    if ix1 <= ix0 or iy1 <= iy0:
        return 0.0
    inter = (ix1 - ix0) * (iy1 - iy0)
    area_a = max((ax1 - ax0) * (ay1 - ay0), 1e-9)
    area_b = max((bx1 - bx0) * (by1 - by0), 1e-9)
    return inter / min(area_a, area_b)


def pick_room(
    bundle: WallMaskBundle,
    source_pt: tuple[float, float],
    *,
    strength: str = "normal",
    manual_seals: list[tuple[tuple[float, float], tuple[float, float]]] = (),
    existing_zones: list[dict[str, Any]] = (),
    draft_zone_rings: list[list[tuple[float, float]]] = (),
    scale_factor: float | None = None,
    scale_confirmed: bool = False,
    t0_override: float | None = None,
) -> dict[str, Any]:
    """1-click magic-wand room picker at source drawing coordinates."""
    t0 = t0_override if t0_override is not None else time.perf_counter()
    wall = bundle.mask_for(strength)
    if manual_seals:
        wall = wall.copy()
        im = Image.fromarray((wall * 255).astype(np.uint8), mode="L")
        draw = ImageDraw.Draw(im)
        for p1, p2 in manual_seals:
            draw.line([_source_to_pixel(bundle, p1), _source_to_pixel(bundle, p2)], fill=255, width=4)
        wall = (np.asarray(im) > 127).astype(np.uint8)

    free = (wall == 0).astype(np.uint8)
    sx, sy = _source_to_pixel(bundle, source_pt)
    if not free[sy, sx]:
        # Search small 6px spiral for nearest interior pixel
        found = False
        for r in range(1, 7):
            for dy in range(-r, r + 1):
                for dx in range(-r, r + 1):
                    ny, nx = sy + dy, sx + dx
                    if 0 <= ny < bundle.height and 0 <= nx < bundle.width and free[ny, nx]:
                        sx, sy = nx, ny
                        found = True
                        break
                if found:
                    break
            if found:
                break
        if not found:
            raise ValueError("点击位置落在墙体线上，请点击房间内部空白区域。")

    filled, area_px, touches_border = _scanline_flood_fill(free, sx, sy)
    total_px = bundle.width * bundle.height
    if area_px < 64:
        raise ValueError("点击区域过小（疑似缝隙或标注内框），请点击房间内部。")

    warnings: list[str] = []
    requires_review = False
    area_ratio = area_px / max(1, total_px)
    if touches_border or area_ratio > 0.72:
        requires_review = True
        warnings.append("区域疑似通过未封闭缺口泄漏到图外，请切换【强力闭合】或画一条【封口线】后再点选。")

    raw_px_ring = _trace_outer_contour(filled)
    simplified_px = _simplify_closed_ring(raw_px_ring, max_vertices=54)
    if len(simplified_px) < 3:
        raise ValueError("无法从该区域提取有效闭合轮廓，请切换闭合强度或手动描区。")

    src_pts = [_pixel_to_source(bundle, p[0], p[1]) for p in simplified_px]
    src_pts.append(src_pts[0])
    cleaned = cad_geometry.clean_polygon(src_pts, merge_tol=1e-4, close_tol=1e-3, simplify_sin=1e-6)
    if not cleaned:
        raise ValueError("识别边界存在自交或退化，请使用【封口线】修正或手动描区。")

    # Exact rasterized polygon overlap & nesting check against saved zones & unsaved draft zones
    if existing_zones or draft_zone_rings:
        occ_mask = _rasterize_zones_mask(bundle, existing_zones, draft_zone_rings)
        cand_mask = _rasterize_polygon(bundle, cleaned)
        cand_px = max(1, int(cand_mask.sum()))
        overlap_ratio = float((cand_mask & occ_mask).sum()) / cand_px
        encloses_existing = any(
            cad_geometry.point_in_polygon(cx, cy, cleaned)
            for cx, cy in _zone_centroids(existing_zones, draft_zone_rings)
        )
        if overlap_ratio >= 0.03 or encloses_existing:
            requires_review = True
            warnings.append("与已有或未保存分区存在重叠或嵌套，请确认是否采纳以避免重复计量。")

    area_raw = cad_geometry._signed_area(cleaned[:-1])
    area_m2: str | None = None
    if scale_factor and scale_factor > 0:
        area_val = Decimal(str(area_raw)) * Decimal(str(scale_factor)) * Decimal(str(scale_factor))
        area_m2 = f"{area_val:.2f}"

    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    confidence = 0.45 if requires_review else (0.92 if strength == "normal" else 0.86)
    return {
        "candidate_id": "pick-" + uuid4().hex[:10],
        "analysis_id": bundle.analysis_id,
        "points": [[p[0], p[1]] for p in cleaned],
        "vertex_count": len(cleaned) - 1,
        "area_raw": round(area_raw, 4),
        "area_m2": area_m2,
        "scale_confirmed": bool(scale_confirmed),
        "confidence": confidence,
        "requires_review": requires_review,
        "touches_border": touches_border,
        "warnings": warnings,
        "elapsed_ms": elapsed_ms,
    }


def auto_detect_rooms(
    bundle: WallMaskBundle,
    *,
    strength: str = "normal",
    max_rooms: int = 24,
    existing_zones: list[dict[str, Any]] = (),
    draft_zone_rings: list[list[tuple[float, float]]] = (),
    scale_factor: float | None = None,
    scale_confirmed: bool = False,
) -> list[dict[str, Any]]:
    """Batch-detect interior closed rooms on raster/PDF/unclosed DXF floorplans."""
    free = (bundle.mask_for(strength) == 0).astype(np.uint8)
    visited = np.zeros_like(free)
    occupied = _rasterize_zones_mask(bundle, existing_zones, draft_zone_rings)
    known_centroids = _zone_centroids(existing_zones, draft_zone_rings)
    total_px = bundle.width * bundle.height
    min_px = max(120, int(total_px * 0.0035))
    max_px = int(total_px * 0.48)
    step = max(8, min(bundle.width, bundle.height) // 48)
    results: list[dict[str, Any]] = []

    for y in range(step, bundle.height - step, step):
        for x in range(step, bundle.width - step, step):
            if not free[y, x] or visited[y, x]:
                continue
            filled, area_px, touches_border = _scanline_flood_fill(free, x, y)
            visited |= filled
            if touches_border or area_px < min_px or area_px > max_px:
                continue
            raw_px_ring = _trace_outer_contour(filled)
            simplified_px = _simplify_closed_ring(raw_px_ring, max_vertices=54)
            if len(simplified_px) < 3:
                continue
            src_pts = [_pixel_to_source(bundle, p[0], p[1]) for p in simplified_px]
            src_pts.append(src_pts[0])
            cleaned = cad_geometry.clean_polygon(src_pts, merge_tol=1e-4, close_tol=1e-3, simplify_sin=1e-6)
            if not cleaned:
                continue
            # Rasterize the adopted simple polygon (solid, without holes) to catch nested double billing!
            cand_mask = _rasterize_polygon(bundle, cleaned)
            cand_px = max(1, int(cand_mask.sum()))
            overlap_ratio = float((cand_mask & occupied).sum()) / cand_px
            encloses_known = any(cad_geometry.point_in_polygon(cx, cy, cleaned) for cx, cy in known_centroids)
            if overlap_ratio >= 0.15 or encloses_known:
                continue
            req_review = overlap_ratio >= 0.03
            warns = ["与现有分区边界轻微重叠，请核对后再采纳。"] if req_review else []
            occupied |= cand_mask
            known_centroids.append(cad_geometry.polygon_centroid(cleaned))
            area_raw = cad_geometry._signed_area(cleaned[:-1])
            area_m2 = (
                f"{(Decimal(str(area_raw)) * Decimal(str(scale_factor)) * Decimal(str(scale_factor))):.2f}"
                if scale_factor and scale_factor > 0
                else None
            )
            results.append({
                "candidate_id": "auto-" + uuid4().hex[:10],
                "points": [[p[0], p[1]] for p in cleaned],
                "vertex_count": len(cleaned) - 1,
                "area_raw": round(area_raw, 4),
                "area_m2": area_m2,
                "scale_confirmed": bool(scale_confirmed),
                "confidence": 0.62 if req_review else 0.88,
                "requires_review": req_review,
                "touches_border": False,
                "warnings": warns,
            })
            if len(results) >= max_rooms:
                break
        if len(results) >= max_rooms:
            break

    results.sort(key=lambda r: -r["area_raw"])
    for idx, r in enumerate(results, 1):
        r["name"] = f"识别房间 {idx:02d}"
    return results
