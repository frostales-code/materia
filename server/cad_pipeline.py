"""Study CAD recognition, geometric cleanup and R2010 DXF export."""
from __future__ import annotations

from collections import Counter, defaultdict
import hashlib
import io
from itertools import islice
import math
from pathlib import Path
import re
from statistics import median
from typing import Any

from . import cad_openings, cad_scale, drawings
from .cad_geometry import (_dist, _signed_area, _split_planar_segments, bounds_of, classify_rings,
                           clean_polygon, extract_line_cycles, overlapping_rooms, point_in_polygon, polygon_centroid, ring_key)
from .cad_text import clean_text as _clean_cad_text, label_point, label_rank

NOISE_LAYER_PATTERNS = re.compile(
    r"defpoints|dim|标注|axis|轴|text|文字|furn|家具|door|门|window|窗|title|图框|图签|border|frame|grid|"
    r"网格|note|说明|sanit|洁具|卫浴|plant|绿植|equip|设备|column|(?:^|[-_])col(?:$|[-_\d])|柱|schedule_legend", re.I)
NOISE_BLOCK_PATTERNS = re.compile(
    r"(?:^|[\s_\-])(?:door|window|furn\w*|bed|sofa|chair|table|desk|wc|toilet|sink|basin|bath|tree|plant|car|"
    r"north|arrow|title\w*|stamp|sym|axis|dim)(?:$|[\s_\-\d])|门|窗|家具|床|沙发|桌|椅|洁具|卫浴|树|车|指北|图框|图签|轴号|标高", re.I)
FRAME = re.compile("title|frame|border|图框|图签", re.I)
MAX_SEGMENTS = 6000
MAX_VERTICES = 500
MAX_RINGS = 1400
MAX_EXPANSION = 3000
MAX_PATH = 8192


class Recognition:
    def __init__(self, layers, lines, blocks, bridge, page_index, calibration, unit_override=None):
        self.allowed = None if layers is None else {s.strip().casefold() for s in layers}
        self.lines, self.blocks, self.bridge = lines, blocks, bridge
        self.page_index = page_index
        self.calibrated_scale = str(calibration) if calibration is not None else None
        self.unit_override = unit_override if unit_override and unit_override != "auto" else None
        self.scale = float(calibration) if calibration is not None else None
        if self.scale is not None and (not math.isfinite(self.scale) or self.scale <= 0):
            raise ValueError("校准比例必须为有限正数。")
        self.geometry_scale = self.scale
        self.declared_unit = None
        self.scale_inference = None
        self.openings_collector = cad_openings.OpeningCollector()
        self.labels = []
        self.raw = []
        self.segments = []
        self.origins = defaultdict(set)
        self.layers = Counter()
        self.recommended = {}
        self.expansion = 0
        self.point_budget = 200000
        self.warning_codes = set()
        self.report = {
            "unit": "unknown", "activeUnit": "unknown", "inferredUnit": "unknown",
            "suggestedScaleFactor": None, "scaleProvenance": "inferred",
            "scaleConfirmed": self.scale is not None, "pageIndex": page_index,
            "evidenceSummary": "", "unitCandidates": [],
            "warnings": [], "truncation": {}, "rings": [], "excludedVoids": 0, "excludedReview": 0,
            "excludedNoise": 0, "removedInvalid": 0, "removedDuplicates": 0, "removedFrames": 0,
            "removedNoise": 0, "namedFromText": 0, "bridgedOpenings": 0, "skippedNoiseBlocks": 0,
            "detectedOpeningCount": 0,
        }

    def warn(self, code, message):
        if code not in self.warning_codes:
            self.warning_codes.add(code)
            self.report["warnings"].append({"code": code, "message": message})

    def truncate(self, kind, count=1):
        counts = self.report["truncation"]
        counts[kind] = counts.get(kind, 0) + count
        self.warn("limit_" + kind, "达到识别上限，部分对象已排除。请拆分图纸或减少所选图层。")

    def eligible(self, layer, visible=True):
        self.layers[layer] += 1
        default = visible and not NOISE_LAYER_PATTERNS.search(layer)
        self.recommended[layer] = default or self.recommended.get(layer, False)
        if self.allowed is not None:
            return layer.casefold() in self.allowed
        if not default:
            self.report["excludedNoise"] += 1
            if FRAME.search(layer):
                self.report["removedFrames"] += 1
        return default

    def tolerances(self, pdf=False):
        # Declared DXF units, manual unit overrides, or high-confidence
        # pre-cycle physical inference can size geometric snap & doorway
        # bridging tolerances, while only explicit calibration confirms scale.
        eff = self.geometry_scale or self.scale
        self.snap = .005 / eff if eff else (.1 if pdf else .001)
        self.merge = self.snap / 10
        self.error = .001 / eff if eff else (.05 if pdf else .001)
        self.door = 1.2 / eff if eff and self.bridge and not pdf else 0
        if self.report["scaleConfirmed"] and self.calibrated_scale:
            self.report.update(scaleProvenance="calibrated", suggestedScaleFactor=str(self.calibrated_scale))

    def path(self, pts, closed, layer, kind, group=None, loop=None):
        self.point_budget -= len(pts)
        if self.point_budget < 0:
            raise ValueError("识别顶点超过安全限制，请分图层处理。")
        if len(pts) > MAX_PATH:
            self.truncate("vertices", len(pts)-MAX_PATH)
            return
        if len(pts) < 2:
            return
        if not all(math.isfinite(v) and abs(v) <= 1e12 for p in pts for v in p):
            raise ValueError("坐标超出安全范围。")
        if closed or len(pts) >= 3 and _dist(pts[0], pts[-1]) <= self.snap:
            self.ring(pts, [layer], kind, group, loop)
        elif self.lines and kind != "hatch":
            for a, b in zip(pts, pts[1:]):
                if len(self.segments) >= MAX_SEGMENTS:
                    self.truncate("segments")
                    continue
                self.segments.append((a, b))
                self.origins[min(a, b), max(a, b)].add(layer)
        elif kind == "hatch":
            raise ValueError("填充边界未闭合。")

    def ring(self, pts, layers, kind, group=None, loop=None):
        if len(self.raw) >= MAX_RINGS:
            raise ValueError("轮廓数量超过安全限制，请拆分图层。")
        self.raw.append((pts, layers, kind, group, loop))

    def dxf(self, path, bounds=None):
        from ezdxf.math import Matrix44

        doc = drawings.read_dxf(path)
        if len(doc.entitydb) > drawings.MAX_RENDER_ENTITIES:
            raise ValueError("DXF 实体过多，请拆分底图。")
        unit_code = int(doc.header.get("$INSUNITS", 0))
        declared = drawings.UNIT_CODES.get(unit_code)
        if declared:
            unit, factor = declared
            self.declared_unit = unit
            self.report.update(unit=unit, activeUnit=unit, suggestedScaleFactor=factor, scaleProvenance="declared")
            if self.scale is None:
                self.scale = float(factor)
                self.geometry_scale = self.scale
        elif not self.scale and not self.unit_override:
            self.warn("unknown_units", f"DXF 单位未声明或不支持（INSUNITS={unit_code}）。推测比例仅供参考，请两点校准。")
        if self.unit_override:
            override_resolved = cad_scale.resolve_geometry_scale(
                None, self.declared_unit, None, unit_override=self.unit_override
            )
            self.geometry_scale = override_resolved["scale"]
            # Keep billing scale (self.scale) strictly separate from manual override unless
            # explicitly confirmed later by poc_canvas.
            self.scale = None
            self.report.update(
                activeUnit=override_resolved["activeUnit"],
                suggestedScaleFactor=override_resolved["scaleFactor"],
                scaleProvenance="manual_override",
            )
        self.tolerances()
        hidden = {l.dxf.name.casefold() for l in doc.layers if l.is_off() or l.is_frozen()}
        xrefs = {b.name.casefold() for b in doc.blocks if b.block.is_xref or b.block.is_xref_overlay}
        if xrefs:
            self.warn("xref", "未读取外部参照 XREF，请先在原软件中绑定。")
        for entity in doc.modelspace():
            self.entity(entity, Matrix44(), hidden, xrefs)
        # Pre-cycle unit inference using collected wall segments & door arcs
        self.scale_inference = cad_scale.infer_cad_scale(
            self.segments, self.openings_collector.arcs, bounds, declared_unit=self.declared_unit
        )
        self.report["unitCandidates"] = self.scale_inference["candidates"]
        self.report["inferredUnit"] = self.scale_inference["inferredUnit"]
        self.report["evidenceSummary"] = self.scale_inference["evidenceSummary"]
        if not self.unit_override and self.geometry_scale is None and self.scale_inference["highConfidence"]:
            resolved = cad_scale.resolve_geometry_scale(
                self.calibrated_scale, self.declared_unit, self.scale_inference, unit_override=None
            )
            self.geometry_scale = resolved["scale"]
            self.report["activeUnit"] = resolved["activeUnit"]
            if self.report["suggestedScaleFactor"] is None:
                self.report["suggestedScaleFactor"] = resolved["scaleFactor"]
            self.tolerances()

    def entity(self, e, matrix, hidden, xrefs, parent="0", depth=0, visible=True, labels_only=False):
        kind = e.dxftype()
        layer = e.dxf.get("layer", "0") or "0"
        if layer == "0":
            layer = parent
        visible = visible and layer.casefold() not in hidden and not e.dxf.get("invisible", 0)
        if kind == "INSERT":
            name = e.dxf.name
            if name.casefold() in xrefs or not self.blocks:
                return
            if (NOISE_BLOCK_PATTERNS.search(name) or NOISE_LAYER_PATTERNS.search(layer)) and (
                    self.allowed is None or layer.casefold() not in self.allowed):
                if visible:
                    block_preview = e.block()
                    if block_preview is not None:
                        for ref in e.multi_insert() if e.mcount > 1 else (e,):
                            self.openings_collector.inspect_block_insert(ref, block_preview, ref.matrix44() @ matrix, layer, name)
                self.report["skippedNoiseBlocks"] += 1
                self.eligible(layer, False)
                if not re.search("text|文字|房名", layer, re.I):
                    return
                # Labels can be nested on a dedicated annotation layer.
                # Do not re-enable geometry by descending into that block.
                labels_only = True
            if depth >= 16:
                raise ValueError("DXF 块递归超过 16 层。")
            if e.dxf.row_count * e.dxf.column_count > MAX_EXPANSION:
                raise ValueError("DXF 阵列块超过安全识别限制。")
            block = e.block()
            if block is None:
                self.warn("missing_block", "未找到部分图块定义。")
                return
            for ref in e.multi_insert() if e.mcount > 1 else (e,):
                # Compose in local-to-world order. Virtual entities cannot
                # express every reflected / sheared nested INSERT as an INSERT.
                transform = ref.matrix44() @ matrix
                self.expansion += 1 + len(block) + len(ref.attribs)
                if self.expansion > MAX_EXPANSION:
                    raise ValueError("DXF 图块展开超过安全识别限制。")
                for child in block:
                    if child.dxftype() != "ATTDEF" or child.is_const:
                        self.entity(child, transform, hidden, xrefs, layer, depth+1, visible, labels_only)
                for attribute in ref.attribs:
                    self.entity(attribute, matrix, hidden, xrefs, layer, depth+1, visible, labels_only)
            return
        if kind in ("TEXT", "MTEXT", "ATTRIB", "ATTDEF"):
            if visible:
                text = _clean_cad_text(e.text if kind == "MTEXT" else e.dxf.text)
                if text:
                    point = matrix.transform(label_point(e))
                    self.labels.append((point.x, point.y, text))
            return
        if labels_only:
            return
        if kind in ("IMAGE", "PDFUNDERLAY", "DWFUNDERLAY", "DGNUNDERLAY"):
            self.warn("external_image", "外部图片与参照底图不参与识别。")
        if kind not in {"LWPOLYLINE", "POLYLINE", "HATCH", "LINE", "ARC", "CIRCLE", "ELLIPSE", "SPLINE"}:
            return
        if visible and kind == "ARC":
            self.openings_collector.record_arc(e, matrix, layer)
        elif visible and cad_openings.WINDOW_RE.search(layer) and kind in ("LINE", "LWPOLYLINE", "POLYLINE"):
            try:
                if kind == "LINE":
                    p0, p1 = matrix.transform(e.dxf.start), matrix.transform(e.dxf.end)
                    self.openings_collector.record_symbol_box("window", [(p0.x, p0.y), (p1.x, p1.y)], layer)
                else:
                    verts = e.vertices_in_wcs() if kind == "LWPOLYLINE" else e.points_in_wcs()
                    pts_w = [(matrix.transform(v).x, matrix.transform(v).y) for v in verts]
                    self.openings_collector.record_symbol_box("window", pts_w, layer)
            except Exception:
                pass
        if not self.eligible(layer, visible):
            return
        self.geometry(e, matrix, kind, layer)

    def geometry(self, e, matrix, kind, layer):
        from ezdxf import path as ezpath
        from ezdxf.math import arc_segment_count

        def world(vertices):
            points = list(islice(matrix.transform_vertices(vertices), MAX_PATH+1))
            if points and any(abs(v.z-points[0].z) > self.merge for v in points):
                self.warn("non_planar", "非水平几何已跳过，请确认绘图平面。")
                return []
            return [(v.x, v.y) for v in points]

        if kind == "LINE":
            if self.lines:
                self.path(world([e.dxf.start, e.dxf.end]), False, layer, "line")
            return
        # Flatten curves after the full path transform, or conservatively
        # divide the source error by an upper bound on the linear stretch.
        if kind == "HATCH":
            group = f"{e.dxf.handle}:{self.expansion}"
            for index, boundary in enumerate(e.paths):
                path = ezpath.from_hatch_boundary_path(boundary, e.ocs(), e.dxf.elevation.z)
                if not len(path):
                    raise ValueError("填充边界为空，请检查图纸。")
                for loop in path.sub_paths():
                    pts = world_local(loop.transform(matrix), self.error, self.merge)
                    if len(pts) < 3 or len(pts) > MAX_PATH:
                        raise ValueError("填充边界无法完整转换，请拆分图层。")
                    self.path(pts, loop.is_closed, layer, "hatch", group, index)
            return
        if kind in ("POLYLINE", "LWPOLYLINE"):
            if kind == "POLYLINE" and not (e.is_2d_polyline or e.is_3d_polyline):
                self.warn("mesh", "网格多段线不参与面积识别。")
                return
            closed = e.closed if kind == "LWPOLYLINE" else e.is_closed
            if kind == "POLYLINE" and e.is_3d_polyline and any(v.dxf.bulge for v in e.vertices):
                # Some exporters attach planar bulges to WCS vertices with
                # the 3D flag. Never interpret a non-planar arc as a floor.
                from ezdxf.math import OCS
                vertices = e.vertices
                z = vertices[0].dxf.location.z
                if any(abs(v.dxf.location.z-z) > 1e-9 for v in vertices):
                    self.warn("non_planar", "非水平几何已跳过，请确认绘图平面。")
                    return
                path = ezpath.Path()
                ezpath.add_2d_polyline(path, [(v.dxf.location.x, v.dxf.location.y, v.dxf.bulge) for v in vertices],
                                       close=closed, ocs=OCS(), elevation=z)
                pts = world_local(path.transform(matrix), self.error, self.merge)
            elif e.has_arc:
                pts = world_local(ezpath.make_path(e).transform(matrix), self.error, self.merge)
            else:
                # ezdxf maps planar vertices via ocs().to_wcs including
                # elevation. 3D POLYLINE points are already in WCS.
                pts = world(e.vertices_in_wcs() if kind == "LWPOLYLINE" else e.points_in_wcs())
            self.path(pts, closed, layer, "polyline")
            return
        stretch = math.sqrt(sum(matrix.transform_direction(v).magnitude_square
                                for v in ((1, 0, 0), (0, 1, 0), (0, 0, 1))))
        if kind == "SPLINE" and (e.dxf.degree > 32 or len(e.control_points) + len(e.fit_points) > MAX_PATH):
            raise ValueError("样条曲线复杂度超过安全限制。")
        tolerance = self.error / max(stretch, 1e-12)
        if not self.scale and kind in ("CIRCLE", "ARC", "ELLIPSE"):
            radius = e.dxf.major_axis.magnitude if kind == "ELLIPSE" else abs(e.dxf.radius)
            tolerance = max(tolerance, min(1.0, radius * .0003))
        if kind in ("CIRCLE", "ARC"):
            # ezdxf allocates a complete linspace before yielding the first
            # point. Limit the count before entering its generator.
            radius = abs(e.dxf.radius)
            sweep = math.tau if kind == "CIRCLE" else math.radians(
                (e.dxf.end_angle - e.dxf.start_angle) % 360 or 360)
            if radius > tolerance:
                if tolerance / radius < 1e-15:
                    raise ValueError("弧线半径超过安全精度限制。")
                count = arc_segment_count(radius, sweep, tolerance)
                if count >= MAX_PATH:
                    self.truncate("vertices", count+1-MAX_PATH)
                    return
        pts = world(e.flattening(tolerance))
        self.path(pts, kind == "CIRCLE", layer, kind.lower())

    def pdf(self, path):
        import pdfplumber
        from ezdxf.math import Bezier4P

        self.report.update(unit="pt")
        self.tolerances(pdf=True)
        if not self.scale:
            self.warn("pdf_scale", "PDF 页面尺寸不代表实际长度，请两点校准。")
        with pdfplumber.open(path) as pdf:
            if len(pdf.pages) > 100 or not 0 <= self.page_index < len(pdf.pages):
                raise ValueError("PDF 页码超出范围。")
            page = pdf.pages[self.page_index]
            bounds = drawings._pdf_bounds(page, self.page_index+1)
            if len(page.rects)+len(page.lines)+len(page.curves)+len(page.chars) > drawings.MAX_RENDER_ENTITIES:
                raise ValueError("PDF 图元过多，请拆分页面。")
            if page.images:
                if page.rects or page.lines or page.curves:
                    self.warn("mixed_pdf", "此页包含图片，仅识别矢量线条，请核对并手动补描。")
                else:
                    self.warn("image_only", "此页为扫描件或纯图片，请两点校准后手动描区。")
            for r in page.rects:
                if self.eligible("PDF_RECT"):
                    x, y, a, b = r["x0"], r["top"], r["x1"], r["bottom"]
                    self.path([(x, y), (a, y), (a, b), (x, b)], True, "PDF_RECT", "pdf_rect")
            for line in page.lines:
                if self.eligible("PDF_LINE") and self.lines:
                    self.path(line["pts"], False, "PDF_LINE", "pdf_line")
            for curve in page.curves:
                if not self.eligible("PDF_CURVE"):
                    continue
                pts = []
                for op, *args in curve.get("path", []):
                    if op == "m":
                        if pts:
                            self.path(pts, False, "PDF_CURVE", "pdf_curve")
                        pts = [args[0]]
                    elif op == "l":
                        pts.append(args[0])
                    elif op == "h" and pts:
                        self.path(pts, True, "PDF_CURVE", "pdf_curve")
                        pts = []
                    elif op in ("c", "v", "y") and pts:
                        if op == "v":
                            args.insert(0, pts[-1])
                        if op == "y":
                            args.append(args[-1])
                        from ezdxf.math import Vec2
                        cubic = Bezier4P([Vec2(p) for p in [pts[-1], *args]])
                        pts.extend((p.x, p.y) for p in islice(cubic.flattening(self.error), 1, MAX_PATH+2))
                        self.warn("bezier", "贝塞尔曲线已按容差分段近似，请复核。")
                    else:
                        self.warn("pdf_path", "部分路径无法安全转换，已跳过。")
                        pts = []
                        break
                    if len(pts) > MAX_PATH:
                        self.truncate("vertices", len(pts)-MAX_PATH)
                        pts = []
                        break
                if pts:
                    self.path(pts, False, "PDF_CURVE", "pdf_curve")
            for word in page.extract_words():
                text = _clean_cad_text(word["text"])
                if text:
                    self.labels.append(((word["x0"]+word["x1"])/2, (word["top"]+word["bottom"])/2, text))
        return bounds

    def finish(self, bounds, min_ratio, frame_ratio, limit):
        report = self.report
        if self.segments and not report["truncation"].get("segments"):
            layers = []
            cycles = extract_line_cycles(self.segments, snap_tol=self.snap, door_gap_tol=self.door,
                                         max_cycles=MAX_RINGS+1, origins=self.origins,
                                         cycle_layers=layers, stats_out=report)
            for points, names in zip(cycles, layers):
                self.ring(points, names, "line_cycle")
        report["rawCount"] = len(self.raw)
        report["limits"] = {"segments": MAX_SEGMENTS, "rooms": limit, "vertices": MAX_VERTICES}
        report["segmentCount"] = len(self.segments) + report["truncation"].get("segments", 0)
        report["tolerances"] = {"snap": self.snap, "flatten": self.error, "doorGap": self.door}
        rings = {}
        damaged = set()
        for pts, layers, kind, group, index in self.raw:
            n = len(pts) - int(pts[0] == pts[-1])
            if n > MAX_VERTICES:
                self.truncate("vertices", n-MAX_VERTICES)
                if group:
                    damaged.add(group)
                continue
            poly = clean_polygon(pts, merge_tol=self.merge, close_tol=self.snap, simplify_sin=1e-8)
            if not poly:
                report["removedInvalid"] += 1
                if group:
                    damaged.add(group)
                continue
            key = ring_key(poly)
            if key in rings:
                report["removedDuplicates"] += 1
            else:
                signature = repr((self.page_index, key)).encode()
                rings[key] = {
                    "id": "cad-" + hashlib.sha256(signature).hexdigest()[:20], "points": poly,
                    "centroid": polygon_centroid(poly), "box": bounds_of(poly), "areaRaw": _signed_area(poly[:-1]),
                    "sourceKind": kind, "sourceKinds": [], "sourceLayers": [], "sources": [], "hatches": set(),
                }
            r = rings[key]
            r["sourceKinds"] = sorted(set(r["sourceKinds"]) | {kind})
            r["sourceLayers"] = sorted(set(r["sourceLayers"]) | set(layers))
            if group:
                r["hatches"].add(group)
            r["sources"].append({"kind": kind, "layers": layers, "hatch": group, "loop": index})
        if damaged:
            # A missing loop may have been a hole. Even a coincident
            # separately drawn outline is unsafe to bill in this case.
            self.warn("invalid_hatch", "填充边界不完整，已停止本次自动选区。请拆分或修复图层。")
            rings.clear()
        if report["removedInvalid"]:
            self.warn("invalid", "已排除自交、回折或退化边界。")
        if self.scale is None and report["unit"] == "unknown" and rings:
            if not (self.scale_inference and self.scale_inference.get("highConfidence") and report.get("suggestedScaleFactor")):
                typical = median(math.sqrt(r["areaRaw"]) for r in rings.values())
                report["suggestedScaleFactor"] = "0.001" if typical > 500 else "0.01" if typical > 50 else "1"
        usable = []
        sheet = bounds.get("width", 0) * bounds.get("height", 0)
        for r in rings.values():
            area = r["areaRaw"]
            x, y, a, b = r["box"]
            # Only infer a sheet frame for a neutral, enclosing rectangle
            # with multiple smaller objects. Never drop a HATCH by size.
            if (r["sourceLayers"] == ["0"] and not r["hatches"] and len(r["points"]) == 5
                    and sheet and area > sheet*frame_ratio and sum(
                        x < s["box"][0] and y < s["box"][1] and a > s["box"][2] and b > s["box"][3]
                        for s in rings.values()) >= 2):
                report["removedFrames"] += 1
                continue
            usable.append(r)
        accepted = classify_rings(usable, report, self.warn)
        rooms = []
        for r in accepted:
            area = r["areaRaw"]
            x, y, a, b = r["box"]
            size = max(a-x, b-y)
            if (area < min_ratio * size**2 or self.scale and
                    (area*self.scale**2 < min_ratio*20 or area*self.scale/size < .08)):
                report["removedNoise"] += 1
                continue
            rooms.append(r)
        report["candidateCount"] = len(rooms)
        if len(rooms) > limit:
            self.truncate("rooms", len(rooms)-limit)
        rooms.sort(key=lambda r: (-r["centroid"][1], r["centroid"][0], r["id"]))
        rooms = rooms[:limit]
        overlap = overlapping_rooms(rooms)
        if overlap is True:
            self.warn("overlap", "部分轮廓重叠，同时采纳将重复计量，请仅选择需要的分区。")
        elif overlap is None:
            self.warn("overlap_review", "边界复杂，无法完整检查重叠区域，请人工核对。")
        used = set()
        for i, room in enumerate(rooms, 1):
            x, y, a, b = room.pop("box")
            room.pop("hatches")
            room["layer"] = ", ".join(room["sourceLayers"])
            room["vertexCount"] = len(room["points"])-1
            room["areaM2"] = round(room["areaRaw"]*self.scale**2, 2) if self.scale else None
            eff_geo_scale = self.scale or self.geometry_scale
            room["previewAreaM2"] = round(room["areaRaw"]*eff_geo_scale**2, 2) if eff_geo_scale else None
            matches = [t for t in self.labels if x <= t[0] <= a and y <= t[1] <= b
                       and point_in_polygon(*t[:2], room["points"])]
            if matches:
                report["namedFromText"] += 1
                name = min(matches, key=lambda t: label_rank(t, room["centroid"]))[2]
            else:
                name = f"房间 {i:02d}"
            display = name
            suffix = 1
            while display in used:
                suffix += 1
                display = f"{name} #{suffix}"
            used.add(display)
            room["name"] = display
        detected_openings = self.openings_collector.finalize(self.geometry_scale or self.scale)
        report["detectedOpeningCount"] = len(detected_openings)
        layers = [{"name": name, "entityCount": count, "recommended": self.recommended[name],
                   "selected": self.recommended[name] if self.allowed is None else name.casefold() in self.allowed}
                  for name, count in sorted(self.layers.items())]
        report.update(cleanedCount=len(rooms), truncated=bool(report["truncation"]),
                      sourcesUsed=sorted({kind for r in rooms for kind in r["sourceKinds"]}))
        return {"contours": rooms, "openings": detected_openings, "layers": layers, "bounds": bounds, "report": report}


def world_local(path, error, tolerance):
    points = list(islice(path.flattening(error), MAX_PATH+1))
    if points and any(abs(v.z - points[0].z) > tolerance for v in points):
        raise ValueError("曲线不在水平面，无法安全识别。")
    return [(v.x, v.y) for v in points]


def extract_and_clean_contours(
    path: Path, format_name: str, bounds: dict[str, Any], *,
    min_area_ratio: float = 0.005, max_frame_ratio: float = 0.92,
    include_lines: bool = True, bridge_openings: bool = True, include_blocks: bool = True,
    include_layers: list[str] | None = None, max_contours: int = 100,
    page_index: int = 0, calibrated_scale: str | None = None,
    unit_override: str | None = None,
) -> dict[str, Any]:
    path = drawings._check_path(path)
    job = Recognition(
        include_layers, include_lines, include_blocks, bridge_openings,
        page_index, calibrated_scale, unit_override=unit_override,
    )
    if format_name == "dxf" and page_index == 0:
        job.dxf(path, bounds=bounds)
    elif format_name == "pdf":
        bounds = job.pdf(path)
    else:
        raise ValueError("仅支持 DXF 模型空间或有效 PDF 页面。")
    return job.finish(bounds, min_area_ratio, max_frame_ratio, min(100, max_contours))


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
        doc = drawings.read_dxf(source_dxf_path)
        if doc.dxfversion < "AC1018":
            doc = ezdxf.new("R2010")
            use_source_copy = False
    else:
        doc = ezdxf.new("R2010")
        if source_dxf_path and source_dxf_path.is_file() and source_dxf_path.suffix.lower() == ".dxf":
            src = drawings.read_dxf(source_dxf_path)
            doc.header["$INSUNITS"] = int(src.header.get("$INSUNITS", 0))
        elif scale_factor and scale_factor > 0:
            # Convert calibrated units into real-world millimeters (AutoCAD $INSUNITS = 4)
            unit_mult = float(scale_factor) * 1000.0
            doc.header["$INSUNITS"] = 4
        else:
            doc.header["$INSUNITS"] = 0 if plan else 4

    if source_dxf_path and scale_factor and plan and plan.get("cleanup_report", {}).get("scaleProvenance") != "declared":
        # Keep WCS coordinates intact. Do not export an incorrect physical
        # declaration when the manual ratio is not a standard drawing unit.
        doc.header["$INSUNITS"] = next((code for code, (_, ratio) in drawings.UNIT_CODES.items()
                                        if math.isclose(scale_factor, float(ratio), rel_tol=1e-10)), 0)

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
