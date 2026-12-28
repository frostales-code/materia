"""Spatial attribution and bounded, reproducible PDF crops (top-left page coordinates)."""
from __future__ import annotations

from dataclasses import dataclass, field
import hashlib
import io
import math
from pathlib import Path
import re
from uuid import uuid4

import pdfplumber
import pypdfium2

from .drawings import MAX_RASTER_PIXELS, _PDF_RENDER_LOCK

MAX_PAGES = 100
PARSE_PAGES = 15
FULL = (0., 0., 1., 1.)
MODEL = re.compile(r"^(?:型号|货号|品号|编号|品名|产品名称|model(?:\s+no\.?)?|sku|product(?:\s+(?:code|name))?|item(?:\s+no\.?)?|code)\s*[:：#]?\s*([\w][\w./-]*(?:\s+[\w.-]+){0,4})$", re.I)
KEY_HEADER = re.compile(r"model|sku|code|型号|品名|product name", re.I)
CODE = re.compile(r"(?=[A-Z0-9-]*\d)[A-Z]{1,8}[-_]\w[\w-]*|[A-Z]{1,6}\d{3,8}")


def valid_bbox(box):
    return (len(box) == 4 and all(type(n) in (int, float) and math.isfinite(n) for n in box)
            and 0 <= box[0] < box[2] <= 1 and 0 <= box[1] < box[3] <= 1)


def render(raw, number):
    with _PDF_RENDER_LOCK, pypdfium2.PdfDocument(raw) as doc:
        if not 1 <= number <= len(doc) <= MAX_PAGES:
            raise ValueError("原页不存在或超过 100 页上限。")
        page = doc[number - 1]
        try:
            page.set_cropbox(*page.get_mediabox())
            width, height = page.get_size()
            if not all(math.isfinite(n) and n > 0 for n in (width, height)):
                raise ValueError("PDF 页面尺寸无效。")
            # 180 DPI with a hard limit even for poster-sized media boxes.
            scale = min(2.5, 2400 / max(width, height))
            pixels = 0
            for obj in page.get_objects(filter=[pypdfium2.raw.FPDF_PAGEOBJ_IMAGE]):
                w, h = obj.get_px_size()
                pixels += w * h
                if w * h > MAX_RASTER_PIXELS or pixels > 3 * MAX_RASTER_PIXELS:
                    raise ValueError("原页内嵌位图超过安全解码上限。")
            bitmap = page.render(scale=scale, may_draw_forms=False)
            try:
                return bitmap.to_pil().convert("RGB")
            finally:
                bitmap.close()
        finally:
            page.close()


def save_png(image, path):
    if path.is_file():
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    staging = path.with_name(uuid4().hex + ".tmp")
    try:
        image.save(staging, format="PNG")
        staging.replace(path)
    finally:
        staging.unlink(missing_ok=True)


def crop(image, bbox, directory, number, *, automatic=False):
    if not valid_bbox(bbox):
        raise ValueError("裁切框须位于原页内并具有正宽高。")
    w, h = image.size
    edges = (math.floor(bbox[0]*w), math.floor(bbox[1]*h),
             math.ceil(bbox[2]*w), math.ceil(bbox[3]*h))
    with image.crop(edges) as patch:
        thumb = patch.copy()
        thumb.thumbnail((80, 80))
        sample = thumb.quantize(colors=12)
        index = max(sample.getcolors())[1]
        rgb = sample.getpalette()[3*index:3*index+3]
        if automatic and all(lo >= 247 for lo, _ in thumb.getextrema()):
            return None
        key = hashlib.sha256(f"v1/{number}/{edges}".encode()).hexdigest()[:24]
        if directory is not None:
            save_png(patch, directory / (key + ".png"))
        return key, "#" + bytes(rgb).hex().upper()


@dataclass
class Region:
    page: int
    kind: str
    model: str = ""
    bbox: tuple = FULL
    text: list = field(default_factory=list)  # (page number, local text)
    sample: tuple | None = None
    model_quote: str = ""
    originals: dict = field(default_factory=dict)
    needs_review: bool = False


def lines_and_cells(words):
    """Keep words on the same baseline together, retaining gaps between columns."""
    rows = []
    for word in sorted(words, key=lambda w: (w["top"], w["x0"])):
        if not rows or word["top"] - rows[-1][0]["top"] > 3:
            rows.append([])
        rows[-1].append(word)
    for row in rows:
        cells = []
        for w in sorted(row, key=lambda w: w["x0"]):
            if not cells or w["x0"] - cells[-1][-1]["x1"] > 16:
                cells.append([])
            cells[-1].append(w)
        yield [(c[0]["x0"], c[0]["top"], " ".join(w["text"] for w in c)) for c in cells]


def identity(cell):
    match = MODEL.fullmatch(cell)
    if match:
        val = match[1].strip()
        # Avoid mistaking standalone column headings for products.
        if val.lower() in {"name", "code", "no", "number", "specifications", "catalog", "catalogue", "规格", "型号"}:
            return ""
        return val
    return cell if CODE.fullmatch(cell) else ""


def image_boxes(page):
    ox, oy, _, _ = page.bbox
    result = []
    for im in page.images:
        box = tuple(max(0., min(1., n)) for n in (
            (im["x0"]-ox)/page.width, (im["top"]-oy)/page.height,
            (im["x1"]-ox)/page.width, (im["bottom"]-oy)/page.height))
        x, y, r, b = box
        if (r-x)*(b-y) < .009 or b < .10 or y > .90:
            continue
        ratio = (r-x)*page.width / max(.001, (b-y)*page.height)
        if .14 < ratio < 7 and box not in result:
            result.append(box)
    return result


def table_header(row):
    return len(row) > 1 and any(KEY_HEADER.fullmatch(cell[2]) for cell in row)


def merge_table(rows, known, number):
    """Join only an exact, unique row key. Headers supply units only for aligned cells."""
    headers = []
    matched = False
    for row in rows:
        cells = [s for _, _, s in row]
        if table_header(row):
            headers = row
            continue
        # Only the key column identifies the row. Never join on codes in a notes column.
        key_x = next((hx for hx, _, h in headers if KEY_HEADER.fullmatch(h)), None)
        keys = [cell for cell in row if abs(cell[0]-key_x) <= 8] if key_x is not None else row[:1]
        if len(keys) != 1:
            continue
        key = keys[0][2]
        candidate = identity(key) or key
        targets = known.get(candidate.casefold(), [])
        if len(targets) != 1:
            continue
        target = targets[0]
        parts = []
        for x, _, val in row:
            if x == keys[0][0]:
                continue
            header = next((h for hx, _, h in headers if abs(hx-x) <= 8), "")
            field_text = f"{header} {val}".strip()
            if re.search(r"\bmm\b|毫米", header, re.I) and re.fullmatch(r"[\d.]+(?:\s*[x×]\s*[\d.]+)*", val, re.I):
                field_text += " mm"
            parts.append(field_text)
            original_row = " ".join(cells)
            if header:
                original_row = header + " · " + original_row
            target.originals[number, field_text] = original_row
        if parts:
            target.text.append((number, "\n".join(parts)))
            target.kind = "cross_page_table"
            matched = True
    return matched


def partition(page, rows, anchors, boxes, number):
    """Use aligned label rows/columns; each text cell and image has at most one owner."""
    groups = []
    for x, y, model, quote in sorted(anchors, key=lambda a: (a[1], a[0])):
        if not groups or abs(y-groups[-1][0][1]) > page.height*.025:
            groups.append([])
        groups[-1].append((x, y, model, quote))
    result = []
    ox, oy, _, _ = page.bbox
    for i, group in enumerate(groups):
        group.sort()
        starts = []
        for label_x, _, _, _ in group:
            # Captions may be centred below a sample while its specifications are left aligned.
            aligned = [ox + x0 * page.width for x0, y0, x1, y1 in boxes
                       if (x1-x0)*(y1-y0) < .67
                       and ox + x0*page.width - 3 <= label_x <= ox + x1*page.width]
            starts.append(min([label_x, *aligned]) - 6)
        for j, (x, y, model, quote) in enumerate(group):
            left = starts[j] if j else ox
            right = starts[j+1] if j+1 < len(group) else ox+page.width
            top = y-4 if i else oy
            bottom = groups[i+1][0][1]-4 if i+1 < len(groups) else oy+page.height
            local = [" ".join(s for cx, cy, s in row if left <= cx < right and top <= cy < bottom)
                     for row in rows]
            region = Region(number, "multi_sku_page" if len(anchors)>1 else "single_sku_page",
                            model, text=[(number, "\n".join(filter(None, local)))], model_quote=quote)
            # Assign images in each column by vertical edge distance to labels.
            candidates = []
            for box in boxes:
                bx, by, br, bb = box
                center = ox+(bx+br)*page.width/2
                if not left <= center < right or (br-bx)*(bb-by) > .67:
                    continue
                def distance(label_y):
                    return max(oy+by*page.height-label_y, label_y-(oy+bb*page.height), 0)
                rivals = [a for a in anchors if left <= a[0] < right and a[1] != y]
                if all(distance(y)+2 < distance(a[1]) for a in rivals):
                    candidates.append(box)
            if len(candidates) == 1:
                region.bbox = candidates[0]
            result.append(region)
    return result


def has_ink(preview, bbox):
    w, h = preview.size
    x, y, right, bottom = bbox
    inset_x, inset_y = (right - x)*.04, (bottom - y)*.04
    edges = (math.floor((x+inset_x)*w), math.floor((y+inset_y)*h),
             math.ceil((right-inset_x)*w), math.ceil((bottom-inset_y)*h))
    with preview.crop(edges) as patch:
        return any(lo < 247 for lo, _ in patch.getextrema())


def analyze(raw: bytes, asset_dir: Path | None):
    regions, warnings, known = [], [], {}
    used = 0
    with pdfplumber.open(io.BytesIO(raw)) as pdf:
        count = len(pdf.pages)
        if not 1 <= count <= MAX_PAGES:
            raise ValueError("产品册须为 1 至 100 页。")
        for number, page in enumerate(pdf.pages[:PARSE_PAGES], 1):
            image = None
            try:
                rows = list(lines_and_cells(page.extract_words()))
                boxes = image_boxes(page)
                plain = "\n".join(" ".join(c[2] for c in row) for row in rows)
                if used + len(plain) > 18000:
                    warnings.append(f"P.{number} 起超出文字解析上限，可从原页手动拆卡。")
                    if not regions:
                        regions.append(Region(number, "single_sku_page", needs_review=True))
                    break
                used += len(plain)
                header = any(table_header(row) for row in rows)
                if known and (header or not boxes) and merge_table(rows, known, number):
                    continue
                if header or (known and not boxes and re.search(r"规格表|检测表|specifications table", plain, re.I)):
                    warnings.append(f"P.{number} 规格表未对齐已知型号，参数待核。")
                    for r in regions:
                        r.needs_review = True
                    if not regions:
                        regions.append(Region(number, "cross_page_table"))
                    continue
                anchors = [(x,y,m,s) for row in rows for x,y,s in row if (m := identity(s))]
                if any((r-x)*(b-y) < .67 for x,y,r,b in boxes) and plain:
                    image = render(raw, number)
                    # Exclude empty placeholders before attempting one-to-one assignment.
                    with image.copy() as preview:
                        preview.thumbnail((400, 400))
                        boxes = [box for box in boxes if has_ink(preview, box)]
                large = any((r-x)*(b-y) >= .67 for x,y,r,b in boxes)
                if not anchors and len(re.sub(r"\s","",plain)) < 8:
                    current = [Region(number, "scanned_review")]
                    warnings.append(f"P.{number} 扫描图 PDF，待人工核对并框选小样。")
                elif large and len(anchors) <= 1:
                    current = [Region(number, "render_only", anchors[0][2] if anchors else "",
                                      model_quote=anchors[0][3] if anchors else "")]
                    warnings.append(f"P.{number} 效果图建议改框，需确认局部材质。")
                elif anchors:
                    current = partition(page, rows, anchors, boxes, number)
                else:
                    # Legacy single-sheet datasheets may have a title but no model label.
                    current = [Region(number, "single_sku_page", bbox=boxes[0] if len(boxes)==1 else FULL,
                                      text=[(number, plain)] if count == 1 and len(boxes)<=1 else [])]
                if any(r.bbox != FULL for r in current):
                    if image is None:
                        image = render(raw, number)
                    for r in current:
                        if r.bbox != FULL:
                            r.sample = crop(image, r.bbox, asset_dir, number, automatic=True)
                            if not r.sample:
                                r.bbox = FULL
                for region in current:
                    if region.model:
                        known.setdefault(region.model.casefold(), []).append(region)
                regions.extend(current)
            finally:
                if image is not None:
                    image.close()
                page.close()
        if count > PARSE_PAGES:
            warnings.append(f"自动拆解前 {PARSE_PAGES} 页，其余页可手动框选。")
    return regions, count, warnings


def manual_layout(page):
    rows = list(lines_and_cells(page.extract_words()))
    if any(table_header(row) for row in rows):
        return "cross_page_table"
    captions = [s for row in rows for _, _, s in row]
    models = [s for s in captions if identity(s)]
    if not models and len("".join(captions).strip()) < 8:
        return "scanned_review"
    if len(models) > 1:
        return "multi_sku_page"
    if any((r-x)*(b-y) >= .67 for x,y,r,b in image_boxes(page)):
        return "render_only"
    return "single_sku_page"


def attributed_fields(region):
    """Parse one physical line at a time; withhold contradictory values for the same SKU."""
    from .manufacturer_search import _extract_verbatim_facts

    groups = {
        "packSizeM2": ("packSizeM2", "packSizeDerived", "packSizeFormula"),
        "fireRating": ("fireRating", "fireCite", "fireStandard"),
        "slipGrade": ("slipGrade", "slipCite"),
    }
    dimensions = re.compile(r"(\d{2,4}(?:\.\d+)?\s*[x×]\s*\d{2,4}(?:\.\d+)?(?:\s*[x×]\s*\d+(?:\.\d+)?)?\s*mm)", re.I)
    thickness = re.compile(r"(?:总厚度|厚度|total\s+thickness|thickness|gauge)[^0-9]{0,12}(\d+(?:\.\d+)?)\s*mm", re.I)
    values, citations, items, conflicts = {}, {}, [], []
    uncertain = set()
    for page, block in region.text:
        for line in block.splitlines():
            source = region.originals.get((page, line), line)
            facts = _extract_verbatim_facts(line, pages=[(page, line)], method="pdfplumber")
            for conflict in facts.get("evidenceConflicts", []):
                conflicts.append(conflict)
                uncertain.add(conflict["field"])
            observations = list(facts.get("evidenceItems", []))
            for field_name, pattern in (("spec", dimensions), ("thickness", thickness)):
                match = pattern.search(line)
                if match:
                    facts[field_name] = match[1] + (" mm" if field_name == "thickness" else "")
                    observations.append({"field": field_name, "value": facts[field_name], "method": "pdfplumber"})
            for item in observations:
                key = item["field"]
                items.append({**item, "page": page, "quote": source})
                if key in values and (values[key] != facts[key] or (
                    key == "fireRating" and values.get("fireStandard") != facts.get("fireStandard"))):
                    conflicts.append({"field": key, "values": [values[key], facts[key]], "note": "同型号原文数值不一致，待核。"})
                    uncertain.add(key)
                if key not in values:
                    values.update({k: facts[k] for k in groups.get(key, (key,)) if k in facts})
                    citations[key] = {"page": page, "snippet": source}
    for key in uncertain:
        for related in groups.get(key, (key,)):
            values.pop(related, None)
        citations.pop(key, None)
    if region.model_quote:
        citations["sku"] = {"page": region.page, "snippet": region.model_quote}
    values.update(evidenceItems=items, evidenceConflicts=conflicts)
    return values, citations
