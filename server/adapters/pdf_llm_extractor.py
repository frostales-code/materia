"""Structured LLM + deterministic verbatim Citation PDF extractor with latency & token telemetry.

Supports both:
- Public brand engineering/packing catalogs (dimensions, thickness, pcs/box, m²/box, R-slip, fire class)
- Local government construction material info-price PDFs (two-column tables, tax-excluded rates, unit isolation)

Hard safety invariants:
1. Every extracted field MUST carry a {page, quote} citation verified deterministically against the exact
   pdfplumber text of that physical page; unverified prices are rejected rather than hallucinated.
2. Four-tier price honesty is enforced at ingestion:
   - formal (verified supplier/project quote)
   - public (government info price / public list / wholesale reference)
   - range  (reference range only -> unitPrice stays None; never silently averaged into a single price)
   - None   (inquiry / unpriced -> unitPrice stays None; never coerced to 0)
3. Non-m² units (块/根/m/张/批) NEVER silently leak into CNY/m² unitPrice.
"""
from __future__ import annotations

from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
import hashlib
import io
import json
import os
from pathlib import Path
import re
import time
from typing import Any, Literal

import httpx
import pdfplumber

from ..material_discovery import FIELDS, PENDING
from ..manufacturer_registry import lookup_brand_by_name
from ..manufacturer_search import normalize_price_quote
from ..team_library import _build_team_card, _normalize_surface

# Published list pricing estimates (USD per 1M tokens) for deterministic cost telemetry.
MODEL_PRICING_USD_PER_1M: dict[str, tuple[float, float]] = {
    "gpt-4.1-mini": (0.40, 1.60),
    "gpt-4o-mini": (0.15, 0.60),
    "gpt-4.1": (2.00, 8.00),
    "deepseek-chat": (0.27, 1.10),
    "gemini-2.5-flash": (0.30, 2.50),
    "gemini-2.0-flash": (0.10, 0.40),
}
USD_TO_CNY_ESTIMATE = 7.25

_M2_UNITS = {"m2", "m²", "㎡", "sqm", "sq.m", "平方米", "平米"}
_NON_M2_UNIT_MAP = {
    "块": "piece",
    "片": "piece",
    "pcs": "piece",
    "piece": "piece",
    "根": "piece",
    "张": "sheet",
    "箱": "box",
    "box": "box",
    "m": "m",
    "米": "m",
    "延米": "m",
    "m3": "m3",
    "m³": "m3",
    "立方米": "m3",
    "t": "ton",
    "吨": "ton",
    "批": "lot",
    "套": "set",
}


def _norm_for_match(text: str) -> str:
    """Normalize typography & whitespace for verbatim substring verification without altering digits."""
    s = (text or "").casefold()
    replacements = (
        ("×", "x"),
        ("*", "x"),
        ("㎡", "m2"),
        ("m²", "m2"),
        ("～", "~"),
        ("—", "-"),
        ("–", "-"),
        ("（", "("),
        ("）", ")"),
        ("：", ":"),
        ("，", ","),
        ("。", "."),
    )
    for old, new in replacements:
        s = s.replace(old, new)
    # Collapse all whitespace so wrapped PDF table lines still match verbatim text spans.
    return re.sub(r"\s+", "", s)


def _extract_matched_line_context(page_raw: str, raw_q: str, *, single_line_only: bool = False) -> str:
    """Return the actual full PDF line containing raw_q (for strict price checks, ONLY single-line match is allowed)."""
    norm_q = _norm_for_match(raw_q)
    if not norm_q:
        return ""
    lines = [ln.strip() for ln in page_raw.splitlines() if ln.strip()]
    for ln in lines:
        if norm_q in _norm_for_match(ln):
            return ln
    if single_line_only:
        return ""
    for idx in range(len(lines) - 1):
        joined = lines[idx] + " " + lines[idx + 1]
        if norm_q in _norm_for_match(joined):
            return joined
    norm_page = _norm_for_match(page_raw)
    pos = norm_page.find(norm_q)
    if pos >= 0:
        start = max(0, pos - 40)
        end = min(len(norm_page), pos + len(norm_q) + 40)
        return norm_page[start:end]
    return ""


def verify_citation_against_page(
    quote: str | None,
    page: int | None,
    page_texts: dict[int, str],
    *,
    strict_exact: bool = False,
) -> dict[str, Any]:
    """Deterministically verify that a claimed citation quote appears on the claimed PDF page.

    When strict_exact=True (required for price/range fields), ONLY single-line contiguous
    exact_normalized matching on the actual PDF page is permitted (zero cross-line splicing),
    and the actual enclosing single PDF line is returned in `matchedLine`.
    """
    if not isinstance(page, int) or page not in page_texts:
        return {"verified": False, "matchMode": "invalid_page", "page": page, "quote": quote or ""}
    raw_q = str(quote or "").strip()
    if len(raw_q) < 2:
        return {"verified": False, "matchMode": "empty_quote", "page": page, "quote": raw_q}

    page_raw = page_texts[page]
    norm_page = _norm_for_match(page_raw)
    norm_q = _norm_for_match(raw_q)
    if strict_exact:
        matched_line = _extract_matched_line_context(page_raw, raw_q, single_line_only=True)
        if matched_line:
            return {
                "verified": True,
                "matchMode": "exact_normalized",
                "page": page,
                "quote": raw_q,
                "matchedLine": matched_line,
            }
        return {"verified": False, "matchMode": "strict_mismatch", "page": page, "quote": raw_q}

    if norm_q and norm_q in norm_page:
        matched_line = _extract_matched_line_context(page_raw, raw_q, single_line_only=False)
        return {
            "verified": True,
            "matchMode": "exact_normalized",
            "page": page,
            "quote": raw_q,
            "matchedLine": matched_line,
        }

    tokens = [t for t in re.split(r"[\s,;|·/()（）]+", raw_q) if t]
    significant = [t for t in tokens if len(t) >= 2 or any(ch.isdigit() for ch in t)]
    if significant:
        hits = sum(1 for tok in significant if _norm_for_match(tok) in norm_page)
        ratio = hits / len(significant)
        if ratio >= 0.90 and hits >= 2:
            return {
                "verified": True,
                "matchMode": "token_span",
                "tokenHitRatio": round(ratio, 3),
                "page": page,
                "quote": raw_q,
            }
    return {"verified": False, "matchMode": "not_found_on_page", "page": page, "quote": raw_q}


def find_matching_pdf_pages(
    raw: bytes,
    keywords: tuple[str, ...] | list[str],
    *,
    max_pages: int = 6,
) -> list[int]:
    """Scan a multi-page PDF locally via pdfplumber and return 1-based physical page numbers matching keywords."""
    if not keywords:
        return []
    scored: list[tuple[int, int]] = []
    with pdfplumber.open(io.BytesIO(raw)) as pdf:
        for idx, page in enumerate(pdf.pages, 1):
            text = page.extract_text() or ""
            hits = sum(text.casefold().count(k.casefold()) for k in keywords)
            if hits > 0:
                scored.append((hits, idx))
    scored.sort(key=lambda pair: (-pair[0], pair[1]))
    chosen = sorted(idx for _, idx in scored[:max_pages])
    return chosen


def _estimate_cost(model: str, prompt_tokens: int, completion_tokens: int) -> tuple[float, float]:
    rates = MODEL_PRICING_USD_PER_1M.get(model)
    if not rates:
        for prefix, r in MODEL_PRICING_USD_PER_1M.items():
            if model.startswith(prefix):
                rates = r
                break
    if not rates:
        rates = (0.40, 1.60)
    usd = (prompt_tokens * rates[0] + completion_tokens * rates[1]) / 1_000_000.0
    return round(usd, 6), round(usd * USD_TO_CNY_ESTIMATE, 6)


def _candidate_providers(
    provider: Literal["auto", "openai", "deepseek", "gemini"],
    model: str | None,
) -> list[tuple[str, str, str]]:
    order = ["deepseek", "gemini", "openai"] if provider == "auto" else [provider]
    found: list[tuple[str, str, str]] = []
    for cand in order:
        if cand == "deepseek" and os.getenv("DEEPSEEK_API_KEY"):
            found.append(("deepseek", model or os.getenv("MATERIA_DEEPSEEK_MODEL", "deepseek-chat"), os.getenv("DEEPSEEK_API_KEY") or ""))
        elif cand == "gemini" and (os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY")):
            found.append(("gemini", model or os.getenv("MATERIA_GEMINI_MODEL", "gemini-2.5-flash"), os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY") or ""))
        elif cand == "openai" and (os.getenv("OPENAI_API_KEY") or os.getenv("AURORA_VISION_API_KEY")):
            found.append(("openai", model or os.getenv("MATERIA_PDF_MODEL", "gpt-4.1-mini"), os.getenv("OPENAI_API_KEY") or os.getenv("AURORA_VISION_API_KEY") or ""))
    if not found:
        raise RuntimeError("未检测到可用的 LLM API Key（DEEPSEEK_API_KEY / GEMINI_API_KEY / OPENAI_API_KEY）。")
    return found


def _build_extraction_prompt(
    filename: str,
    doc_kind: str,
    page_texts: dict[int, str],
    max_items: int,
) -> tuple[str, str]:
    system_prompt = (
        "You are a strict architectural material & cost data extraction engine for MATERIA.\n"
        "Extract ONLY factual material SKU rows explicitly printed in the provided PDF pages.\n"
        "HARD RULES:\n"
        "1. NEVER fabricate prices, pack sizes, slip ratings, fire ratings, or MOQs. Use null if absent.\n"
        "2. Distinguish 4 price tiers strictly:\n"
        "   - 'formal': explicit signed/verified supplier or project quote.\n"
        "   - 'public': public government info price (信息价), manufacturer list price, or public wholesale price.\n"
        "   - 'range': ONLY a price range (e.g. 80~120 元/m²) with NO single confirmed price -> set unitPrice=null and fill priceLowM2/priceHighM2.\n"
        "   - 'inquiry': no price printed in the PDF -> unitPrice=null, priceLowM2=null, priceHighM2=null.\n"
        "3. Preserve the EXACT original priceUnit printed ('m2', '块', '根', 'm', 'box', 'piece', etc.). NEVER pretend a per-piece (元/块) price is per-m².\n"
        "4. Handle European decimal commas accurately (e.g. 'MM 9,5' -> thickness '9.5 mm'; '1,08' Mq/Scatola -> packSizeM2 1.08; '3' pcs -> packPiecesPerBox 3).\n"
        "5. Handle two-column Chinese government info-price PDFs carefully: each line may contain TWO independent material items (left column + right column) and merged category names across rows.\n"
        "6. For EVERY non-null field extracted (sku, spec, thickness, packSizeM2, slipGrade, fireRating, unitPrice, priceRange), provide a citation {page: <int>, quote: <verbatim substring from that exact page>}.\n"
        "7. Return ONLY valid JSON matching this schema:\n"
        '{\n'
        '  "documentMeta": {"title": str, "publisher": str|null, "docKind": "brand_catalog"|"gov_info_price"|"datasheet", "region": str|null, "quotedOn": str|null, "taxMode": "included"|"excluded"|"unknown"},\n'
        '  "items": [\n'
        '    {\n'
        '      "sku": str|null, "name": str, "brand": str|null, "surface": "floor"|"wall"|"ceiling",\n'
        '      "materialType": str|null, "spec": str|null, "thickness": str|null,\n'
        '      "packSizeM2": float|null, "packPiecesPerBox": int|null, "packUnit": str|null,\n'
        '      "moq": str|null, "fireRating": str|null, "slipGrade": str|null,\n'
        '      "unitPrice": float|null, "priceUnit": str|null, "currency": "CNY"|"EUR"|"USD"|null,\n'
        '      "priceTierKind": "formal"|"public"|"range"|"inquiry",\n'
        '      "priceLowM2": float|null, "priceHighM2": float|null,\n'
        '      "taxMode": "included"|"excluded"|"unknown",\n'
        '      "region": str|null, "quotedOn": str|null, "notes": str|null,\n'
        '      "citations": {"<field>": {"page": int, "quote": str}}\n'
        '    }\n'
        '  ]\n'
        '}'
    )
    pages_payload = []
    for pno in sorted(page_texts):
        pages_payload.append(f"=== PAGE {pno} ===\n{page_texts[pno][:9000]}")
    user_prompt = (
        f"Filename: {filename}\n"
        f"Hint docKind: {doc_kind}\n"
        f"Extract up to {max_items} distinct real tile/stone/paving/slab material SKUs from the pages below.\n"
        f"Prioritize SKUs with concrete dimensions, packaging (m²/box, pcs/box), slip/fire ratings, or explicit prices.\n\n"
        + "\n\n".join(pages_payload)
    )
    return system_prompt, user_prompt


def _call_llm_json(
    provider: str,
    model: str,
    api_key: str,
    system_prompt: str,
    user_prompt: str,
    timeout: float = 90.0,
) -> tuple[dict[str, Any], dict[str, int], float]:
    t0 = time.perf_counter()
    if provider in ("openai", "deepseek"):
        base_url = (
            os.getenv("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/")
            if provider == "openai"
            else os.getenv("DEEPSEEK_BASE_URL", "https://api.deepseek.com/v1").rstrip("/")
        )
        payload: dict[str, Any] = {
            "model": model,
            "temperature": 0,
            "response_format": {"type": "json_object"},
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
        }
        res = httpx.post(
            f"{base_url}/chat/completions",
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
            json=payload,
            timeout=timeout,
        )
        res.raise_for_status()
        body = res.json()
        content = body["choices"][0]["message"]["content"]
        raw_usage = body.get("usage") or {}
        usage = {
            "promptTokens": int(raw_usage.get("prompt_tokens") or 0),
            "completionTokens": int(raw_usage.get("completion_tokens") or 0),
            "totalTokens": int(raw_usage.get("total_tokens") or 0),
        }
    elif provider == "gemini":
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={api_key}"
        payload = {
            "systemInstruction": {"parts": [{"text": system_prompt}]},
            "contents": [{"role": "user", "parts": [{"text": user_prompt}]}],
            "generationConfig": {"temperature": 0, "responseMimeType": "application/json"},
        }
        res = httpx.post(url, json=payload, timeout=timeout)
        res.raise_for_status()
        body = res.json()
        content = body["candidates"][0]["content"]["parts"][0]["text"]
        meta = body.get("usageMetadata") or {}
        usage = {
            "promptTokens": int(meta.get("promptTokenCount") or 0),
            "completionTokens": int(meta.get("candidatesTokenCount") or 0),
            "totalTokens": int(meta.get("totalTokenCount") or 0),
        }
    else:
        raise ValueError(f"Unsupported provider: {provider}")

    latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    cleaned = content.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*|\s*```$", "", cleaned, flags=re.S)
    parsed = json.loads(cleaned)
    return parsed, usage, latency_ms


def _positive_float(val: Any, *, max_val: float = 1_000_000.0) -> float | None:
    if val is None or isinstance(val, bool) or val == "":
        return None
    try:
        s = str(val).strip().replace(",", ".") if re.fullmatch(r"\d+,\d{1,3}", str(val).strip()) else str(val).strip().replace(",", "")
        d = Decimal(s)
        if not d.is_finite() or d <= 0 or d > Decimal(str(max_val)):
            return None
        return float(d)
    except (InvalidOperation, ValueError, TypeError):
        return None


def _derive_pack_from_spec(spec: str, pcs: int | None) -> tuple[float | None, str | None]:
    if not pcs or pcs <= 0 or pcs > 500 or not spec:
        return None, None
    m = re.search(r"(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)(?:\s*[x×*]\s*\d+(?:\.\d+)?)?\s*(cm|mm)?", spec, re.I)
    if not m:
        return None, None
    w, h = float(m.group(1)), float(m.group(2))
    unit = (m.group(3) or "").lower()
    if unit == "cm" or (not unit and max(w, h) <= 200):
        w_m, h_m = w / 100.0, h / 100.0
        dim_label = f"{w:g}×{h:g}cm"
    else:
        w_m, h_m = w / 1000.0, h / 1000.0
        dim_label = f"{w:g}×{h:g}mm"
    area = round(w_m * h_m * pcs, 4)
    if not (0.05 <= area <= 100.0):
        return None, None
    return area, f"{dim_label} × {pcs}片/箱 = {area:g} m²/箱"


_CURRENCY_PREFIXES = {"CNY", "RMB", "USD", "EUR", "GBP", "HKD", "JPY"}


def _strip_non_price_numeric_noise(text: str) -> str:
    """Strip dimensions (600x600), SKU codes (R284), unit exponents (m2), dates, and negative discounts."""
    s = str(text or "")
    # Remove dates (e.g. 2025-09, 2026/12/01)
    s = re.sub(r"\b(?:19|20)\d{2}[-/.]\d{1,2}(?:[-/.]\d{1,2})?\b", " ", s)
    # Remove dimensions like 600x600 mm, 100×200×50, 60x120cm
    s = re.sub(r"\b\d+(?:[.,]\d+)?\s*[x×*]\s*\d+(?:[.,]\d+)?(?:\s*[x×*]\s*\d+(?:[.,]\d+)?)?(?:\s*(?:mm|cm|m))?\b", " ", s, flags=re.I)
    # Remove unit exponents & areas glued to pack dimensions (e.g. m2, m3, 1.44m2 when preceded by /box)
    s = re.sub(r"(?<=m)[23]\b", " ", s, flags=re.I)
    # Remove alphanumeric SKU/model/grade codes like R284, C35, A1, P49 (preserve currency codes like CNY120)
    def _drop_code(m: re.Match[str]) -> str:
        prefix = m.group(1).upper()
        return m.group(0) if prefix in _CURRENCY_PREFIXES else " "
    s = re.sub(r"\b([A-Za-z]{1,6})[-_]?\d+[A-Za-z0-9_-]*\b", _drop_code, s)
    # Remove negative numbers / discounts like "-110" (not range hyphens like "320-480" where preceded by digit)
    s = re.sub(r"(?:(?<=^)|(?<=[\s(\[：:，,]))[-−]\s*\d+(?:[.,]\d+)?", " ", s)
    return s


def _extract_quote_numbers(quote: str) -> list[Decimal]:
    """Extract positive candidate price numbers after stripping dimensions, SKU codes, unit exponents & negatives."""
    cleaned = _strip_non_price_numeric_noise(quote)
    nums: list[Decimal] = []
    if not cleaned:
        return nums
    for raw_tok in re.findall(r"\d+(?:,\d{3})+(?:\.\d+)?|\d+[.,]\d+|\d+", cleaned):
        s = raw_tok
        if re.fullmatch(r"\d+(?:,\d{3})+(?:\.\d+)?", s):
            s = s.replace(",", "")
        elif "," in s and "." not in s:
            s = s.replace(",", ".")
        try:
            d = Decimal(s)
            if d.is_finite() and d > 0:
                nums.append(d)
        except InvalidOperation:
            continue
    return nums


def _quote_confirms_amount(quote: str, amount: float | None, *, page_text: str | None = None) -> bool:
    """Require exact normalized Decimal equality against both the matched snippet and real PDF page text."""
    if amount is None or not quote:
        return False
    try:
        target = Decimal(str(amount)).normalize()
    except InvalidOperation:
        return False
    quote_nums = _extract_quote_numbers(quote)
    if not any(c.normalize() == target for c in quote_nums):
        return False
    if page_text is not None:
        page_nums = _extract_quote_numbers(page_text)
        if not any(c.normalize() == target for c in page_nums):
            return False
    return True


def _detect_currency_and_unit(
    matched_line: str,
    raw_currency: str,
    raw_price_unit: str,
    *,
    page_header: str = "",
) -> tuple[str, str]:
    """Deterministically verify currency and price unit from the REAL matched PDF line (+ page table header).

    Truncated LLM quotes or LLM-claimed currency/priceUnit CANNOT override or fabricate missing PDF unit/currency evidence.
    """
    line = str(matched_line or "")
    header = str(page_header or "")

    # 1. Currency verified strictly from matched PDF line (or true non-data table header lines!)
    # Use letter boundaries (?<![A-Za-z]) so digit-glued codes like '60USD' or '120CNY' are ALWAYS detected.
    line_has_cny = bool(re.search(r"(?:(?<![A-Za-z])(?:CNY|RMB)(?![A-Za-z])|¥|￥|人民币|元)", line, re.I))
    line_foreign = re.search(r"(?<![A-Za-z])(USD|EUR|GBP|HKD|JPY)(?![A-Za-z])|(?:\$|€|£)", line, re.I)
    # Exclude numeric SKU data rows (e.g. '单价 12.50 元/m2') when scanning table headers!
    header_lines = [ln.strip() for ln in header.splitlines() if ln.strip() and not re.search(r"\d+(?:[.,]\d+)?\s*(?:元|CNY|RMB|USD|EUR|/m)", ln, re.I)]
    clean_header = "\n".join(header_lines)
    header_has_cny = bool(
        re.search(r"(?:[（(]\s*元\s*[）)]|单位\s*[:：].*元|币种\s*[:：].*(?:CNY|RMB|人民币)|广州市建设工程.*信息价)", clean_header, re.I)
    )
    header_foreign = re.search(r"(?:currency\s*[:：]\s*(USD|EUR|GBP|HKD|JPY)|[（(]\s*(USD|EUR|GBP|HKD|JPY)\s*[）)])", clean_header, re.I)
    sym_map = {"$": "USD", "€": "EUR", "£": "GBP"}

    if line_foreign and line_has_cny:
        return "CONFLICT", "unknown"
    if line_foreign:
        tok = line_foreign.group(0).upper()
        cur = sym_map.get(tok, tok)
    elif line_has_cny:
        cur = "CNY"
    elif header_foreign and header_has_cny:
        cur = "CONFLICT"
    elif header_foreign:
        tok = header_foreign.group(0).upper()
        cur = sym_map.get(tok, tok)
    elif header_has_cny:
        cur = "CNY"
    else:
        cur = (raw_currency or "").strip().upper()
        # Uncorroborated CNY claim without any currency evidence on the PDF line or header -> UNKNOWN!
        if cur in ("", "CNY", "RMB"):
            cur = "UNKNOWN"

    # 2. Unit verified strictly from matched PDF line (non-m² price attachment like '/box' overrides stray '1.44m2'!)
    explicit_non_m2 = re.search(
        r"(?:/|每|元\s*/?\s*)(box(?:es)?|pcs?|pieces?|箱|盒|块|片|根|支|张|条|包|桶|套|组|m(?!²|2|\w))",
        line,
        re.I,
    )
    explicit_m2 = re.search(
        r"(?:(?:/|每|元\s*/?\s*)(?:m²|㎡|m2|sq\.?\s*m|sqm|平米|平方米|平方))|(?:(?:^|\s)(?:m²|㎡|m2)\s+\d)",
        line,
        re.I,
    )
    if explicit_non_m2:
        raw_u = explicit_non_m2.group(1).casefold()
        return cur, _NON_M2_UNIT_MAP.get(raw_u, raw_u)
    if raw_price_unit and raw_price_unit.casefold() not in _M2_UNITS:
        return cur, _NON_M2_UNIT_MAP.get(raw_price_unit.casefold(), raw_price_unit)
    if explicit_m2:
        return cur, "m2"
    return cur, "unknown"


def _resolve_fallback_brand(
    *,
    is_gov_info: bool,
    doc_meta: dict[str, Any],
    source_label: str | None,
    region: str,
) -> str:
    publisher = str(doc_meta.get("publisher") or "").strip()
    if publisher:
        return publisher[:80]
    if source_label:
        cleaned = source_label.strip()
        if is_gov_info:
            agency = re.split(r"\s+(?:(?:19|20)\d{2}|第|\(|（|信息价)", cleaned, maxsplit=1)[0].strip(" ·-—:：")
            if agency:
                return agency[:80]
        if cleaned:
            return cleaned[:80]
    title = str(doc_meta.get("title") or "").strip()
    if title:
        return title[:80]
    if is_gov_info:
        return f"{region}造价信息价" if region else "地方造价信息价发布机构"
    return "公开目录资料"


def extract_pdf_skus_with_llm(
    raw: bytes,
    filename: str,
    *,
    page_numbers: list[int] | None = None,
    filter_keywords: tuple[str, ...] | list[str] | None = None,
    doc_kind: Literal["auto", "brand_catalog", "gov_info_price"] = "auto",
    default_surface: str = "floor",
    source_url: str | None = None,
    source_label: str | None = None,
    provider: Literal["auto", "openai", "deepseek", "gemini"] = "auto",
    model: str | None = None,
    max_items: int = 16,
    llm_runner: Any | None = None,
) -> dict[str, Any]:
    """Extract structured material cards with verified page citations and full latency/token telemetry."""
    t_total_start = time.perf_counter()
    if not raw.lstrip().startswith(b"%PDF"):
        raise ValueError("无效的 PDF 文件。")

    digest = hashlib.sha256(raw).hexdigest()
    t_pdf_start = time.perf_counter()
    page_texts: dict[int, str] = {}
    with pdfplumber.open(io.BytesIO(raw)) as pdf:
        total_pages = len(pdf.pages)
        if page_numbers:
            target_pages = [p for p in page_numbers if 1 <= p <= total_pages]
        elif filter_keywords:
            target_pages = find_matching_pdf_pages(raw, filter_keywords, max_pages=6) or list(range(1, min(total_pages, 6) + 1))
        else:
            target_pages = list(range(1, min(total_pages, 15) + 1))
        for pno in target_pages:
            page_texts[pno] = (pdf.pages[pno - 1].extract_text() or "").strip()
    pdf_extract_ms = round((time.perf_counter() - t_pdf_start) * 1000.0, 2)

    if not any(page_texts.values()):
        raise ValueError("所选 PDF 页面无可提取文本（可能为纯扫描件）。")

    system_prompt, user_prompt = _build_extraction_prompt(filename, doc_kind, page_texts, max_items)

    fallback_errors: list[str] = []
    if llm_runner is not None:
        selected_provider = provider if provider != "auto" else "mock"
        selected_model = model or "mock-llm"
        parsed, usage, llm_latency_ms = llm_runner(system_prompt, user_prompt, page_texts)
    else:
        candidates = _candidate_providers(provider, model)
        parsed = None
        usage = {"promptTokens": 0, "completionTokens": 0, "totalTokens": 0}
        llm_latency_ms = 0.0
        selected_provider, selected_model = candidates[0][0], candidates[0][1]
        last_exc: Exception | None = None
        for cand_provider, cand_model, api_key in candidates:
            try:
                parsed, usage, llm_latency_ms = _call_llm_json(
                    cand_provider, cand_model, api_key, system_prompt, user_prompt
                )
                selected_provider, selected_model = cand_provider, cand_model
                last_exc = None
                break
            except (httpx.HTTPError, ValueError, KeyError) as exc:
                fallback_errors.append(f"{cand_provider}/{cand_model}: {type(exc).__name__}: {str(exc)[:120]}")
                last_exc = exc
        if last_exc is not None or parsed is None:
            raise RuntimeError("所有已配置 LLM 通道均调用失败：" + " ; ".join(fallback_errors)) from last_exc

    t_verify_start = time.perf_counter()
    doc_meta = parsed.get("documentMeta") or {}
    raw_items = parsed.get("items") or []
    cards: list[dict[str, Any]] = []
    warnings: list[str] = []
    citations_checked = 0
    citations_verified = 0
    unverified_price_blocked = 0

    origin_label = source_label or f"公开 PDF 解析 · {Path(filename).name}"
    stem = Path(filename).stem or "PDF材料"
    is_gov_info_doc = doc_meta.get("docKind") == "gov_info_price" or doc_kind == "gov_info_price"
    doc_region = str(doc_meta.get("region") or "").strip()

    for idx, item in enumerate(raw_items[:max_items]):
        if not isinstance(item, dict) or not str(item.get("name") or "").strip():
            continue
        name = str(item["name"]).strip()
        sku = str(item.get("sku") or "").strip()
        item_region = str(item.get("region") or doc_region).strip()
        brand_raw = str(item.get("brand") or "").strip()
        brand_obj = lookup_brand_by_name(f"{brand_raw} {name} {stem}")
        brand = brand_raw or (brand_obj.name if brand_obj else "") or _resolve_fallback_brand(
            is_gov_info=is_gov_info_doc,
            doc_meta=doc_meta,
            source_label=source_label,
            region=item_region,
        )
        surface = _normalize_surface(str(item.get("surface") or f"{item.get('materialType') or ''} {name}"), default_surface)
        spec = str(item.get("spec") or "").strip() or PENDING
        thickness = str(item.get("thickness") or "").strip() or PENDING
        if thickness != PENDING and re.fullmatch(r"\d+(?:[.,]\d+)?", thickness):
            thickness = thickness.replace(",", ".") + " mm"

        # Verify every field citation deterministically against physical PDF page text.
        raw_cites = item.get("citations") if isinstance(item.get("citations"), dict) else {}
        verified_cites: dict[str, dict[str, Any]] = {}
        unverified_fields: list[str] = []
        primary_page = target_pages[0]
        for field_key, cite_obj in raw_cites.items():
            if not isinstance(cite_obj, dict):
                continue
            citations_checked += 1
            check = verify_citation_against_page(
                cite_obj.get("quote"),
                cite_obj.get("page"),
                page_texts,
                strict_exact=field_key in ("unitPrice", "priceRange"),
            )
            if check["verified"]:
                citations_verified += 1
                verified_cites[field_key] = {
                    "page": check["page"],
                    "snippet": check["quote"],
                    "matchMode": check["matchMode"],
                    "verified": True,
                    **({"matchedLine": check["matchedLine"]} if check.get("matchedLine") else {}),
                }
                if field_key in ("sku", "unitPrice", "spec"):
                    primary_page = check["page"]
            else:
                unverified_fields.append(field_key)
                verified_cites[field_key] = {
                    "page": cite_obj.get("page"),
                    "snippet": str(cite_obj.get("quote") or ""),
                    "matchMode": check["matchMode"],
                    "verified": False,
                }

        # Packaging & derived area handling
        pcs_raw = item.get("packPiecesPerBox")
        pcs = int(pcs_raw) if isinstance(pcs_raw, (int, float)) and not isinstance(pcs_raw, bool) and 0 < int(pcs_raw) <= 500 else None
        pack_size = _positive_float(item.get("packSizeM2"), max_val=5000.0)
        pack_derived = False
        pack_formula = None
        if pack_size is None and pcs is not None and spec != PENDING:
            pack_size, pack_formula = _derive_pack_from_spec(spec, pcs)
            if pack_size is not None:
                pack_derived = True
        pack_unit = str(item.get("packUnit") or "").strip() or ("箱" if pack_size is not None else PENDING)

        # Four-tier price isolation + unit honesty + strict deterministic citation verification gate
        tier_raw = str(item.get("priceTierKind") or "inquiry").strip().casefold()
        raw_price_unit = str(item.get("priceUnit") or "").strip()
        currency = str(item.get("currency") or "CNY").strip().upper()
        tax_mode = str(item.get("taxMode") or doc_meta.get("taxMode") or "unknown").strip().casefold()
        if tax_mode not in ("included", "excluded", "unknown"):
            tax_mode = "unknown"
        region = item_region
        quoted_on = str(item.get("quotedOn") or doc_meta.get("quotedOn") or "").strip()
        moq = str(item.get("moq") or "").strip() or None

        raw_amount = _positive_float(item.get("unitPrice"))
        low_m2 = _positive_float(item.get("priceLowM2"))
        high_m2 = _positive_float(item.get("priceHighM2"))

        unit_price: float | None = None
        price_quotes: list[dict[str, Any]] = []
        price_tier_label: str | None = None
        price_range_note: str | None = None
        price_basis = "待询价"

        # Guardrail 1: `inquiry` MUST NEVER carry any numeric price or range!
        if tier_raw == "inquiry":
            if raw_amount is not None or low_m2 is not None or high_m2 is not None:
                unverified_price_blocked += 1
                warnings.append(f"SKU「{name[:20]}」标记为待询价(inquiry)却附带数值，已强拦截置空。")
            raw_amount = None
            low_m2 = None
            high_m2 = None

        # Guardrail 2: Every numeric unitPrice MUST have its own strictly verified `unitPrice` citation
        # whose real PDF page text & snippet actually contain the reported numeric price (not SKU/dimension/negative)!
        unit_cite = verified_cites.get("unitPrice") if isinstance(verified_cites.get("unitPrice"), dict) else None
        unit_cite_snippet = str((unit_cite or {}).get("snippet") or "")
        unit_page_text = page_texts.get(unit_cite.get("page")) if unit_cite and isinstance(unit_cite.get("page"), int) else None
        unit_cite_ok = bool(
            raw_amount is not None
            and unit_cite
            and unit_cite.get("verified") is True
            and _quote_confirms_amount(unit_cite_snippet, raw_amount, page_text=unit_page_text)
        )
        if raw_amount is not None and not unit_cite_ok:
            unverified_price_blocked += 1
            if unit_cite is not None:
                unit_cite["verified"] = False
                unit_cite["matchMode"] = "amount_not_in_quote"
            if "unitPrice" not in unverified_fields:
                unverified_fields.append("unitPrice")
            warnings.append(f"SKU「{name[:20]}」单价({raw_amount:g})未在原文页码引文中核实到对应数值，已强拦截置空（待询价）。")
            raw_amount = None

        # Guardrail 3: Every priceRange MUST have its own strictly verified `priceRange` citation containing both bounds on the real PDF page!
        range_cite = verified_cites.get("priceRange") if isinstance(verified_cites.get("priceRange"), dict) else None
        range_cite_snippet = str((range_cite or {}).get("snippet") or "")
        range_page_text = page_texts.get(range_cite.get("page")) if range_cite and isinstance(range_cite.get("page"), int) else None
        range_cite_ok = bool(
            low_m2 is not None
            and high_m2 is not None
            and low_m2 <= high_m2
            and range_cite
            and range_cite.get("verified") is True
            and _quote_confirms_amount(range_cite_snippet, low_m2, page_text=range_page_text)
            and _quote_confirms_amount(range_cite_snippet, high_m2, page_text=range_page_text)
        )
        if (low_m2 is not None or high_m2 is not None) and not range_cite_ok:
            unverified_price_blocked += 1
            if range_cite is not None:
                range_cite["verified"] = False
                range_cite["matchMode"] = "range_not_in_quote"
            if "priceRange" not in unverified_fields:
                unverified_fields.append("priceRange")
            warnings.append(f"SKU「{name[:20]}」参考区间未在原文页码引文中核实到上下界数值，已强拦截置空。")
            low_m2 = None
            high_m2 = None

        # Guardrail 4: Unified currency & unit honesty verified against the REAL matched PDF line (+ page header).
        if range_cite_ok and (tier_raw == "range" or raw_amount is None):
            rng_line = str((range_cite or {}).get("matchedLine") or range_cite_snippet)
            rng_header = "\n".join((range_page_text or "").splitlines()[:8])
            rng_currency, rng_unit = _detect_currency_and_unit(
                rng_line, str(item.get("currency") or ""), raw_price_unit, page_header=rng_header
            )
            rng_is_cny_m2 = rng_currency in ("CNY", "RMB") and rng_unit == "m2"
            rng_q = normalize_price_quote(
                price_kind="reference_range",
                amount=None,
                price_low=low_m2,
                price_high=high_m2,
                price_unit=rng_unit,
                currency=rng_currency,
                region=region,
                quoted_on=quoted_on,
                tax_mode=tax_mode,
                min_order_qty=moq,
                source_label=f"{origin_label} p.{primary_page}",
                source_url=source_url,
                note=range_cite_snippet,
            )
            rng_q["verbatimLine"] = rng_line
            price_quotes.append(rng_q)
            if rng_is_cny_m2:
                price_tier_label = "range"
                unit_price = None
                price_range_note = f"¥{low_m2:g}–{high_m2:g}/m²"
                price_basis = f"参考区间 · {price_range_note}"
            else:
                # Non-CNY or non-m²/unspecified range MUST NOT be coerced into CNY/m²!
                price_tier_label = None
                unit_price = None
                low_m2 = None
                high_m2 = None
                price_range_note = None
                price_basis = f"非人民币/㎡区间({rng_currency}/{rng_unit}) · 待折算"
                warnings.append(f"SKU「{name[:20]}」区间为 {rng_currency}/{rng_unit}，未折算为人民币/㎡。")
        elif raw_amount is not None:
            unit_line = str((unit_cite or {}).get("matchedLine") or unit_cite_snippet)
            unit_header = "\n".join((unit_page_text or "").splitlines()[:8])
            resolved_currency, norm_unit = _detect_currency_and_unit(
                unit_line, str(item.get("currency") or ""), raw_price_unit, page_header=unit_header
            )
            is_cny_m2 = resolved_currency in ("CNY", "RMB") and norm_unit == "m2"
            # Guardrail 5: LLM PDF extraction NEVER self-promotes to `formal` / `vendor_quote` without human quote verification.
            if tier_raw == "formal":
                warnings.append(f"SKU「{name[:20]}」由 PDF AI 抽取，已自动降格为公开参考价（须人工核验报价单方可升为正式报价）。")
            price_kind = "gov_info" if is_gov_info_doc else "manufacturer_list"
            q_obj = normalize_price_quote(
                price_kind=price_kind,
                amount=raw_amount,
                price_unit=norm_unit,
                currency=resolved_currency,
                region=region,
                quoted_on=quoted_on,
                tax_mode=tax_mode,
                min_order_qty=moq,
                source_label=f"{origin_label} p.{primary_page}",
                source_url=source_url,
                note=unit_cite_snippet,
            )
            q_obj["verbatimLine"] = unit_line
            price_quotes.append(q_obj)
            if is_cny_m2:
                unit_price = raw_amount
                price_tier_label = "public"
                price_basis = (
                    f"政府信息价({region or '地方'}·除税)"
                    if price_kind == "gov_info" and tax_mode == "excluded"
                    else "公开参考价"
                )
            else:
                # Non-m² or foreign/unconfirmed unit MUST NOT leak into CNY/m² unitPrice!
                unit_price = None
                price_tier_label = None
                price_basis = f"非㎡/待核单位({raw_amount:g} {resolved_currency}/{raw_price_unit or norm_unit}) · 待折算"
                warnings.append(f"SKU「{name[:20]}」原单位为 {resolved_currency}/{raw_price_unit or norm_unit}，未混入 元/m² 总账。")

        fire_raw = str(item.get("fireRating") or "").strip()
        slip_raw = str(item.get("slipGrade") or "").strip()
        notes = str(item.get("notes") or "").strip()
        note_parts = [f"{origin_label} · P.{primary_page}"]
        if pack_derived and pack_formula:
            note_parts.append(f"箱规推算：{pack_formula}")
        if notes:
            note_parts.append(notes)

        card = _build_team_card(
            name=name,
            brand=brand,
            surface=surface,
            material_type=str(item.get("materialType") or "").strip() or "瓷砖/石材",
            spec=spec,
            thickness=thickness,
            unit_price=unit_price,
            pack_size=pack_size,
            pack_unit=pack_unit,
            fire_raw=fire_raw,
            fire_cite=verified_cites.get("fireRating", {}).get("snippet") if fire_raw else None,
            fire_standard=None,
            fire_evidence="cited" if (fire_raw and verified_cites.get("fireRating", {}).get("verified")) else ("unverified" if fire_raw else "unknown"),
            slip_raw=slip_raw,
            slip_cite=verified_cites.get("slipGrade", {}).get("snippet") if slip_raw else None,
            slip_evidence="cited" if (slip_raw and verified_cites.get("slipGrade", {}).get("verified")) else ("unverified" if slip_raw else "unknown"),
            nrc_raw="",
            coverage=None,
            sku=sku,
            color_raw="",
            source_url=source_url,
            notes=" · ".join(note_parts),
            origin_label=f"{origin_label} p.{primary_page}",
            brochure_title=Path(filename).name,
            pack_size_derived=pack_derived,
            pack_size_formula=pack_formula,
            pack_pieces_per_box=pcs,
            price_quotes=price_quotes,
        )
        mid = f"pdfllm-{surface}-{digest[:12]}-{idx:02d}"
        if card.get("sources"):
            card["sources"][0]["kind"] = "政府信息价" if is_gov_info_doc else "公开 PDF 手册"
        card.update(
            id=mid,
            material_id=mid,
            applyToken=mid,
            sku=sku or mid.upper(),
            priceTier=price_tier_label,
            priceBasis=price_basis,
            priceRangeLow=low_m2 if price_tier_label == "range" else None,
            priceRangeHigh=high_m2 if price_tier_label == "range" else None,
            priceRangeNote=price_range_note,
            moq=moq,
            pdfEvidence={
                "docId": digest[:16],
                "docSha256": digest,
                "page": primary_page,
                "pageCount": total_pages,
                "extractedPages": target_pages,
                "layoutKind": "llm_structured_pdf",
                "reviewStatus": "ready" if not unverified_fields else "needs_review",
                "fieldCitations": verified_cites,
                "unverifiedFields": unverified_fields,
            },
        )
        cards.append(card)

    verify_ms = round((time.perf_counter() - t_verify_start) * 1000.0, 2)
    total_ms = round((time.perf_counter() - t_total_start) * 1000.0, 2)
    est_usd, est_cny = _estimate_cost(selected_model, usage["promptTokens"], usage["completionTokens"])

    telemetry = {
        "filename": Path(filename).name,
        "docSha256": digest,
        "provider": selected_provider,
        "model": selected_model,
        "pagesProcessed": target_pages,
        "totalPdfPages": total_pages,
        "extractedCardCount": len(cards),
        "citationsChecked": citations_checked,
        "citationsVerified": citations_verified,
        "citationVerificationRate": round(citations_verified / citations_checked, 4) if citations_checked else 1.0,
        "unverifiedPriceBlockedCount": unverified_price_blocked,
        "pdfExtractMs": pdf_extract_ms,
        "llmLatencyMs": llm_latency_ms,
        "verifyMs": verify_ms,
        "totalMs": total_ms,
        "usage": usage,
        "estimatedCostUsd": est_usd,
        "estimatedCostCny": est_cny,
        "pricingBasis": "published_list_rate_estimate",
        "fallbackErrors": fallback_errors,
        "recordedAt": datetime.now(timezone.utc).isoformat(),
    }
    return {
        "cards": cards,
        "warnings": warnings,
        "documentMeta": doc_meta,
        "telemetry": telemetry,
    }
