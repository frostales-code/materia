"""Conservative drawing import: closed vectors are candidates, never rooms."""
from decimal import Decimal, InvalidOperation, localcontext
from io import BytesIO
from pathlib import Path
import math
import threading
import io
import re


MAX_FILE = 20 * 1024 * 1024
MAX_POINTS = 5000
MAX_REGIONS = 1000
MAX_RENDER_ENTITIES = 50000
MAX_RENDER_POINTS = 2000000
MAX_SVG_BYTES = 20 * 1024 * 1024
MAX_RASTER_PIXELS = 16000000
MAX_RASTER_SIDE = 8000
# PDFium's documented API is not thread-safe; FastAPI serves sync endpoints in
# a thread pool. Keep all PDFium handles/bitmaps within this process-wide lock.
_PDF_RENDER_LOCK = threading.Lock()
UNIT_CODES = {1: ("inch", "0.0254"), 2: ("ft", "0.3048"), 4: ("mm", "0.001"), 5: ("cm", "0.01"), 6: ("m", "1"), 7: ("km", "1000"), 14: ("dm", "0.1")}


def dwg_conversion_status():
    """Read only known tool locations. Presence never establishes a license."""
    import shutil
    tools = ("ODAFileConverter", "TeighaFileConverter", "dwg2dxf", "dwgread", "dwgconvert", "accoreconsole", "acad")
    found = [{"name": name, "path": str(path), "kind": "cli"} for name in tools if (path := shutil.which(name))]
    applications = Path("/Applications")
    if applications.is_dir():
        for path in applications.iterdir():
            if any(name in path.name.casefold().replace(" ", "") for name in ("odafileconverter", "teighafileconverter", "autocad")):
                found.append({"name": path.name, "path": str(path), "kind": "application"})
    return {"supported": False, "status": "converter_present_unconfigured" if found else "converter_missing",
            "converter_configured": False, "license_verified": False, "detected": found,
            "checked_scope": "PATH 中已知 CAD 命令与 /Applications 顶层应用名称；未扫描用户目录或验证许可。",
            "notice": "检测到 CAD 工具，但未验证许可或配置转换流程；当前仍不支持 DWG。" if found else "未检测到已配置的 DWG 转换器；当前仅保留 DWG 原件，请从原软件导出 DXF。"}


def export_hatch_dxf(path, zones, *, mode, source_format, page_bounds, metadata):
    """Copy DXF modelspace or produce an explicitly separate PDF-page overlay.

    The caller supplies live verified regions. Source documents are never changed,
    and neither CAD scripts nor external references are loaded/executed.
    """
    import ezdxf
    from ezdxf.colors import rgb2int
    if mode not in {"source_copy", "overlay"}:
        raise ValueError("导出模式必须是 source_copy 或 overlay")
    path = _check_path(path)
    if source_format not in {"dxf", "pdf"} or path.suffix.lower() != "." + source_format:
        raise ValueError("仅支持基于 DXF 或 PDF 原件导出 DXF 叠加；不生成原 DWG")
    if not zones or len(zones) > MAX_REGIONS or sum(len(zone["points"]) for zone in zones) > MAX_RENDER_POINTS:
        raise ValueError("没有有效确认区域，或区域/顶点超过安全导出限制")
    if mode == "source_copy":
        if source_format != "dxf":
            raise ValueError("PDF 只能导出独立 DXF 区域叠加，不能复制为原 CAD 图")
        document = read_dxf(path)
        if len(document.entitydb) > MAX_RENDER_ENTITIES:
            raise ValueError("原 DXF 实体超过安全导出限制")
        if document.dxfversion < "AC1018":
            raise ValueError("原 DXF 版本低于 R2004，彩色填充请导出独立 overlay 或在原软件另存较新 DXF")
    else:
        document = ezdxf.new("R2010")
        if source_format == "dxf":
            source = read_dxf(path)
            document.header["$INSUNITS"] = int(source.header.get("$INSUNITS", 0))
        else:
            # PDF source points remain page units, not a fabricated CAD scale.
            document.header["$INSUNITS"] = 0
    suffix = re.sub("[^a-zA-Z0-9]", "", metadata["workbench_id"])[:8]
    prefix = f"MATYAN_{suffix}_R{metadata['workbench_revision']}_D{metadata['drawing_revision']}_P{metadata['page']}"
    serial = 1
    original_prefix = prefix
    while any(name.casefold().startswith(prefix.casefold() + "_") for name in document.layers.entries):
        prefix = f"{original_prefix}_{serial}"
        serial += 1
    layers = {kind: prefix + "_" + kind.upper() for kind in ("boundary", "hatch", "text")}
    for name in layers.values():
        document.layers.new(name)
    appid = "MATYAN_OVERLAY"
    if appid not in document.appids:
        document.appids.new(appid)
    model = document.modelspace()
    exported = []
    for zone in zones:
        geometry_area(zone["points"], "1")
        if source_format == "pdf":
            points = [(float(x) - page_bounds["x_min"], page_bounds["height"] - (float(y) - page_bounds["y_min"])) for x, y in zone["points"][:-1]]
        else:
            points = [(float(x), float(y)) for x, y in zone["points"][:-1]]
        color = zone.get("hatch_color", "#6F8FA6")
        pattern = zone.get("hatch_pattern", "solid")
        if not re.fullmatch(r"#[0-9a-fA-F]{6}", color) or pattern not in {"solid", "diagonal", "cross", "dots"}:
            raise ValueError("填充颜色或图案无效")
        rgb = tuple(int(color[index:index + 2], 16) for index in (1, 3, 5))
        common = {"true_color": rgb2int(rgb)}
        boundary = model.add_lwpolyline(points, close=True, dxfattribs={"layer": layers["boundary"], **common})
        hatch = model.add_hatch(dxfattribs={"layer": layers["hatch"], **common})
        hatch.transparency = 0.55
        if pattern == "solid":
            hatch.set_solid_fill(rgb=rgb)
        else:
            xs, ys = zip(*points)
            spacing = max(max(max(xs) - min(xs), max(ys) - min(ys)) * 0.04, 0.001)
            definitions = {
                "diagonal": [(45, (0, 0), (0, spacing), [])],
                "cross": [(45, (0, 0), (0, spacing), []), (135, (0, 0), (0, spacing), [])],
                "dots": [(0, (0, 0), (spacing / 2, spacing), [0, -spacing])],
            }
            hatch.set_pattern_fill("MATYAN_" + pattern.upper(), pattern_type=0, definition=definitions[pattern])
        hatch.paths.add_polyline_path(points, is_closed=True)
        xs, ys = zip(*points)
        text_height = max(max(max(xs) - min(xs), max(ys) - min(ys)) * 0.025, 0.001)
        label = f"{zone['finish_code']} | {zone['name']} | {zone.get('material_name') or '待选材料'}"
        label = " ".join(label.split())[:240]
        text = model.add_text(label, dxfattribs={"layer": layers["text"], "height": text_height,
                                             "insert": points[0], "true_color": rgb2int(rgb)})
        identity = [(1000, "workbench:" + metadata["workbench_id"]), (1071, metadata["workbench_revision"]),
                    (1000, "drawing:" + metadata["drawing_id"]), (1071, metadata["drawing_revision"]),
                    (1000, "zone:" + zone["id"][:160]), (1000, "material:" + str(zone.get("material_id") or "")),
                    (1071, int(zone.get("material_revision") or 0))]
        for entity in (boundary, hatch, text):
            entity.set_xdata(appid, identity)
        exported.append({"zone_id": zone["id"], "boundary_handle": boundary.dxf.handle,
                         "hatch_handle": hatch.dxf.handle, "text_handle": text.dxf.handle})
    # File metadata is versioned and carries provenance independent of filename.
    for key, value in metadata.items():
        if key not in {"warnings", "zones"}:
            document.ezdxf_metadata()["MATYAN_" + key.upper()] = str(value)[:240]
    output = io.StringIO()
    document.write(output)
    raw = output.getvalue().encode(document.output_encoding, errors="dxfreplace")
    if len(raw) > MAX_SVG_BYTES:
        raise ValueError("DXF 叠加导出超过 20 MB 安全限制")
    return raw, layers, exported


def _decimal(value, field):
    if isinstance(value, bool):
        raise ValueError(f"{field}: 非法数值")
    if len(str(value)) > 256:
        raise ValueError(f"{field}: 数值长度超过本地限制")
    try:
        result = Decimal(str(value))
    except (ValueError, TypeError, InvalidOperation):
        raise ValueError(f"{field}: 非法数值") from None
    if not result.is_finite() or abs(result) > Decimal("1e12") or abs(result.adjusted()) > 100:
        raise ValueError(f"{field}: 必须为有限且在坐标限制内的数值")
    return result


def _cross(a, b, c):
    return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])


def _on_segment(a, b, c):
    return _cross(a, b, c) == 0 and min(a[0], b[0]) <= c[0] <= max(a[0], b[0]) and min(a[1], b[1]) <= c[1] <= max(a[1], b[1])


def _intersects(a, b, c, d):
    x1, x2, x3, x4 = _cross(a, b, c), _cross(a, b, d), _cross(c, d, a), _cross(c, d, b)
    return (x1 * x2 < 0 and x3 * x4 < 0) or any((cross == 0 and _on_segment(start, end, point)) for cross, start, end, point in ((x1, a, b, c), (x2, a, b, d), (x3, c, d, a), (x4, c, d, b)))


def geometry_area(points, scale_factor):
    """Area in m²; callers must supply a confirmed meters-per-source-unit scale."""
    if not isinstance(points, (list, tuple)) or len(points) < 4 or len(points) > MAX_POINTS:
        raise ValueError("区域必须包含 3 至 4999 个顶点并重复首点闭合")
    with localcontext() as context:
        context.prec = 128
        coords = []
        for point in points:
            if not isinstance(point, (list, tuple)) or len(point) != 2:
                raise ValueError("顶点必须为 [x,y]")
            coords.append((_decimal(point[0], "x"), _decimal(point[1], "y")))
        if coords[0] != coords[-1]:
            raise ValueError("区域边界未闭合")
        if len(set(coords[:-1])) != len(coords) - 1:
            raise ValueError("区域含重复顶点或零长度边")
        scale = _decimal(scale_factor, "scale_factor")
        if scale <= 0:
            raise ValueError("比例必须大于零")
        edges = list(zip(coords[:-1], coords[1:]))
        for i, (a, b) in enumerate(edges):
            for j in range(i + 1, len(edges)):
                c, d = edges[j]
                if j == i + 1 or (i == 0 and j == len(edges) - 1):
                    # Adjacent edges may share one endpoint but may not backtrack.
                    if j == i + 1 and _cross(a, b, d) == 0 and (b[0] - a[0]) * (d[0] - b[0]) + (b[1] - a[1]) * (d[1] - b[1]) < 0:
                        raise ValueError("区域含重叠或回折边")
                    if i == 0 and j == len(edges) - 1 and _cross(c, d, b) == 0 and (d[0] - c[0]) * (b[0] - d[0]) + (d[1] - c[1]) * (b[1] - d[1]) < 0:
                        raise ValueError("区域含重叠或回折边")
                    continue
                if _intersects(a, b, c, d):
                    raise ValueError("区域边界自交或相互接触")
        double = sum((_cross(coords[0], a, b) for a, b in edges), Decimal(0))
        if double == 0:
            raise ValueError("区域面积为零")
        result = abs(double) / 2 * scale * scale
        return format(result, "f")


def _candidate(points, serial, page=1, name=None):
    points = [[float(p[0]), float(p[1])] for p in points]
    if points and points[0] != points[-1]:
        points.append(points[0][:])
    geometry_area(points, "1")
    return {"id": f"candidate-{serial}", "name": name or f"候选闭合区域 {serial}", "page": page, "points": points, "area": None, "confirmed": False}


def _check_path(path):
    path = Path(path)
    if not path.is_file():
        raise ValueError("图纸文件不存在")
    if not path.stat().st_size:
        raise ValueError("底图文件为空")
    if path.stat().st_size > MAX_FILE:
        raise ValueError("图纸超过 20 MB 本地解析限制")
    return path


def parse_drawing(path: Path):
    path = _check_path(path)
    suffix = path.suffix.lower()
    result = {"format": suffix.lstrip("."), "pages": [], "unit": "unknown", "scale_factor": None, "scale_confirmed": False, "regions": [], "warnings": []}
    if suffix == ".dwg":
        result["warnings"] = ["DWG 原件已保留；未配置合规转换器，当前不支持解析。请在原软件导出包含所需参照的 DXF。"]
        result["unsupported"] = True
        return result
    if suffix == ".pdf":
        return _parse_pdf(path, result)
    if suffix == ".dxf":
        return _parse_dxf(path, result)
    raise ValueError("仅支持 PDF、DXF；DWG 仅保留原件")


def _parse_pdf(path, result):
    import pdfplumber
    result["unit"] = "pt"
    result["warnings"].append("PDF 比例未知；须先校准，再逐个确认区域。闭合图框、家具和房间均可能形成候选。")
    try:
        with pdfplumber.open(path) as pdf:
            if len(pdf.pages) > 100:
                raise ValueError("PDF 超过 100 页解析限制")
            for page_number, page in enumerate(pdf.pages, 1):
                if not math.isfinite(float(page.width)) or not math.isfinite(float(page.height)) or page.width <= 0 or page.height <= 0:
                    raise ValueError("PDF 页尺寸无效")
                result["pages"].append({"page": page_number, "width": float(page.width), "height": float(page.height)})
                if page.images:
                    result["warnings"].append(f"第 {page_number} 页包含栅格图像；未做扫描识别，可人工描区。")
                if len(result["regions"]) >= MAX_REGIONS:
                    continue
                vectors = []
                for rect in page.rects:
                    x0, x1, top, bottom = rect["x0"], rect["x1"], rect["top"], rect["bottom"]
                    vectors.append([[x0, top], [x1, top], [x1, bottom], [x0, bottom], [x0, top]])
                for curve in page.curves:
                    path_ops = curve.get("path", [])
                    if any(op[0] in {"c", "v", "y"} for op in path_ops):
                        result["warnings"].append(f"第 {page_number} 页曲线未转换成面积区域。")
                        continue
                    points = curve.get("pts", [])
                    if len(points) >= 3 and (points[0] == points[-1] or any(op[0] == "h" for op in path_ops)):
                        vectors.append(points)
                seen = set()
                for points in vectors:
                    signature = tuple(tuple(p) for p in points)
                    if signature in seen:
                        continue
                    seen.add(signature)
                    try:
                        region = _candidate(points, len(result["regions"]) + 1, page_number)
                    except ValueError:
                        result["warnings"].append(f"第 {page_number} 页无效或自交闭合线已跳过。")
                        continue
                    result["regions"].append(region)
                    if len(result["regions"]) >= MAX_REGIONS:
                        result["warnings"].append("候选区域达到 1000 个限制，剩余矢量未提取；页面元数据仍保留。")
                        break
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError(f"PDF 解析失败: {type(exc).__name__}") from None
    if not result["regions"]:
        result["warnings"].append("未提取到可靠闭合矢量候选；可人工描区，未推断材料、墙高或房间。")
    result["warnings"] = list(dict.fromkeys(result["warnings"]))
    return result


def read_dxf(path):
    """Legacy exporters sometimes use the GBK alias instead of ANSI_936."""
    import ezdxf
    with Path(path).open("rb") as stream:
        header = stream.read(65536)
    version = re.search(rb"\$ACADVER\s+1\s+AC(\d{4})", header)
    legacy = version and int(version[1]) < 1021
    gbk = re.search(rb"\$DWGCODEPAGE\s+3\s+(?:GBK|CP936|ANSI_936)\s", header, re.I)
    return ezdxf.readfile(path, encoding="gbk" if legacy and gbk else None)


def _parse_dxf(path, result):
    try:
        document = read_dxf(path)
        unit_code = int(document.header.get("$INSUNITS", 0))
        declared = UNIT_CODES.get(unit_code)
        if declared:
            result["unit"], result["suggested_scale_factor"] = declared
            result["warnings"].append("DXF 声明单位仅供建议，须人工核对并确认比例。")
        else:
            result["warnings"].append(f"DXF 单位未知或未支持（INSUNITS={unit_code}），须人工校准。")
        xref_count = sum(1 for block in document.blocks if block.block.is_xref or block.block.is_xref_overlay)
        if xref_count:
            result["warnings"].append(f"包含 {xref_count} 个外部参照 XREF；未解析参照，图纸可能不完整。")
        extent_points = []
        ignored = set()
        entities = document.modelspace()
        if len(entities) > 200000:
            raise ValueError("DXF 实体超过 200000 个解析限制")
        for entity in entities:
            entity_type = entity.dxftype()
            points = None
            if entity_type == "LWPOLYLINE":
                if not entity.closed:
                    ignored.add("开放多段线")
                    continue
                if any(point[4] != 0 for point in entity.get_points("xyseb")):
                    ignored.add("带弧段的多段线")
                    continue
                if abs(entity.dxf.elevation) > 1e-9 or tuple(entity.dxf.extrusion) != (0.0, 0.0, 1.0):
                    ignored.add("非二维XY平面多段线")
                    continue
                points = list(entity.get_points("xy"))
            elif entity_type == "POLYLINE":
                if not entity.is_closed:
                    ignored.add("开放多段线")
                    continue
                if not entity.is_2d_polyline or any(v.dxf.bulge != 0 or abs(v.dxf.location.z) > 1e-9 for v in entity.vertices):
                    ignored.add("三维或带弧段多段线")
                    continue
                if abs(entity.dxf.elevation.z) > 1e-9 or tuple(entity.dxf.extrusion) != (0.0, 0.0, 1.0):
                    ignored.add("非二维XY平面多段线")
                    continue
                points = [(v.dxf.location.x, v.dxf.location.y) for v in entity.vertices]
            elif entity_type in {"ARC", "CIRCLE", "ELLIPSE", "SPLINE", "ACAD_PROXY_ENTITY", "INSERT", "REGION", "HATCH", "SOLID", "3DFACE"}:
                ignored.add(entity_type)
            if points is not None:
                try:
                    region = _candidate(points, len(result["regions"]) + 1, name=f"候选 {entity.dxf.layer} · {entity.dxf.handle}")
                except ValueError:
                    ignored.add("无效或自交边界")
                    continue
                result["regions"].append(region)
                extent_points.extend(region["points"])
                if len(result["regions"]) >= MAX_REGIONS:
                    result["warnings"].append("候选区域达到 1000 个限制，剩余实体未提取。")
                    break
        if ignored:
            result["warnings"].append("未计量对象：" + "、".join(sorted(ignored)) + "；不能据此认定图纸完整。")
        if extent_points:
            xs, ys = zip(*extent_points)
            result["pages"] = [{"page": 1, "width": max(xs) - min(xs), "height": max(ys) - min(ys), "x_min": min(xs), "y_min": min(ys), "coordinate_system": "source_xy_y_up"}]
        else:
            result["pages"] = [{"page": 1, "width": 0.0, "height": 0.0}]
            result["warnings"].append("未提取到闭合二维直线多段线；可人工补绘区域。")
        result["warnings"].append("闭合线仅为候选；未辨认房间、材料或墙高，所有区域需人工确认。")
        return result
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError(f"DXF 解析失败: {type(exc).__name__}") from None


def _pdf_bounds(page, number):
    # pdfplumber's top/bottom coordinates and force_mediabox image use this box,
    # including non-zero origins and rotation. Never substitute candidate bounds.
    x0, y0, x1, y1 = map(float, page.mediabox)
    width, height = x1 - x0, y1 - y0
    if not all(math.isfinite(v) for v in (x0, y0, width, height)) or width <= 0 or height <= 0 or width * height > 100000000:
        raise ValueError("PDF 页尺寸不支持安全预览")
    return {"page": number, "x_min": x0, "y_min": y0, "width": width, "height": height,
            "coordinate_system": "page_xy_y_down"}


def raster_type(raw):
    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if raw.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if raw.startswith(b"RIFF") and raw[8:12] == b"WEBP":
        return "image/webp"
    return None


def read_raster(path):
    path = _check_path(path)
    from PIL import Image, ImageOps
    media_type = {".png": "image/png", ".webp": "image/webp"}.get(path.suffix.lower(), "image/jpeg")
    try:
        with path.open("rb") as stream:
            if raster_type(stream.read(12)) != media_type:
                raise ValueError("图片内容与扩展名不匹配")
        with Image.open(path) as image:
            width, height = image.size
            if max(width, height) > MAX_RASTER_SIDE or width * height > MAX_RASTER_PIXELS:
                raise ValueError("图片尺寸超过底图预览限制")
            image.verify()
        # Decode the raster to catch broken pixel data and normalize orientation
        # so browser display and the drawing coordinates use the same image.
        preview = None
        with Image.open(path) as image:
            image.load()
            if image.format == "WEBP" or image.getexif().get(274, 1) != 1:
                oriented = ImageOps.exif_transpose(image)
                width, height = oriented.size
                output = BytesIO()
                oriented.save(output, format="PNG" if image.format == "WEBP" else image.format, quality=95)
                preview = output.getvalue()
    except (OSError, SyntaxError, Image.DecompressionBombError):
        raise ValueError("底图图片无法解码") from None
    return {"page": 1, "x_min": 0, "y_min": 0, "width": width, "height": height,
            "coordinate_system": "page_xy_y_down"}, preview


def drawing_view(path):
    """Read-only original-document view metadata; not a room/area interpretation."""
    path = _check_path(path)
    if path.suffix.lower() in {".png", ".jpg", ".jpeg", ".webp"}:
        bounds, _ = read_raster(path)
        return {"pages": [bounds], "preview_supported": True, "warnings": []}
    if path.suffix.lower() == ".dwg":
        return {"pages": [], "preview_supported": False,
                "warnings": ["DWG 未配置合规转换器，无法预览；请从原软件导出 DXF。"]}
    if path.suffix.lower() == ".dxf":
        _, page, warnings = render_dxf_page(path)
        return {"pages": [page] if page else [], "preview_supported": page is not None, "warnings": warnings}
    if path.suffix.lower() != ".pdf":
        raise ValueError("仅支持 PDF、DXF；DWG 仅保留原件")
    import pdfplumber
    try:
        with pdfplumber.open(path) as pdf:
            if len(pdf.pages) > 100:
                raise ValueError("PDF 超过 100 页预览限制")
            pages = [_pdf_bounds(page, number) for number, page in enumerate(pdf.pages, 1)]
        return {"pages": pages, "preview_supported": bool(pages), "warnings": []}
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError(f"PDF 预览元数据失败: {type(exc).__name__}") from None


def render_dxf_page(path, page=1):
    """Render original modelspace, with bounds obtained from the actual SVG matrix.

    SVG coordinates are rounded by ezdxf to a one-million-unit viewport. Returning
    its inverse viewport bounds preserves registration to within that rounding.
    No XREF, image, underlay, CAD macro or proxy payload is loaded or executed.
    """
    path = _check_path(path)
    if path.suffix.lower() != ".dxf" or isinstance(page, bool) or page != 1:
        raise ValueError("DXF 仅支持模型空间第 1 页预览")
    from ezdxf.addons.drawing import Frontend, RenderContext, config, layout, svg
    from ezdxf.math import BoundingBox2d

    warnings = ["DXF 底图为原文件模型空间的二维投影；未识别房间、材料或面积。文字使用本地可用字体，缺失字体可能替代。"]
    skipped = set()
    allowed = {"LINE", "LWPOLYLINE", "POLYLINE", "ARC", "CIRCLE", "ELLIPSE", "SPLINE", "TEXT", "MTEXT",
               "INSERT", "ATTRIB", "ATTDEF", "SOLID", "TRACE", "3DFACE", "DIMENSION", "HATCH", "POINT"}
    try:
        document = read_dxf(path)
        if len(document.entitydb) > MAX_RENDER_ENTITIES:
            raise ValueError("DXF 实体及块定义超过 50000 个安全预览限制")
        xrefs = {block.name.casefold() for block in document.blocks if block.block.is_xref or block.block.is_xref_overlay}
        if xrefs:
            warnings.append(f"包含 {len(xrefs)} 个外部参照 XREF；底图未读取外参，显示可能不完整。")

        class LimitedSVGBackend(svg.SVGBackend):
            point_count = 0

            def store(self, record, properties):
                arrays = [getattr(record, "points", ()), getattr(record, "lines", ()), getattr(record, "path", ())]
                arrays.extend(getattr(record, "paths", ()))
                # Paths have more control vertices than commands; count actual
                # stored vertices, including batched solid/dashed line records.
                self.point_count += sum(len(item.np_vertices()) if hasattr(item, "np_vertices") else len(item) for item in arrays)
                if len(self.records) >= MAX_RENDER_ENTITIES or self.point_count > MAX_RENDER_POINTS:
                    raise ValueError("DXF 绘制图元或顶点超过本地安全预览限制")
                super().store(record, properties)

        class SafeFrontend(Frontend):
            depth = 0
            count = 0
            instances = 0

            def draw_entities(self, entities, *, filter_func=None):
                # Composite blocks call draw_entities again. Filter before the
                # frontend collects VIEWPORT entities on every nesting level.
                def safe_filter(entity):
                    if entity.dxftype() not in allowed:
                        skipped.add(entity.dxftype())
                        return False
                    return filter_func(entity) if filter_func else True
                super().draw_entities(entities, filter_func=safe_filter)

            def draw_entity(self, entity, properties):
                kind = entity.dxftype()
                if kind not in allowed:
                    skipped.add(kind)
                    return
                if kind == "INSERT" and entity.dxf.name.casefold() in xrefs:
                    skipped.add("XREF")
                    return
                if kind == "INSERT":
                    self.instances += entity.dxf.row_count * entity.dxf.column_count
                if self.instances > MAX_RENDER_ENTITIES:
                    # Empty MINSERT blocks otherwise expand an unbounded array
                    # without ever reaching the child-entity drawing budget.
                    raise ValueError("DXF 阵列块展开数量超过本地安全预览限制")
                if kind in {"TEXT", "MTEXT", "ATTRIB", "ATTDEF"} and len(entity.dxf.get("text", "")) > 20000:
                    skipped.add("超过长度限制的文字")
                    return
                self.count += 1
                if self.count > MAX_RENDER_ENTITIES or self.depth >= 16:
                    raise ValueError("DXF 块递归深度或展开实体超过本地安全预览限制")
                self.depth += 1
                try:
                    super().draw_entity(entity, properties)
                finally:
                    self.depth -= 1

            def skip_entity(self, entity, msg):
                if msg != "invisible":
                    skipped.add(entity.dxftype())

            def log_message(self, message):
                # Do not publish untrusted DXF text/paths in API warnings.
                skipped.add("部分对象绘制不完整")

        backend = LimitedSVGBackend()
        configuration = config.Configuration(background_policy=config.BackgroundPolicy.WHITE,
            color_policy=config.ColorPolicy.MONOCHROME_LIGHT_BG, image_policy=config.ImagePolicy.IGNORE,
            proxy_graphic_policy=config.ProxyGraphicPolicy.IGNORE, hatch_policy=config.HatchPolicy.SHOW_OUTLINE,
            hatching_timeout=0.2)
        frontend = SafeFrontend(RenderContext(document), backend, config=configuration)
        # Filter before Frontend collects viewports, and repeat inside draw_entity for blocks.
        def filter_entity(entity):
            if entity.dxftype() not in allowed:
                skipped.add(entity.dxftype())
                return False
            return True
        frontend.draw_layout(document.modelspace(), filter_func=filter_entity)
        if skipped:
            warnings.append("底图未显示或未完整显示对象：" + "、".join(sorted(skipped)) + "；未读取外部图片、参照或执行脚本。")
        warnings.append("仅显示模型空间的可见对象；图纸布局页未渲染，填充仅显示边界。")
        bbox = backend.player().bbox()
        if not bbox.has_data:
            warnings.append("原文件没有可安全绘制的可见对象，无法提供底图。")
            return None, None, warnings
        values = (*bbox.extmin, *bbox.extmax)
        if not all(math.isfinite(v) and abs(v) <= 1e12 for v in values):
            raise ValueError("DXF 绘制范围超出有限坐标限制")
        span = max(bbox.size.x, bbox.size.y)
        padding = max(span * 0.01, 0.001)
        render_box = BoundingBox2d([(bbox.extmin.x - padding, bbox.extmin.y - padding),
                                  (bbox.extmax.x + padding, bbox.extmax.y + padding)])
        # Fixed page length avoids unsafe dimensions and precision loss for tiny files.
        page_definition = layout.Page(1000, max(0.1, 1000 * render_box.size.y / render_box.size.x))
        root = backend.get_xml_root_element(page_definition, render_box=render_box)
        vx, vy, vw, vh = map(float, root.attrib["viewBox"].split())
        if vw <= 0 or vh <= 0 or backend.transformation_matrix is None:
            raise ValueError("DXF 视口无法可靠映射到源坐标")
        inverse = backend.transformation_matrix.copy()
        inverse.inverse()
        corners = [inverse.transform((vx, vy, 0)), inverse.transform((vx + vw, vy + vh, 0))]
        bounds = BoundingBox2d(corners)
        result = {"page": 1, "x_min": bounds.extmin.x, "y_min": bounds.extmin.y,
                  "width": bounds.size.x, "height": bounds.size.y, "coordinate_system": "source_xy_y_up"}
        # Match the SVG's intrinsic aspect ratio to its integer viewBox, not rounded mm dimensions.
        root.set("width", str(vw))
        root.set("height", str(vh))
        # Preview-only display floor: 0.75px when fitted inside a 500px canvas.
        # Preserve thicker strokes, all path coordinates and the source mapping.
        minimum_stroke = math.ceil(max(vw, vh) * 0.75 / 500)
        for style in root.findall(".//style"):
            style.text = re.sub(r"(stroke-width:\s*)([\d.]+)",
                                lambda match: match[1] + str(max(float(match[2]), minimum_stroke)),
                                style.text or "")
        warnings.append("底图预览为便于屏幕阅读提高了最细线宽；源文件几何与导出线宽未修改。")
        from xml.etree import ElementTree as ET
        output = ET.tostring(root, encoding="utf-8", xml_declaration=True)
        if len(output) > MAX_SVG_BYTES:
            raise ValueError("DXF SVG 超过 20 MB 安全预览限制")
        return output, result, warnings
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError(f"DXF 预览失败: {type(exc).__name__}") from None


def render_pdf_page(path, page=1):
    path = _check_path(path)
    if path.suffix.lower() != ".pdf":
        raise ValueError("仅支持 PDF 页面预览")
    if isinstance(page, bool) or not isinstance(page, int) or page < 1:
        raise ValueError("page 必须为 1 起的整数")
    import pdfplumber
    try:
        with pdfplumber.open(path) as pdf:
            if len(pdf.pages) > 100:
                raise ValueError("PDF 超过 100 页预览限制")
            if page > len(pdf.pages):
                raise ValueError("PDF 页码超出范围")
            pdf_page = pdf.pages[page - 1]
            bounds = _pdf_bounds(pdf_page, page)
            # Bound bitmap memory while retaining source-point coordinate mapping.
            resolution = min(110, 72 * math.sqrt(MAX_RASTER_PIXELS / (bounds["width"] * bounds["height"])),
                             72 * MAX_RASTER_SIDE / max(bounds["width"], bounds["height"]))
            # pdfplumber.to_image(force_mediabox=True) pads an already-cropped
            # bitmap; it cannot recover content outside CropBox. Render the full
            # MediaBox in PDFium in memory instead, without modifying the source.
            import pypdfium2
            with _PDF_RENDER_LOCK, pypdfium2.PdfDocument(path) as render_document:
                render_page = render_document.get_page(page - 1)
                try:
                    render_page.set_cropbox(*render_page.get_mediabox())
                    actual_width, actual_height = render_page.get_size()
                    if not all(math.isfinite(v) and v > 0 for v in (actual_width, actual_height)):
                        raise ValueError("PDF 渲染页尺寸无效")
                    if not math.isclose(actual_width / actual_height, bounds["width"] / bounds["height"], rel_tol=1e-6):
                        raise ValueError("PDF 原页与渲染范围无法可靠对齐")
                    scale = min(resolution / 72, MAX_RASTER_SIDE / max(actual_width, actual_height),
                                math.sqrt(MAX_RASTER_PIXELS / (actual_width * actual_height)))
                    bitmap = render_page.render(scale=scale, prefer_bgrx=True, may_draw_forms=False)
                    try:
                        image = bitmap.to_pil().convert("RGB")
                    finally:
                        bitmap.close()
                finally:
                    render_page.close()
            output = BytesIO()
            image.save(output, format="PNG")
            return output.getvalue()
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError(f"PDF 预览失败: {type(exc).__name__}") from None
