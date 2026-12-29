"""Decode source photos, retain a clean texture, and attribute each proposed field."""
from decimal import Decimal
import base64
from fastapi import HTTPException
from io import BytesIO
import os
from pathlib import Path
import re
from uuid import uuid4

import httpx
from PIL import Image, ImageOps, UnidentifiedImageError
from fastapi import HTTPException

from . import ai_policy
from .material_discovery import PENDING, card, catalog_candidates, evidence, specs

MAX_BYTES = 8 * 1024 * 1024


def photo(raw, cropped):
    if len(raw) > MAX_BYTES:
        raise HTTPException(413, "图片超过 8 MB")
    try:
        with Image.open(BytesIO(raw), formats=("PNG", "JPEG", "WEBP")) as im:
            if im.width * im.height > 20000000:
                raise HTTPException(413, "图片像素过大")
            image = ImageOps.exif_transpose(im).convert("RGB")
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError, SyntaxError) as exc:
        raise HTTPException(422, "请上传可解码的 PNG、JPEG 或 WebP 图片") from exc
    image.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
    side = min(image.size)
    if not cropped:
        side = max(1, round(side * .78))
    left, top = (image.width - side) // 2, (image.height - side) // 2
    texture = image.crop((left, top, left + side, top + side))
    texture.thumbnail((1024, 1024), Image.Resampling.LANCZOS)
    texture.info.clear()
    sample = texture.resize((64, 64)).quantize(colors=12)
    index = max(sample.getcolors())[1]
    rgb = sample.getpalette()[3*index:3*index+3]
    return image, texture, "#" + bytes(rgb).hex()


def read_label(image) -> str | None:
    if ai_policy.is_strict_free():
        return None
    key = os.getenv("AURORA_VISION_API_KEY") or os.getenv("OPENAI_API_KEY")
    if not key:
        return None
    try:
        reserved_day = ai_policy.check_and_reserve_budget(Decimal("0.01"), max(ai_policy.daily_cap_usd(), Decimal("0.01")))
    except HTTPException:
        return None
    buf = BytesIO()
    image.save(buf, format="JPEG", quality=86)
    data = base64.b64encode(buf.getvalue()).decode("ascii")
    try:
        res = httpx.post("https://api.openai.com/v1/chat/completions",
            headers={"Authorization":"Bearer " + key}, timeout=12,
            json={"model":os.getenv("AURORA_VISION_MODEL", "gpt-4.1-mini"), "max_tokens":450,
                  "messages":[{"role":"user","content":[{"type":"text","text":
                  "Transcribe only visible product label text, model, pack coverage, dimensions and ratings. Preserve units. If unreadable return empty text. Do not infer properties."},
                  {"type":"image_url","image_url":{"url":"data:image/jpeg;base64," + data}}]}]})
        res.raise_for_status()
        value = res.json()["choices"][0]["message"]["content"]
        if not isinstance(value, str):
            raise ValueError("Invalid OCR response")
        return value[:3000].strip()
    except (httpx.HTTPError, ValueError, KeyError, IndexError, TypeError) as exc:
        ai_policy.release_budget(Decimal("0.01"), day=reserved_day)
        raise RuntimeError("OCR provider failed") from exc


# Older intake cards copied catalog values into SKU fields. Keep only explicit
# user edits on a category match, including cards saved before referenceKind existed.
def isolate_reference(c):
    legacy = str(c.get("referenceBasis") or "").startswith("同类")
    if not (legacy or c.get("referenceKind") == "category_reference"):
        return False
    prov = c.setdefault("provenance", {})
    c["referenceKind"] = "category_reference"
    if "categoryReference" not in c:
        c["categoryReference"] = {k: c.get(k) for k in
            ("spec", "thickness", "packSizeM2", "fireRating", "sourceUrl", "sources")
            if "同类" in str(prov.get(k, {}).get("basis", "")) or k == "sources"}
    for field, empty in (("spec", PENDING), ("thickness", PENDING), ("thicknessMm", None),
                         ("packSizeM2", None), ("fireRating", PENDING), ("fireClass", "unknown"),
                         ("slipGrade", "unknown"), ("slipRating", PENDING)):
        provenance_key = "slipGrade" if field == "slipRating" else field
        if not str(prov.get(provenance_key, {}).get("basis", "")).startswith("用户"):
            if field in c:
                c[field] = empty
            if field in prov:
                prov[field] = evidence("pending", PENDING)
    if c.get("packSizeM2") is None:
        c["packUnit"] = PENDING
    c.update(sourceUrl=None, sources=[], fireEvidence="unknown", slipEvidence="unknown",
             fireCite=None, fireCiteUrl=None, slipCite=None)
    prov["sourceUrl"] = evidence("pending", PENDING)
    return True


def analyze(raw, filename, surface, cropped, study, directory, url_prefix, workspace):
    image, texture, color = photo(raw, cropped)
    try:
        label = read_label(image)
        status = "unconfigured" if label is None else "ok" if label else "no_text"
        ocr = label or ""
    except RuntimeError:
        status, ocr = "provider_error", ""
    name = Path(filename.replace("\\", "/")).stem[:180] or "实物小样"
    combined = (name + " " + ocr).casefold()
    hint = None
    hint_basis = None
    for label, state in ((ocr, "vision"), (name, "pending")):
        domains = [domain for domain, pattern in (("ceiling", "吊顶|天花|ceiling"), ("wall", "墙|wall"),
                   ("floor", "地面|地板|floor")) if re.search(pattern, label, re.I)]
        if len(domains) == 1:
            hint, hint_basis = domains[0], state
            break
    surface = surface or hint or "floor"
    if surface not in ("floor", "wall", "ceiling"):
        raise HTTPException(422, "未知部位")
    mid = "intake-" + uuid4().hex
    c = card(mid, surface, name, "intake", sku=mid[-8:], imageUrl=f"{url_prefix}/{mid}/swatch?workspace={workspace}",
             color=color, brand="实物小样", materialType="实物小样", wearAndJoint="请核对小样与采购规格。")
    c["provenance"]["color"] = evidence("vision", "裁切图像主色")
    c["surfaceHint"] = hint
    c["provenance"]["domain"] = evidence("vision", "图片部位标注") if hint == surface and hint_basis == "vision" else evidence("pending", "所选部位或文件名提示 · 待确认")
    # Match an exact catalog identity, never infer fire or slip properties from color.
    candidates = list(catalog_candidates(surface, study))
    identities = {}
    for row in candidates:
        for term in row.get("identityTerms", (row["sku"], row["name"])):
            if len(term) >= 4:
                identities.setdefault(term.casefold(), set()).add(row["id"])
    # A longer model ID (e.g. 12_5 vs 12) wins at the same position. Two separate
    # models printed on a page remain ambiguous and are never merged.
    pattern = "|".join(re.escape(t) for t in sorted(identities, key=len, reverse=True))
    matched_ids = set()
    if pattern:
        for hit in re.finditer(r"(?<![a-z0-9])(?:" + pattern + r")(?![a-z0-9])", combined):
            matched_ids.update(identities[hit.group()])
    matches = [row for row in candidates if row["id"] in matched_ids]
    if len(matches) == 1:
        ref = matches[0]
        for field in ("spec", "thickness", "packSizeM2", "coverage", "fireRating", "slipGrade", "nrc", "sourceUrl"):
            c[field] = ref[field]
            c["provenance"][field] = ref["provenance"][field]
        for field in ("sources", "fireClass", "slipRating", "packUnit", "brand"):
            c[field] = ref[field]
    elif not matches:
        terms = (("乳胶漆", "乳胶漆"), ("石膏板", "石膏板"), ("吸音板", "吸音板"),
                 ("地毯", "地毯"), ("木地板", "木地板"), ("岩板", "岩板"), ("涂料", "涂料"),
                 (r"terrazzo|水磨石|瓷砖|陶瓷|(?<![a-z])tiles?(?![a-z])|(?<![a-z0-9])r11(?!\d)", "水磨石感瓷砖"))
        term = next((word for pattern, word in terms if re.search(pattern, combined)), None)
        related = next((r for r in candidates if term and r["sourceUrl"] and
                        term in r["name"] + r["materialType"]), None)
        if related:
            basis = "同类参考，非本型号实测 · " + related["name"]
            c.update(referenceKind="category_reference", referenceBasis=basis, wearAndJoint=basis,
                     categoryReference={k: related.get(k) for k in ("name", "sku", "spec", "thickness",
                         "packSizeM2", "packUnit", "fireRating", "slipRating", "sourceUrl", "sources")})
    for label, state, basis in [(name, "pending", "文件名提示 · 待确认"), (ocr, "vision", "图片标签文字")]:
        for field, val in specs(label).items():
            c[field] = val
            if field in c["provenance"]:
                c["provenance"][field] = evidence(state, basis)
    listed_price = re.search(r"(?:CNY|RMB|[¥￥])\s*(\d+(?:\.\d{1,6})?)\s*(?:元\s*)?[/／]\s*(?:m[²2]|㎡)", ocr, re.I)
    if listed_price and 0 < float(listed_price[1]) <= 1000000:
        c.update(unitPrice=float(listed_price[1]), priceBasis="图中标价 · 试算")
        c["provenance"]["unitPrice"] = evidence("vision", "图中文字 · CNY/m²")
    if c["packSizeM2"] is not None and c["packUnit"] == PENDING:
        c["packUnit"] = "桶" if "桶" in combined else "箱"
    isolate_reference(c)
    c["ocr_status"] = status
    if status != "ok":
        c["ocr_warning"] = {
            "unconfigured": "未配置图像文字识别，请手动补充标签信息。",
            "provider_error": "图像文字识别服务出错，请稍后重试或手动补充。",
            "no_text": "图片中未识别到可读文字，请手动补充标签信息。",
        }[status]
    c["aspectRatio"] = round(image.width / max(1, image.height), 4)
    c["referenceImageUrl"] = f"{url_prefix}/{mid}/reference?workspace={workspace}"
    texture.save(directory / (mid + ".png"), format="PNG")
    # Preserve full aspect-ratio specimen up to 2048px long side for 3D UV & AI render conditioning
    image.save(directory / (mid + ".ref.png"), format="PNG")
    return c
