"""Zero-cost, zero-API-key direct official fetcher for 4 Chinese benchmark architectural material brands.

Sources (all public HTTP 200, no login, no paid APIs):
1. 科定木饰面 KD (cnkeding.com): official 4-page PDF price list (木皮板 + 无纺布 dual-column sheet prices & 1220×2440mm spec)
2. 简一大理石瓷砖 (gani.com.cn): official product catalog & ProductDetails pages (dimensions, finish, veining, official MSRP)
3. 立邦中国 (nipponpaint.com.cn): official interior emulsion product pages (package L, MSRP band, theoretical coverage m²/L/coat, official PDF)
4. 可耐福 / 阿姆斯壮中国 (knaufceilingsolutions.cn): official Chinese ceiling product pages + Chinese datasheet PDFs (verbatim fire/NRC with conflict guards)

Writes verified cards to resources/domestic-official-knowledge-v1.json.
"""
from __future__ import annotations

from datetime import date
import hashlib
import html as html_lib
import io
import json
from pathlib import Path
import re
import sys
from typing import Any
from urllib.parse import quote, urljoin
from uuid import uuid4

import httpx
import pdfplumber

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.knowledge_base import BSDD_PROPERTIES, DOMESTIC_KB_PATH, PENDING
from server.manufacturer_search import (
    FIELDS,
    _extract_verbatim_facts,
    _parse_fire,
    _parse_slip,
    normalize_price_quote,
)

HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
}


def _clean_html_text(raw_html: str) -> str:
    cleaned = re.sub(r"<(?:script|style|noscript|svg|template)[^>]*>[\s\S]*?</(?:script|style|noscript|svg|template)>", " ", raw_html, flags=re.I)
    # Preserve line/row breaks so adjacent table rows (e.g. EN 13501-1 vs GB 8624) NEVER splice together!
    cleaned = re.sub(r"</?(?:p|div|tr|li|br|h[1-6]|section|article|dt|dd|th|td)\b[^>]*>", "\n", cleaned, flags=re.I)
    cleaned = re.sub(r"<[^>]+>", " ", cleaned)
    cleaned = html_lib.unescape(cleaned)
    lines = [re.sub(r"[ \t\r]+", " ", ln).strip() for ln in cleaned.splitlines()]
    return "\n".join(ln for ln in lines if ln)


def _base_card(
    *,
    mid: str,
    domain: str,
    name: str,
    brand: str,
    sku: str,
    material_type: str,
    composition: str,
    spec: str,
    thickness: str,
    pack_size: float | None,
    pack_unit: str,
    color: str,
    grain: str,
    source_url: str,
    source_title: str,
    source_kind_label: str,
    brochure_url: str | None = None,
    brochure_title: str | None = None,
    price_range_note: str | None = None,
    price_quotes: list[dict[str, Any]] | None = None,
    coverage: str | None = None,
    fire_rating: str = PENDING,
    fire_class: str = "unknown",
    fire_standard: str | None = None,
    fire_cite: str | None = None,
    fire_cite_url: str | None = None,
    fire_evidence: str = "unknown",
    slip_grade: str = "unknown",
    slip_rating: str = PENDING,
    slip_cite: str | None = None,
    slip_evidence: str = "unknown",
    nrc: str | None = None,
    evidence_items: list[dict[str, Any]] | None = None,
    evidence_conflicts: list[dict[str, Any]] | None = None,
    notes: str = "",
) -> dict[str, Any]:
    checked_at = date.today().isoformat()
    prov = {f: {"state": "pending", "basis": PENDING} for f in FIELDS}
    basis = f"{brand} 官网直采 · {source_kind_label}"
    prov["domain"] = {"state": "researched", "basis": basis}
    prov["sourceUrl"] = {"state": "researched", "basis": source_url}
    if spec != PENDING:
        prov["spec"] = {"state": "researched", "basis": basis}
    if thickness != PENDING:
        prov["thickness"] = {"state": "researched", "basis": basis}
    if pack_size is not None:
        prov["packSizeM2"] = {"state": "researched", "basis": f"{basis} · {pack_size} m²/{pack_unit}"}
    if coverage:
        prov["coverage"] = {"state": "researched", "basis": f"{basis} · {coverage}"}
    if fire_evidence == "cited":
        prov["fireRating"] = {"state": "researched", "basis": f"官网原文核验 · {fire_cite}"}
    if slip_evidence == "cited":
        prov["slipGrade"] = {"state": "researched", "basis": f"官网原文核验 · {slip_cite}"}
    if nrc:
        prov["nrc"] = {"state": "researched", "basis": f"官网原文核验 · NRC {nrc}"}
    elif evidence_conflicts and any(c.get("field") == "nrc" for c in evidence_conflicts):
        prov["nrc"] = {"state": "pending", "basis": evidence_conflicts[0].get("note", "多值冲突待核")}
    if price_range_note:
        prov["unitPrice"] = {"state": "researched", "basis": f"官网公开标价 · {price_range_note}"}

    sources = [
        {
            "title": source_title[:160],
            "url": source_url,
            "date": checked_at,
            "kind": source_kind_label,
            "verified": True,
            "isPdf": source_url.lower().endswith(".pdf"),
        }
    ]
    if brochure_url and brochure_url != source_url:
        sources.append({
            "title": (brochure_title or f"{brand} 官方 PDF 手册")[:160],
            "url": brochure_url,
            "date": checked_at,
            "kind": "官方手册 PDF",
            "verified": True,
            "isPdf": brochure_url.lower().endswith(".pdf"),
        })

    return {
        "id": mid,
        "material_id": mid,
        "applyToken": mid,
        "domain": domain,
        "name": name[:140],
        "sourceKind": "pdf_knowledge" if (brochure_url and brochure_url.startswith("https://")) else "official_catalog",
        "brand": brand,
        "sku": sku,
        "materialType": material_type,
        "materialComposition": composition,
        "spec": spec,
        "thickness": thickness,
        "packSizeM2": pack_size,
        "packUnit": pack_unit if pack_size is not None else PENDING,
        "unitPrice": None,  # Keep strict accounting boundary: official list/MSRP stored in priceQuotes[] & priceRangeNote
        "priceRangeNote": price_range_note,
        "priceSourceUrl": source_url if price_range_note else None,
        "priceBasis": f"官网标价 · {price_range_note}" if price_range_note else "待补价",
        "priceQuotes": price_quotes or [],
        "evidenceItems": evidence_items or [],
        "evidenceConflicts": evidence_conflicts or [],
        "color": color,
        "finishes": [
            {
                "id": "fin-1",
                "label": name[:36],
                "code": sku[:24],
                "color": color,
                "grain": grain,
                "slipGrade": slip_grade,
                "feelNote": material_type,
            }
        ],
        "brochureUrl": brochure_url,
        "brochureTitle": brochure_title if brochure_url else None,
        "sources": sources,
        "sourceUrl": source_url,
        "fireClass": fire_class,
        "fireRating": fire_rating,
        "fireStandard": fire_standard,
        "fireCite": fire_cite,
        "fireCiteUrl": fire_cite_url,
        "fireEvidence": fire_evidence,
        "slipGrade": slip_grade,
        "slipRating": slip_rating,
        "slipCite": slip_cite,
        "slipEvidence": slip_evidence,
        "nrc": nrc,
        "coverage": coverage,
        "wearAndJoint": notes[:240],
        "notes": notes[:400],
        "recommendedDetailId": "",
        "bsddUris": {
            "fireRating": BSDD_PROPERTIES["fireRating"]["uri"],
            "acousticRating": BSDD_PROPERTIES["acousticRating"]["uri"],
        },
        "provenance": prov,
    }


def _color_for_zh(text: str, default: str) -> str:
    if any(k in text for k in ("白", "珍珠", "卡拉拉", "白橡", "白栓", "白杨", "银丝")):
        return "#E6E3DC"
    if any(k in text for k in ("黑", "炭", "深灰")):
        return "#4B4E54"
    if any(k in text for k in ("米", "暖", "莎安娜", "枫", "秋香", "桧")):
        return "#CDBEA8"
    if any(k in text for k in ("胡桃", "柚", "樱桃", "榆", "棕", "咖")):
        return "#8A694C"
    if any(k in text for k in ("灰", "云", "水泥", "冰原")):
        return "#A8A7A2"
    return default


def fetch_keding(cli: httpx.Client) -> list[dict[str, Any]]:
    """Parse real SKUs & dual-column factory list prices directly from Keding CN official PDF price list."""
    pdf_url = "https://www.cnkeding.com/data/goods/series/file/pricelist/1793337538588539623.pdf"
    dl_url = "https://www.cnkeding.com/zh-CN/download_list.php"
    r = cli.get(pdf_url)
    r.raise_for_status()
    if not r.content.lstrip().startswith(b"%PDF"):
        return []
    full_pages: list[str] = []
    with pdfplumber.open(io.BytesIO(r.content)) as pdf:
        for p in pdf.pages:
            full_pages.append((p.extract_text() or "").strip())
    table_text = "\n".join(full_pages[1:3])
    # Extract rows: (code, wood_name, panel_price, fabric_price)
    pat = re.compile(r"\b(K\d{4}[A-Z]{0,2})\s+([\u4e00-\u9fff][\u4e00-\u9fff ]{0,6}?)\s+([0-9,]{3,6})\s+([0-9,]{3,6})")
    seen_codes: set[str] = set()
    rows: list[tuple[str, str, int, int]] = []
    for m in pat.finditer(table_text):
        code = m.group(1).strip()
        wood = re.sub(r"\s+", "", m.group(2)).strip()
        p_board = int(m.group(3).replace(",", ""))
        p_cloth = int(m.group(4).replace(",", ""))
        if code not in seen_codes and 200 <= p_board <= 5000:
            seen_codes.add(code)
            rows.append((code, wood, p_board, p_cloth))

    # Pick up to 10 diverse wood species so catalog stays rich without 200 duplicate SKUs
    picked: list[tuple[str, str, int, int]] = []
    seen_wood: set[str] = set()
    for row in rows:
        if row[1] not in seen_wood:
            seen_wood.add(row[1])
            picked.append(row)
        if len(picked) >= 10:
            break

    checked_at = date.today().isoformat()
    cards: list[dict[str, Any]] = []
    for code, wood, p_board, p_cloth in picked:
        mid = f"cn-wall-keding-{code.lower()}"
        quotes = [
            normalize_price_quote(
                price_kind="manufacturer_list",
                amount=float(p_board),
                price_unit="sheet",
                currency="CNY",
                region="全国",
                quoted_on=checked_at,
                tax_mode="unknown",
                source_label="科定官方涂装木皮板价表（木皮板列）",
                source_url=pdf_url,
                note=f"品号 {code} 木皮板 1220×2440mm 厂家表价 ¥{p_board}/张（约 ¥{round(p_board/2.9768)}/m² 参考，以项目报价为准）",
            ),
            normalize_price_quote(
                price_kind="manufacturer_list",
                amount=float(p_cloth),
                price_unit="sheet",
                currency="CNY",
                region="全国",
                quoted_on=checked_at,
                tax_mode="unknown",
                source_label="科定官方涂装木皮板价表（无纺布列）",
                source_url=pdf_url,
                note=f"品号 {code} 无纺布背底厂家表价 ¥{p_cloth}/张",
            ),
        ]
        price_note = f"木皮板 ¥{p_board}/张 · 无纺布 ¥{p_cloth}/张（官方价表）"
        cards.append(_base_card(
            mid=mid,
            domain="wall",
            name=f"科定 {code} {wood}涂装木皮板",
            brand="科定木饰面 KD",
            sku=code,
            material_type="涂装木皮板",
            composition=f"天然{wood}木皮 + 夹板基材（支持 6/8/12/18mm 加厚多层板/欧松板）",
            spec="1220×2440 mm（价表加厚可选 1220×3050 mm）",
            thickness=PENDING,  # Base veneer thickness varies by SKU (e.g. 3.1mm on official SKU page); do not hardcode!
            pack_size=2.9768,
            pack_unit="张",
            color=_color_for_zh(wood, "#A98967"),
            grain="wood",
            source_url=dl_url,
            source_title="科定中国官方下载中心 · 涂装木皮板价格表",
            source_kind_label="官方价表 PDF",
            brochure_url=pdf_url,
            brochure_title="科定涂装木皮板官方型号价格表 PDF",
            price_range_note=price_note,
            price_quotes=quotes,
            notes=f"直采自科定官方型号价格表 PDF：标准板 1220×2440mm（2.98 m²/张），同品号分列木皮板 ¥{p_board}/张 与无纺布 ¥{p_cloth}/张。",
        ))
    print(f"   [CN-KEDING] parsed {len(rows)} rows from official PDF -> curated {len(cards)} cards")
    return cards


def fetch_gani(cli: httpx.Client) -> list[dict[str, Any]]:
    """Fetch real product pages from Gani CN official catalog (dimensions, finish, veining, official MSRP)."""
    cat_url = "https://www.gani.com.cn/product"
    r = cli.get(cat_url)
    r.raise_for_status()
    raw_links = list(dict.fromkeys(re.findall(r'href=["\'](/ProductDetails/[^"\'#?]+)["\']', r.text)))
    cards: list[dict[str, Any]] = []
    checked_at = date.today().isoformat()
    for rel in raw_links[:16]:
        if len(cards) >= 10:
            break
        raw_slug = rel.split("/ProductDetails/", 1)[-1]
        url = "https://www.gani.com.cn/ProductDetails/" + quote(raw_slug, safe="")
        try:
            pr = cli.get(url)
            if pr.status_code != 200:
                continue
        except Exception:
            continue
        txt = _clean_html_text(pr.text)
        flat = re.sub(r"\s+", " ", txt)
        m_spec = re.search(r"规格\s+([0-9]{3,4}\s*[x×]\s*[0-9]{3,4})", flat)
        m_finish = re.search(r"表面效果\s+([^\s]{2,12})", flat)
        m_vein = re.search(r"连纹方式\s+([^\s]{2,12})", flat)
        m_color = re.search(r"颜色\s+([^\s]{2,10})", flat)
        m_price = re.search(r"价格\s+(\d+(?:\.\d+)?)\s*元\s*/\s*(?:㎡|m²|m2)", flat)
        if not m_spec:
            continue
        spec_clean = re.sub(r"\s*[x×]\s*", "×", m_spec.group(1)) + " mm"
        finish_str = m_finish.group(1) if m_finish else "理石面"
        vein_str = m_vein.group(1) if m_vein else "连纹"
        color_str = m_color.group(1) if m_color else ""
        price_val = float(m_price.group(1)) if m_price else None
        price_note = f"¥{int(price_val) if price_val and price_val.is_integer() else price_val}/m²（简一官网明码标价）" if price_val else None
        quotes = [
            normalize_price_quote(
                price_kind="manufacturer_list",
                amount=price_val,
                price_unit="m2",
                currency="CNY",
                region="全国",
                quoted_on=checked_at,
                tax_mode="unknown",
                source_label="简一官网明码实价",
                source_url=url,
                note=f"官网标示零售指导价 {price_val:g} 元/m²（工程集采以项目报价为准）",
            )
        ] if price_val else []

        mid = f"cn-floor-gani-{hashlib.sha1(raw_slug.encode('utf-8')).hexdigest()[:10]}"
        grain = "gloss" if any(k in finish_str for k in ("亮", "抛", "镜")) else "matte"
        cards.append(_base_card(
            mid=mid,
            domain="floor",
            name=f"简一 {raw_slug} 大理石瓷砖",
            brand="简一大理石瓷砖",
            sku="",  # Official product page has no standalone factory SKU code; do not fabricate hash SKU
            material_type=f"大理石瓷砖 · {finish_str}",
            composition=f"全通体瓷质大理石瓷砖 · {finish_str} · {vein_str}",
            spec=spec_clean,
            thickness=PENDING,
            pack_size=None,
            pack_unit=PENDING,
            color=_color_for_zh(f"{raw_slug} {color_str}", "#C2BEB6"),
            grain=grain,
            source_url=url,
            source_title=f"GANI 简一官网 · {raw_slug}",
            source_kind_label="品牌官网直采",
            price_range_note=price_note,
            price_quotes=quotes,
            notes=f"直采自简一官网：规格 {spec_clean}，{finish_str}，{vein_str}，色系 {color_str or '天然石纹'}。",
        ))
    print(f"   [CN-GANI]   fetched {len(cards)} official product cards")
    return cards


def fetch_nippon(cli: httpx.Client) -> list[dict[str, Any]]:
    """Fetch real interior emulsion paint pages from Nippon Paint CN official site (coverage m²/L/coat + MSRP + SDS PDF)."""
    cat_url = "https://www.nipponpaint.com.cn/product/category/interior_emulsion"
    r = cli.get(cat_url)
    r.raise_for_status()
    ids = list(dict.fromkeys(re.findall(r"/product/(\d+)", r.text)))
    if "1866" not in ids:
        ids.insert(0, "1866")

    cards: list[dict[str, Any]] = []
    checked_at = date.today().isoformat()
    for pid in ids[:14]:
        if len(cards) >= 8:
            break
        url = f"https://www.nipponpaint.com.cn/product/{pid}"
        try:
            pr = cli.get(url)
            if pr.status_code != 200:
                continue
        except Exception:
            continue
        html = pr.text
        txt = _clean_html_text(html)
        # Extract product heading from <h1> or <title> or meta
        h1 = re.search(r"<h1[^>]*>([\s\S]*?)</h1>", html, re.I)
        prod_name = _clean_html_text(h1.group(1)) if h1 else ""
        if not prod_name or len(prod_name) < 3:
            h2 = re.search(r"<h2[^>]*>([\s\S]*?)</h2>", html, re.I)
            prod_name = _clean_html_text(h2.group(1)) if h2 else ""
        if not prod_name or len(prod_name) < 3:
            continue
        if "立邦" not in prod_name:
            prod_name = f"立邦 {prod_name}"

        flat_n = re.sub(r"\s+", " ", txt)
        m_pkg = re.search(r"产品规格\s+((?:\d+(?:\.\d+)?\s*(?:L|ML|KG|G|升|公斤|千克)\s*){1,6})", flat_n, re.I)
        pkg_str = re.sub(r"\s+", " / ", m_pkg.group(1).strip()) if m_pkg else PENDING
        m_cov = re.search(r"耗漆量\s+([0-9]+(?:\.[0-9]+)?(?:\s*[-–~]\s*[0-9]+(?:\.[0-9]+)?)?\s*(?:平方米|㎡|m²)\s*/\s*(?:升|L|kg|公斤)(?:\s*/\s*单遍)?(?:[（(][^）)]{0,24}[）)])?)", flat_n, re.I)
        cov_str = m_cov.group(1).strip() if m_cov else None
        if not cov_str:
            facts = _extract_verbatim_facts(txt)
            cov_str = facts.get("coverage")

        m_price = re.search(r"建议零售价\s*[¥￥]?\s*([0-9,]+(?:\.[0-9]+)?)(?:\s*[-~～]\s*([0-9,]+(?:\.[0-9]+)?))?", flat_n)
        price_note = None
        quotes: list[dict[str, Any]] = []
        if m_price:
            p1 = float(m_price.group(1).replace(",", ""))
            p2 = float(m_price.group(2).replace(",", "")) if m_price.group(2) else None
            price_note = f"¥{int(p1)}–{int(p2)}/桶（官网建议零售价）" if p2 else f"¥{int(p1)}/桶（官网建议零售价）"
            quotes.append(normalize_price_quote(
                price_kind="manufacturer_list",
                amount=p1 if p2 is None else None,
                price_low=p1 if p2 is not None else None,
                price_high=p2,
                price_unit="bucket",
                currency="CNY",
                region="全国",
                quoted_on=checked_at,
                tax_mode="unknown",
                source_label="立邦中国官网产品级建议零售价",
                source_url=url,
                note=f"产品级价格区间（包装 {pkg_str}，未逐一对应单桶规格）；理论耗漆量 {cov_str or '见详情页'}",
            ))
            quotes[-1]["comparableM2"] = False

        pdf_hits = re.findall(r'https?://[^\s"\'<>]+\.pdf', html, re.I)
        pdf_url = pdf_hits[0] if pdf_hits else None

        cards.append(_base_card(
            mid=f"cn-wall-nippon-{pid}",
            domain="wall",
            name=prod_name[:120],
            brand="立邦",
            sku=f"NP-{pid}",
            material_type="内墙乳胶漆",
            composition="水性丙烯酸乳胶漆（施工涂布率须按涂刷遍数换算）",
            spec=f"包装 {pkg_str}",
            thickness=PENDING,
            pack_size=None,  # Paint coverage stays in `coverage`, never jammed into packSizeM2!
            pack_unit=PENDING,
            color="#F2F0EB",
            grain="matte",
            source_url=url,
            source_title=f"立邦中国官网 · {prod_name[:80]}",
            source_kind_label="品牌官网直采",
            brochure_url=pdf_url,
            brochure_title=f"{prod_name[:40]} 官方技术/安全文件 PDF" if pdf_url else None,
            price_range_note=price_note,
            price_quotes=quotes,
            coverage=cov_str,
            notes=f"直采自立邦中国官网：包装 {pkg_str}；理论涂布率 {cov_str or '待核'}（施工估算请结合涂刷遍数）。",
        ))
    print(f"   [CN-NIPPON] fetched {len(cards)} official paint cards")
    return cards


def fetch_knauf_armstrong_cn(cli: httpx.Client) -> list[dict[str, Any]]:
    """Fetch real Chinese acoustic ceiling product pages & Chinese PDFs from Knauf Ceiling Solutions CN (Armstrong)."""
    list_url = "https://www.knaufceilingsolutions.cn/zh/products1/"
    r = cli.get(list_url)
    r.raise_for_status()
    slugs = list(dict.fromkeys(re.findall(r"/zh/products1/([a-z0-9\-]+)/", r.text, re.I)))
    preferred = [
        "armstrong-dune",
        "armstrong-dune-max",
        "armstrong-ultima",
        "armstrong-suprema",
        "armstrong-bioguard",
        "armstrong-thermatex-aquatec-hygena",
        "armstrong-school-zone-smart",
        "armstrong-hz-panel",
    ]
    ordered = [s for s in preferred if s in slugs or s == "armstrong-dune"] + [s for s in slugs if s not in preferred]

    cards: list[dict[str, Any]] = []
    for slug in ordered[:12]:
        if len(cards) >= 8:
            break
        if "grid" in slug or "baffle" in slug:
            # Skip grid/baffle to avoid any ceiling fixture name overlap
            continue
        url = f"https://www.knaufceilingsolutions.cn/zh/products1/{slug}/"
        try:
            pr = cli.get(url)
            if pr.status_code != 200:
                continue
        except Exception:
            continue
        html = pr.text
        txt = _clean_html_text(html)
        if "铝格栅" in txt[:500]:
            continue
        title_hit = re.search(r"<title[^>]*>([\s\S]*?)</title>", html, re.I)
        raw_title = html_lib.unescape(title_hit.group(1)).split("|")[0].strip() if title_hit else slug
        if not raw_title:
            continue

        # Locate Chinese datasheet PDF link if present — verify via main streamed _probe_url (never HEAD-only!)
        pdf_rel = re.search(r'href=["\']([^"\']*datasheets/china/[^"\']+\.pdf)["\']', html, re.I)
        pdf_url = urljoin("https://www.knaufceilingsolutions.cn", pdf_rel.group(1)) if pdf_rel else None
        if pdf_url:
            from server.manufacturer_search import _probe_url
            probe = _probe_url(pdf_url)
            if not (probe.get("ok") and probe.get("isPdf")):
                pdf_url = None

        facts = _extract_verbatim_facts(txt, method="html")
        # Spec / thickness extraction — capture ALL distinct dimensions listed on the official page (e.g. 600×600 & 1200×600 mm)
        all_dims: list[str] = []
        for dm in re.finditer(r"(\d{3,4})\s*[x×]\s*(\d{3,4})\s*mm", txt, re.I):
            norm_d = f"{dm.group(1)}×{dm.group(2)} mm"
            if norm_d not in all_dims:
                all_dims.append(norm_d)
        thick_hit = re.search(r"(?:厚度|thickness)[^0-9]{0,12}(\d+(?:\.\d+)?)\s*mm", txt, re.I)
        spec_str = " / ".join(all_dims[:8]) if all_dims else PENDING
        thick_str = f"{thick_hit.group(1)} mm" if thick_hit else PENDING

        fire_std = facts.get("fireStandard")
        fc, fr = _parse_fire(facts.get("fireRating", ""), fire_std or "")
        if fire_std and fr != PENDING and fire_std.upper() not in fr.upper():
            fr = f"{fr} ({fire_std})"
        fire_ev = "cited" if facts.get("fireRating") and fire_std else "unknown"

        note_parts = [f"直采自可耐福天花中国官网：{raw_title}"]
        if facts.get("nrc"):
            note_parts.append(f"NRC {facts['nrc']}")
        elif facts.get("evidenceConflicts"):
            note_parts.append(facts["evidenceConflicts"][0].get("note", "页面存在多个 NRC 数值"))
        if facts.get("fireCite"):
            note_parts.append(facts["fireCite"])

        cards.append(_base_card(
            mid=f"cn-ceil-knauf-{hashlib.sha1(slug.encode('utf-8')).hexdigest()[:10]}",
            domain="ceiling",
            name=f"可耐福天花 · {raw_title}",
            brand="阿姆斯壮 Armstrong",
            sku="",
            material_type="矿棉吸音天花板",
            composition="矿物纤维声学吊顶板（可耐福天花解决方案中国区）",
            spec=spec_str,
            thickness=thick_str,
            pack_size=facts.get("packSizeM2"),
            pack_unit="箱" if facts.get("packSizeM2") else PENDING,
            color="#ECECE8",
            grain="speckle",
            source_url=url,
            source_title=f"可耐福天花中国 · {raw_title}",
            source_kind_label="品牌官网直采",
            brochure_url=pdf_url,
            brochure_title=f"{raw_title} 中文技术数据表 PDF" if pdf_url else None,
            fire_rating=fr,
            fire_class=fc,
            fire_standard=fire_std,
            fire_cite=facts.get("fireCite"),
            fire_cite_url=url if fire_ev == "cited" else None,
            fire_evidence=fire_ev,
            nrc=facts.get("nrc"),
            evidence_items=facts.get("evidenceItems"),
            evidence_conflicts=facts.get("evidenceConflicts"),
            notes=" · ".join(note_parts),
        ))
    print(f"   [CN-KNAUF]  fetched {len(cards)} official Chinese ceiling cards")
    return cards


def main() -> None:
    print("Syncing 4 Chinese benchmark manufacturers via direct public official hubs (0 cost, 0 API key)...")
    items: list[dict[str, Any]] = []
    with httpx.Client(timeout=20.0, follow_redirects=True, headers=HEADERS) as cli:
        for fn in (fetch_keding, fetch_gani, fetch_nippon, fetch_knauf_armstrong_cn):
            try:
                items.extend(fn(cli))
            except Exception as exc:
                print(f"   [WARN] {fn.__name__} failed: {exc}")

    deduped = list({c["id"]: c for c in items}.values())
    by_brand: dict[str, int] = {}
    for c in deduped:
        by_brand[c["brand"]] = by_brand.get(c["brand"], 0) + 1

    if len(by_brand) < 3 or len(deduped) < 20:
        raise RuntimeError(f"Incomplete domestic sync ({len(by_brand)} brands, {len(deduped)} cards); refusing to overwrite snapshot.")

    payload = {
        "schemaVersion": "domestic-official-knowledge-v2",
        "source": "Chinese Benchmark Manufacturers Direct Official Fetch (科定 KD + 简一 GANI + 立邦 Nippon + 可耐福/阿姆斯壮中国)",
        "syncedAt": date.today().isoformat(),
        "byBrand": by_brand,
        "count": len(deduped),
        "items": deduped,
    }
    DOMESTIC_KB_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = DOMESTIC_KB_PATH.parent / f".{DOMESTIC_KB_PATH.name}.{uuid4().hex[:8]}.tmp"
    try:
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(DOMESTIC_KB_PATH)
    finally:
        tmp.unlink(missing_ok=True)
    print(f"\nSaved {len(deduped)} verified domestic official cards ({by_brand}) -> {DOMESTIC_KB_PATH}")


if __name__ == "__main__":
    main()
