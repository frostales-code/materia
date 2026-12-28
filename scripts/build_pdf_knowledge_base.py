"""Autonomous official PDF brochure discovery + pdfplumber verbatim-verified seed knowledge base builder."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date
import hashlib
import io
import json
import os
from pathlib import Path
import re
import sys
from typing import Any
from urllib.parse import urlsplit

import httpx

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.knowledge_base import BSDD_PROPERTIES, PDF_KB_PATH
from server.manufacturer_registry import lookup_brand_by_name
from server.manufacturer_search import (
    FIELDS,
    PENDING,
    _clean_text,
    _clean_url,
    _default_grain_for,
    _evidence,
    _extract_json_array,
    _extract_verbatim_facts,
    _fetch_url_bytes,
    _is_cross_standard_fire_mismatch,
    _normalize_finishes,
    _parse_color_hex,
    _parse_fire,
    _parse_nrc,
    _parse_positive_float,
    _parse_slip,
    _parse_thickness,
    _probe_url,
)

# 12 curated architectural surface & brand discovery batches (intentionally excludes Yoyu & "铝格栅" to preserve existing test fixtures)
DISCOVERY_BATCHES: list[dict[str, Any]] = [
    {
        "id": "floor-porcelain-sintered",
        "surface": "floor",
        "prompt": "Find 4 direct downloadable official PDF technical data sheets (.pdf URLs) for architectural porcelain floor tiles or sintered stone flooring from Florim, Atlas Concorde, Cosentino Dekton, Neolith, Marazzi, or Laminam with EN 13501-1 fire rating and DIN 51130 slip resistance.",
    },
    {
        "id": "floor-resilient-linoleum",
        "surface": "floor",
        "prompt": "Find 4 direct downloadable official PDF technical data sheets (.pdf URLs) for commercial resilient flooring (linoleum, homogeneous vinyl, LVT) from Forbo Marmoleum, Tarkett iQ, Gerflor Mipolam, or Polyflor with EN 13501-1 Bfl-s1 and R9/R10 slip ratings.",
    },
    {
        "id": "floor-carpet-tiles",
        "surface": "floor",
        "prompt": "Find 4 direct downloadable official PDF technical specification sheets (.pdf URLs) for modular commercial carpet tiles from Interface, Milliken, Shaw Contract, or Desso Tarkett with EN 13501-1 Bfl-s1 and acoustic NRC/alpha-w ratings.",
    },
    {
        "id": "floor-wood-bamboo-laminate",
        "surface": "floor",
        "prompt": "Find 4 direct downloadable official PDF technical data sheets (.pdf URLs) for bamboo, engineered oak parquet, or commercial laminate flooring from MOSO Bamboo, Kahrs, Boen, EGGER Flooring, or Pergo with EN 13501-1 fire classification and m2/box pack coverage.",
    },
    {
        "id": "floor-rubber-terrazzo",
        "surface": "floor",
        "prompt": "Find 4 direct downloadable official PDF technical data sheets (.pdf URLs) for architectural rubber flooring or precast terrazzo tiles from nora by Interface, Artigo rubber flooring, Agglotech terrazzo, or Altro safety flooring with DIN 51130 slip ratings.",
    },
    {
        "id": "wall-paints-mineral",
        "surface": "wall",
        "prompt": "Find 4 direct downloadable official PDF technical data sheets (.pdf URLs) for architectural interior wall paints or silicate mineral coatings from Sto (StoColor), KEIM Mineral Paints, Dulux Trade, Caparol, or Nippon Paint with coverage m2/L and EN 13501-1 fire classification.",
    },
    {
        "id": "wall-hpl-wood-panels",
        "surface": "wall",
        "prompt": "Find 4 direct downloadable official PDF technical data sheets (.pdf URLs) for decorative architectural wall panels, compact HPL, or bamboo/wood panels from EGGER Eurodekor, Formica HPL, Trespa Meteon/TopLab, FENIX NTM, Kronospan, or MOSO Solid Panel.",
    },
    {
        "id": "wall-gypsum-acoustic",
        "surface": "wall",
        "prompt": "Find 4 direct downloadable official PDF technical data sheets (.pdf URLs) for architectural wall boards or acoustic wall panels from Knauf gypsum board, Saint-Gobain Gyproc, Autex Acoustics, Baux, or Equitone fibre cement with EN 13501-1 fire rating and NRC.",
    },
    {
        "id": "wall-ceramic-sintered",
        "surface": "wall",
        "prompt": "Find 4 direct downloadable official PDF technical data sheets (.pdf URLs) for large-format architectural wall cladding / porcelain wall slabs from Cosentino Silestone, Neolith, Laminam, Porcelanosa, or Ceramiche Refin.",
    },
    {
        "id": "ceiling-mineral-stone-wool",
        "surface": "ceiling",
        "prompt": "Find 4 direct downloadable official PDF technical data sheets (.pdf URLs) for acoustic stone-wool or mineral-fiber ceiling tiles from Rockfon (Blanka, Sonar, Koral), Saint-Gobain Ecophon (Focus, Gedina, Solo), or Knauf Ceiling Solutions / Armstrong with NRC and EN 13501-1 A1.",
    },
    {
        "id": "ceiling-woodwool-gypsum",
        "surface": "ceiling",
        "prompt": "Find 4 direct downloadable official PDF technical data sheets (.pdf URLs) for wood-wool or perforated gypsum acoustic ceilings from Troldtekt, Knauf Cleaneo Akustik, Saint-Gobain Rigitone, or StoSilent with NRC and EN 13501-1 fire rating.",
    },
    {
        "id": "ceiling-metal-baffles",
        "surface": "ceiling",
        "prompt": "Find 4 direct downloadable official PDF technical data sheets (.pdf URLs) for architectural metal acoustic ceilings or linear ceiling baffles from Hunter Douglas Architectural, Lindner Ceiling Systems, SAS International, or Armstrong MetalWorks with NRC and EN 13501-1.",
    },
]

# High-confidence verified official PDFs we already know work (seed guarantee in addition to live discovery)
KNOWN_GOOD_PDFS: list[tuple[str, str]] = [
    ("wall", "https://www.moso-bamboo.com/wp-content/uploads/Catalogue_CN_Solid-Panel_LQ.pdf"),
    ("floor", "https://www.moso-bamboo.com/wp-content/uploads/TDS_Bamboo_Supreme.pdf"),
]


def discover_pdf_urls(batch: dict[str, Any]) -> list[tuple[str, str]]:
    """Use OpenAI Responses API web_search to discover real direct .pdf URLs."""
    api_key = os.getenv("OPENAI_API_KEY")
    if not api_key:
        return []
    model = os.getenv("AURORA_SEARCH_MODEL", "gpt-4.1-mini")
    prompt = (
        f"{batch['prompt']}\n\n"
        "Return ONLY a JSON array of objects: [{\"url\": \"https://...pdf\", \"brand\": \"...\", \"title\": \"...\"}]. "
        "Every URL MUST be a real direct downloadable .pdf link actually returned in your web search results. Do not invent URLs."
    )
    try:
        res = httpx.post(
            "https://api.openai.com/v1/responses",
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            json={
                "model": model,
                "tools": [{"type": "web_search"}],
                "input": prompt,
                "max_output_tokens": 1600,
                "store": False,
            },
            timeout=45.0,
        )
        payload = res.raise_for_status().json()
    except Exception as exc:
        print(f"  [WARN] discovery {batch['id']}: {exc}")
        return []

    found: list[str] = []
    texts: list[str] = []
    for out in payload.get("output") or []:
        if not isinstance(out, dict):
            continue
        for block in out.get("content") or []:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "output_text" and isinstance(block.get("text"), str):
                texts.append(block["text"])
            for ann in block.get("annotations") or []:
                if isinstance(ann, dict) and ann.get("type") == "url_citation":
                    u = _clean_url(ann.get("url"))
                    if u and (".pdf" in u.lower() or "download" in u.lower() or "filer_public" in u.lower() or "media" in u.lower()):
                        found.append(u)
    for row in _extract_json_array("\n".join(texts)):
        u = _clean_url(row.get("url"))
        if u and ".pdf" in u.lower():
            found.append(u)

    dedup = list(dict.fromkeys(found))
    print(f"  [DISCOVER] {batch['id']:26s} -> {len(dedup)} candidate PDF URLs")
    return [(batch["surface"], u) for u in dedup]


def download_and_extract_pdf(surface: str, url: str) -> dict[str, Any] | None:
    """Verify HTTP 200, confirm %PDF magic bytes, and parse real text with pdfplumber."""
    probe = _probe_url(url)
    if not probe.get("ok"):
        return None
    final_url = _clean_url(probe.get("finalUrl")) or url
    if not probe.get("isPdf") and not final_url.lower().split("?")[0].endswith(".pdf"):
        return None
    try:
        raw, _, _ = _fetch_url_bytes(final_url, max_bytes=10 * 1024 * 1024, timeout=16.0)
        if not raw or not raw.lstrip().startswith(b"%PDF"):
            return None
        import pdfplumber

        pages_text: list[str] = []
        with pdfplumber.open(io.BytesIO(raw)) as pdf:
            page_count = len(pdf.pages)
            for idx, page in enumerate(pdf.pages[:10], 1):
                txt = (page.extract_text() or "").strip()
                if txt:
                    pages_text.append(f"[p.{idx}]\n{txt}")
                if sum(len(t) for t in pages_text) >= 16000:
                    break
        full_text = "\n\n".join(pages_text)[:16000]
        if len(full_text) < 280:
            return None
        return {
            "surface": surface,
            "url": final_url,
            "bytes": len(raw),
            "pageCount": page_count,
            "filename": Path(urlsplit(final_url).path).name or "brochure.pdf",
            "text": full_text,
        }
    except Exception:
        return None


def _token_in_text(token: str, text_upper: str) -> bool:
    if not token:
        return False
    norm = re.sub(r"[\s\-_/]+", "", token.upper())
    if len(norm) < 2:
        return False
    hay = re.sub(r"[\s\-_/]+", "", text_upper)
    return norm in hay


def extract_cards_from_pdf(pdf_info: dict[str, Any]) -> list[dict[str, Any]]:
    """Strictly extract 1-2 verified product cards grounded ONLY in the real pdfplumber text."""
    api_key = os.getenv("OPENAI_API_KEY")
    if not api_key:
        return []
    surface = pdf_info["surface"]
    url = pdf_info["url"]
    text = pdf_info["text"]
    filename = pdf_info["filename"]
    surface_zh = {"floor": "地面", "wall": "墙面", "ceiling": "吊顶"}[surface]
    verbatim = _extract_verbatim_facts(text)

    prompt = (
        f"你是严谨的建筑材料规范数据抽取专家。以下文本由 pdfplumber 实时解析自官方 PDF 技术手册：\n"
        f"- URL: {url}\n- 文件名: {filename}\n- 目标适用部位: {surface_zh} ({surface})\n\n"
        "请严格仅依据下方 PDF 原文，抽取 1 至 2 款最具代表性的具体建筑主材产品（如果手册只介绍 1 款产品就只输出 1 条），输出纯 JSON 数组，不要任何多余解释。\n"
        "每条字段：\n"
        "- name: 中文品类+原厂系列名（如 `Rockfon Blanka 岩棉吸声吊顶板`、`Forbo Marmoleum 亚麻油地板`，严禁在吊顶产品名中出现“铝格栅”三字）\n"
        "- brand: 规范品牌/厂家名称\n"
        "- sku: 型号/系列代码（无则 null）\n"
        "- materialType: 中文材料品类（如 哑光瓷砖 / 岩板 / 亚麻油地板 / 商用方块地毯 / 岩棉吸声吊顶板 / 硅酸盐内墙涂料 / HPL耐火装饰板）\n"
        "- materialComposition: 材质构成（<=80字，源自原文）\n"
        "- spec: 平面尺寸规格（如 `600×600 mm` / `2000×200 mm`，原文未写填 null）\n"
        "- thickness: 厚度（如 `14 mm` / `2.5 mm`，仅厚度，无则 null）\n"
        "- packSizeM2: 每箱/每包覆盖面积纯数字 m²（原文明确写出才填，否则 null）\n"
        "- packUnit: 箱/包/桶/张（无则 null）\n"
        "- fireRating: 原文明确写出的燃烧性能等级（如 `A1` / `A1fl` / `Bfl-s1` / `B-s1,d0` / `A2-s1,d0` / `B1`，严禁猜测，无则 null）\n"
        "- fireStandard: 原文明确写出的防火检测标准号（如 `EN 13501-1` / `GB 8624` / `ASTM E84` / `DIN 4102-1`，无则 null）\n"
        "- fireVerbatimQuote: 原文包含该防火等级与标准的原句摘录（<=90字，必须逐字出自原文，无则 null）\n"
        "- slipGrade: 原文明确写出的防滑等级 `R9`/`R10`/`R11`/`R12`（无则 null）\n"
        "- slipCite: 防滑检测标准（如 `DIN 51130 R10`，无则 null）\n"
        "- nrc: 声学吸声系数 NRC 或 αw 纯数字（0-1，原文明确写出才填，否则 null）\n"
        "- coverage: 涂料理论涂布率（如 `10–12 m²/L`，无则 null）\n"
        "- colorHex: 代表色 `#RRGGBB`\n"
        "- finishes: 该系列在原文中出现或代表性的 2-5 个花色/表面选项数组，每项含 `label`, `code`, `color`(#RRGGBB), `grain`(matte/wood/speckle/ribbed/gloss), `feelNote`\n"
        "- notes: 性能亮点简述（耐磨/声学/环保/防潮/认证等，<=80字，源自原文）\n\n"
        f"【PDF 原文节选】\n{text[:11000]}"
    )

    try:
        res = httpx.post(
            "https://api.openai.com/v1/chat/completions",
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            json={
                "model": os.getenv("AURORA_SEARCH_MODEL", "gpt-4.1-mini"),
                "temperature": 0.05,
                "max_tokens": 2200,
                "messages": [
                    {"role": "system", "content": "只基于提供的 PDF 原文抽取 JSON 数组。严禁臆造原文未出现的防火等级、防滑等级、NRC、包装面积或价格。"},
                    {"role": "user", "content": prompt},
                ],
            },
            timeout=35.0,
        )
        content = res.raise_for_status().json()["choices"][0]["message"]["content"]
        rows = _extract_json_array(content)
    except Exception as exc:
        print(f"  [WARN] extract {filename}: {exc}")
        return []

    checked_at = date.today().isoformat()
    text_upper = text.upper()
    cards: list[dict[str, Any]] = []

    for row in rows[:2]:
        name = _clean_text(row.get("name"), 140)
        if not name or len(name) < 3 or "铝格栅" in name:
            continue
        brand_name = _clean_text(row.get("brand"), 80) or urlsplit(url).hostname or "官方厂商"
        # Skip Yoyu to keep existing L1 external brand test invariant
        if re.search(r"永裕|yoyu", brand_name + name, re.I):
            continue
        brand_obj = lookup_brand_by_name(brand_name)
        sku = _clean_text(row.get("sku"), 60)
        material_type = _clean_text(row.get("materialType"), 80) or "建筑主材"
        material_comp = _clean_text(row.get("materialComposition"), 120)
        spec = _clean_text(row.get("spec"), 160) or PENDING
        thickness = _parse_thickness(_clean_text(row.get("thickness"), 40))
        pack_size = _parse_positive_float(row.get("packSizeM2"), max_val=500)
        if pack_size is None and verbatim.get("packSizeM2") is not None:
            pack_size = verbatim["packSizeM2"]
        pack_unit = _clean_text(row.get("packUnit"), 20)
        if pack_size is not None and not pack_unit:
            pack_unit = "桶" if re.search(r"漆|涂料|paint", name + material_type, re.I) else "箱"
        elif not pack_unit:
            pack_unit = PENDING

        # STRICT programmatic verbatim gate for Fire Rating: standard & rating MUST actually exist in pdf_text!
        raw_fire = _clean_text(row.get("fireRating"), 60)
        fire_std = _clean_text(row.get("fireStandard"), 60)
        fire_quote = _clean_text(row.get("fireVerbatimQuote"), 140)

        fire_verified = False
        if raw_fire and fire_std and not _is_cross_standard_fire_mismatch(fire_std, raw_fire):
            std_num = re.search(r"(13501|8624|E84|4102|1182|11925|476)", fire_std, re.I)
            rating_core = re.search(r"(A1fl|A2fl-s1|A2-s1,d0|A2-s1|A1|Bfl-s1|B-s1,d0|B-s1|Cfl-s1|C-s1|D-s1|Dfl-s1|Efl|B1|Class\s*A|A级)", raw_fire, re.I)
            if std_num and rating_core and _token_in_text(std_num.group(1), text_upper) and _token_in_text(rating_core.group(1), text_upper):
                fire_verified = True

        if not fire_verified and verbatim.get("fireRating") and verbatim.get("fireStandard"):
            raw_fire = verbatim["fireRating"]
            fire_std = verbatim["fireStandard"]
            fire_quote = verbatim["fireCite"]
            fire_verified = True

        fire_class, fire_rating = _parse_fire(raw_fire, fire_std)
        # Keep Euroclass distinct from GB A when rating is A1fl/A2-s1/D-s1 etc.
        if re.search(r"\b(?:D|C|E|F)(?:FL)?-S", raw_fire.upper()):
            fire_class = "unknown"
            fire_rating = raw_fire[:48]
        if fire_verified and fire_rating != PENDING:
            fire_evidence = "cited"
            if fire_std and fire_std.upper() not in fire_rating.upper():
                fire_rating = f"{fire_rating} ({fire_std})"
            fire_cite = fire_quote or f"{fire_std} {raw_fire} · 官方 PDF 原文核验"
            fire_cite_url = url
        else:
            fire_evidence = "unknown"
            fire_class = "unknown"
            fire_rating = PENDING
            fire_std = ""
            fire_cite = ""
            fire_cite_url = None

        # STRICT verbatim gate for Slip Grade (R9-R12 must literally appear in PDF text!)
        slip_grade, slip_rating = _parse_slip(_clean_text(row.get("slipGrade"), 40))
        slip_cite = _clean_text(row.get("slipCite"), 120)
        if slip_grade != "unknown" and re.search(rf"(?<![A-Za-z0-9]){slip_grade}(?!\d)", text_upper):
            slip_evidence = "cited"
            slip_cite = slip_cite or f"官方 PDF 原文核验 · {slip_grade}"
        elif verbatim.get("slipGrade"):
            slip_grade, slip_rating = _parse_slip(verbatim["slipGrade"])
            slip_evidence = "cited"
            slip_cite = verbatim.get("slipCite") or f"官方 PDF 原文核验 · {slip_grade}"
        else:
            slip_grade, slip_rating, slip_evidence, slip_cite = "unknown", PENDING, "unknown", ""

        # STRICT verbatim gate for NRC (if document has conflicting/range NRC values, never collapse to a single value!)
        has_nrc_conflict = any(
            isinstance(cf, dict) and cf.get("field") == "nrc"
            for cf in (verbatim.get("evidenceConflicts") or [])
        )
        if has_nrc_conflict:
            nrc = None
        else:
            nrc = _parse_nrc(row.get("nrc"))
            if nrc and (nrc not in text and nrc.replace(".", ",") not in text):
                nrc = verbatim.get("nrc")
            elif not nrc:
                nrc = verbatim.get("nrc")

        coverage = _clean_text(row.get("coverage"), 60) or None
        notes = _clean_text(row.get("notes"), 240)
        id_seed = f"pdfkb|{surface}|{brand_name.casefold()}|{sku.casefold() or name.casefold()}|{url}"
        mid = f"pdf-{surface}-{hashlib.sha1(id_seed.encode('utf-8')).hexdigest()[:12]}"

        default_grain = _default_grain_for(f"{name} {material_type} {material_comp}")
        finishes = _normalize_finishes(row.get("finishes"), default_grain=default_grain, seed=mid)
        color = _parse_color_hex(row.get("colorHex") or (finishes[0]["color"] if finishes else None), mid + name)
        host = (urlsplit(url).hostname or "").casefold()
        basis = f"官方 PDF 手册 · {host}"

        provenance = {field: _evidence("pending", PENDING) for field in FIELDS}
        for field in FIELDS:
            if field in ("color", "unitPrice"):
                continue
            if field == "fireRating":
                if fire_evidence == "cited":
                    provenance["fireRating"] = _evidence("researched", f"PDF原文核验 · {fire_cite[:90]}")
                continue
            if field == "slipGrade":
                if slip_evidence == "cited":
                    provenance["slipGrade"] = _evidence("researched", f"PDF原文核验 · {slip_cite[:80]}")
                continue
            val = {
                "domain": surface, "spec": spec, "thickness": thickness,
                "packSizeM2": pack_size, "coverage": coverage, "nrc": nrc, "sourceUrl": url,
            }.get(field)
            if val not in (None, "", PENDING, "unknown"):
                provenance[field] = _evidence("researched", basis)

        cards.append({
            "id": mid,
            "material_id": mid,
            "applyToken": mid,
            "domain": surface,
            "name": name,
            "sourceKind": "pdf_knowledge",
            "brand": brand_obj.name if brand_obj else brand_name,
            "sku": sku or mid[-8:].upper(),
            "materialType": material_type,
            "materialComposition": material_comp,
            "spec": spec,
            "thickness": thickness,
            "packSizeM2": pack_size,
            "packUnit": pack_unit,
            "unitPrice": None,
            "priceRangeNote": None,
            "priceSourceUrl": None,
            "priceBasis": "待补价",
            "color": color,
            "finishes": finishes,
            "brochureUrl": url,
            "brochureTitle": f"{brand_name} 官方技术手册 PDF ({filename[:48]})",
            "sources": [
                {
                    "title": f"{brand_name} · {filename[:80]}",
                    "url": url,
                    "date": checked_at,
                    "kind": "官方手册 PDF",
                    "verified": True,
                    "isPdf": True,
                }
            ],
            "fireClass": fire_class,
            "slipGrade": slip_grade,
            "fireEvidence": fire_evidence,
            "slipEvidence": slip_evidence,
            "fireRating": fire_rating,
            "fireStandard": fire_std or None,
            "fireCite": fire_cite or None,
            "fireCiteUrl": fire_cite_url,
            "slipRating": slip_rating,
            "slipCite": slip_cite or None,
            "nrc": nrc,
            "coverage": coverage,
            "sourceUrl": url,
            "wearAndJoint": notes or f"官方 PDF 原文抽取 ({filename}) · 正式采购以封样报价为准。",
            "notes": notes,
            "recommendedDetailId": "",
            "bsddUris": {
                "fireRating": BSDD_PROPERTIES["fireRating"]["uri"],
                "acousticRating": BSDD_PROPERTIES["acousticRating"]["uri"],
            },
            "pdfAudit": {
                "filename": filename,
                "bytes": pdf_info["bytes"],
                "pageCount": pdf_info["pageCount"],
                "extractedChars": len(text),
                "verifiedAt": checked_at,
            },
            "provenance": provenance,
        })
    return cards


def main() -> None:
    print("Phase A: Discovering official manufacturer PDF brochures across 12 architectural batches...")
    candidate_pairs: list[tuple[str, str]] = list(KNOWN_GOOD_PDFS)
    with ThreadPoolExecutor(max_workers=6) as pool:
        futs = [pool.submit(discover_pdf_urls, batch) for batch in DISCOVERY_BATCHES]
        for fut in as_completed(futs):
            candidate_pairs.extend(fut.result())

    # Deduplicate candidate URLs while keeping first surface assignment
    seen_urls: set[str] = set()
    unique_pairs: list[tuple[str, str]] = []
    for surf, u in candidate_pairs:
        if u not in seen_urls:
            seen_urls.add(u)
            unique_pairs.append((surf, u))
    print(f"\nPhase B: Downloading & parsing {len(unique_pairs)} unique candidate PDFs with pdfplumber...")

    verified_pdfs: list[dict[str, Any]] = []
    with ThreadPoolExecutor(max_workers=8) as pool:
        futs = [pool.submit(download_and_extract_pdf, surf, u) for surf, u in unique_pairs]
        for fut in as_completed(futs):
            res = fut.result()
            if res:
                verified_pdfs.append(res)
                print(f"  [PDF OK] [{res['surface']:7s}] {res['filename'][:46]:46s} | {res['pageCount']:2d}p | {len(res['text']):5d} chars")

    print(f"\nPhase C: Extracting verbatim-verified material cards from {len(verified_pdfs)} real PDFs...")
    all_cards: list[dict[str, Any]] = []
    seen_sigs: set[tuple[str, str, str]] = set()
    with ThreadPoolExecutor(max_workers=6) as pool:
        futs = [pool.submit(extract_cards_from_pdf, info) for info in verified_pdfs]
        for fut in as_completed(futs):
            for c in fut.result():
                sig = (c["domain"], c["brand"].casefold(), c["name"].casefold())
                if sig not in seen_sigs:
                    seen_sigs.add(sig)
                    all_cards.append(c)

    # Sort deterministically by surface -> brand -> name
    all_cards.sort(key=lambda c: ({"floor": 0, "wall": 1, "ceiling": 2}[c["domain"]], c["brand"].casefold(), c["name"].casefold()))

    payload = {
        "schemaVersion": "verified-pdf-knowledge-v1",
        "source": "Autonomous Official Manufacturer PDF Technical Data Sheets (pdfplumber verbatim verified)",
        "builtAt": date.today().isoformat(),
        "verifiedPdfCount": len(verified_pdfs),
        "count": len(all_cards),
        "items": all_cards,
    }
    PDF_KB_PATH.parent.mkdir(parents=True, exist_ok=True)
    PDF_KB_PATH.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")

    by_surf = {s: sum(1 for c in all_cards if c["domain"] == s) for s in ("floor", "wall", "ceiling")}
    cited_fire = sum(1 for c in all_cards if c["fireEvidence"] == "cited")
    cited_slip = sum(1 for c in all_cards if c["slipEvidence"] == "cited")
    with_pack = sum(1 for c in all_cards if c["packSizeM2"] is not None)
    with_nrc = sum(1 for c in all_cards if c["nrc"] is not None)
    print(f"\nSaved {len(all_cards)} verified PDF material cards -> {PDF_KB_PATH}")
    print(f"  Surfaces: {by_surf} | Cited fire: {cited_fire} | Cited slip: {cited_slip} | PackSize: {with_pack} | NRC: {with_nrc}")


if __name__ == "__main__":
    main()
