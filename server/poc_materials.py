"""Study-scoped material discovery, durable swatches and atomic room assignment."""
import base64
import binascii
import json
import re
from collections import Counter, OrderedDict
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from copy import deepcopy
from decimal import Decimal
from threading import Lock
from time import monotonic
from typing import Any, Literal
from uuid import uuid4

from fastapi import HTTPException, Request
from fastapi.responses import FileResponse, Response
from pydantic import Field, StrictFloat
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile

from . import discovery_jobs, pdf_catalog, material_intake, poc_canvas, poc_spatial, team_library
from .db import Conflict
from .price_ledger import attach_price_anchor, load_calibration
from .knowledge_base import knowledge_base_stats, load_free_textures, load_gov_info_prices, search_oekobaudat_live, translate_epd_query
from .manufacturer_search import (
    cached_cards_for_surface,
    harvest_live_prices,
    save_enriched_snapshot,
    enrich_material_card,
    import_material_from_url,
    live_providers_available,
    provider_status,
    search_manufacturer_live,
)
from .material_discovery import (
    Discovery,
    PENDING,
    Surface,
    _parse_constraints,
    catalog_candidates,
    find_substitutes,
    parse_designer_intent,
    cross_surface_hits,
    detect_brand_info,
    evaluate_card_gaps,
    evidence,
    live_sources,
    ranked,
)
from .workbench import Input, parse

Workspace = Literal["local", "demo"]


class RagQuery(Input):
    query: str = Field(min_length=1, max_length=600, pattern=r"\S")
    surface: Literal["floor", "wall", "ceiling"] | None = None
    top_k: int = Field(default=5, ge=1, le=20)
    mode: Literal["hybrid", "bm25", "vector"] = "hybrid"
    use_llm: bool = False
    allow_external_llm: bool = False
    study_id: str | None = None


class RagCompare(Input):
    material_ids: list[str] = Field(min_length=2, max_length=3)
    study_id: str | None = None


class SubstituteQuery(Input):
    material_id: str
    surface: Surface | None = None
    max_ratio: float = Field(default=.80, ge=.2, le=1.2)
    limit: int = Field(default=6, ge=1, le=20)


class Review(Input):
    match_gaps: list[str] | None = Field(default=None, max_length=32)
    material_id: str = Field(pattern=r"^[a-z0-9][a-z0-9_-]{0,150}$")
    surface: Surface | None = None
    name: str | None = Field(default=None, min_length=1, max_length=200)
    spec: str | None = Field(default=None, min_length=1, max_length=300)
    pack_size: Decimal | None = Field(default=None, gt=0, le=1000000, decimal_places=6)
    unit_price: Decimal | None = Field(default=None, gt=0, le=1000000, decimal_places=6)


class Commit(Input):
    expected_revision: int = Field(ge=1)
    materials: list[Review] = Field(min_length=1, max_length=3)
    bind_zone_id: str | None = None
    changes: dict | None = None
    canvas: bool = False
    compare: bool = False


class Enrich(Input):
    expected_revision: int | None = Field(default=None, ge=1)
    canvas: bool = False


class PdfCrop(Input):
    doc_id: str = Field(pattern=r"^[a-f0-9]{16}$")
    page: int = Field(strict=True, ge=1, le=100)
    bbox: list[StrictFloat] = Field(min_length=4, max_length=4, strict=True)
    material_id: str | None = Field(default=None, pattern=r"^[a-z0-9_-]{1,151}$")
    review_id: str | None = Field(default=None, pattern=r"^[a-f0-9]{32}$")
    expected_revision: int | None = Field(default=None, ge=1)
    canvas: bool = False
    surface: Surface = "floor"


class PdfConfirm(Input):
    review_id: str = Field(pattern=r"^[a-f0-9]{32}$")
    material_ids: list[str] = Field(min_length=1, max_length=4000)
    destination: Literal["team", "pool"]
    expected_revision: int = Field(ge=1)
    canvas: bool = False


class MaterialPatch(Input):
    expected_revision: int = Field(ge=1)
    canvas: bool = False
    name: str | None = Field(default=None, min_length=1, max_length=200)
    brand: str | None = Field(default=None, max_length=120)
    material_type: str | None = Field(default=None, max_length=120)
    spec: str | None = Field(default=None, min_length=1, max_length=300)
    thickness: str | None = Field(default=None, max_length=80)
    pack_size: Decimal | None = Field(default=None, gt=0, le=1000000, decimal_places=6)
    pack_unit: str | None = Field(default=None, min_length=1, max_length=30)
    unit_price: Decimal | None = Field(default=None, gt=0, le=1000000, decimal_places=6)
    fire_class: Literal["A", "B1", "unknown"] | None = None
    fire_rating: str | None = Field(default=None, max_length=80)
    slip_grade: Literal["R9", "R10", "R11", "R12", "unknown"] | None = None
    nrc: Decimal | None = Field(default=None, ge=0, le=1, decimal_places=3)
    notes: str | None = Field(default=None, max_length=600)


class UrlImport(Input):
    url: str = Field(min_length=8, max_length=2000)
    surface: Surface = "floor"


_WIN_RESERVED = frozenset(
    {"con", "prn", "aux", "nul", *(f"com{i}" for i in range(1, 10)), *(f"lpt{i}" for i in range(1, 10))}
)
_REMEMBERED_LOCK = Lock()
_REMEMBERED_CACHE: OrderedDict[str, str] = OrderedDict()


def _safe_manifest_path(directory, material_id: str):
    """Enforce material ID allowlist, Windows reserved-name block & directory containment."""
    if (
        not isinstance(material_id, str)
        or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,150}", material_id)
        or material_id.casefold() in _WIN_RESERVED
    ):
        raise HTTPException(422, "材料编号格式无效。")
    base = directory.resolve()
    candidate = (directory / (material_id + ".json")).resolve()
    if candidate.parent != base:
        raise HTTPException(422, "材料编号路径越界。")
    return candidate


def _normalize_card_types(card: dict) -> dict:
    """Keep canonical string/enum field types intact across PATCH, manifest reads, and TS consumers."""
    if card.get("nrc") is not None and not isinstance(card["nrc"], str):
        card["nrc"] = format(Decimal(str(card["nrc"])).normalize(), "f")
    if card.get("slipGrade") is None:
        card["slipGrade"] = "unknown"
    if card.get("fireClass") is None:
        card["fireClass"] = "unknown"
    return card


def remember(directory, c):
    _normalize_card_types(c)
    dest = _safe_manifest_path(directory, c["id"])
    content = json.dumps(c, ensure_ascii=False)
    cache_key = str(dest)
    with _REMEMBERED_LOCK:
        if _REMEMBERED_CACHE.get(cache_key) == content and dest.is_file():
            _REMEMBERED_CACHE.move_to_end(cache_key)
            return
    if dest.is_file() and dest.read_text(encoding="utf-8") == content:
        with _REMEMBERED_LOCK:
            _REMEMBERED_CACHE[cache_key] = content
            if len(_REMEMBERED_CACHE) > 512:
                _REMEMBERED_CACHE.popitem(last=False)
        return
    staging = directory / (uuid4().hex + ".tmp")
    try:
        staging.write_text(content, encoding="utf-8")
        with _REMEMBERED_LOCK:
            if _REMEMBERED_CACHE.get(cache_key) == content and dest.is_file():
                _REMEMBERED_CACHE.move_to_end(cache_key)
                return
            for attempt in range(4):
                try:
                    staging.replace(dest)
                    break
                except PermissionError:
                    if attempt == 3:
                        raise
                    import time as _time
                    _time.sleep(0.02 * (attempt + 1))
            _REMEMBERED_CACHE[cache_key] = content
            if len(_REMEMBERED_CACHE) > 512:
                _REMEMBERED_CACHE.popitem(last=False)
    finally:
        staging.unlink(missing_ok=True)


def reviewed(c, review):
    material_intake.isolate_reference(c)
    changes = review.model_dump(exclude_unset=True, exclude={"material_id", "match_gaps"})
    if changes and c["sourceKind"] != "intake":
        raise ValueError("仅小样可在确认入池时编辑。")
    for key, value in changes.items():
        field = {"pack_size":"packSizeM2", "unit_price":"unitPrice", "surface":"domain"}.get(key, key)
        if key in ("surface", "name", "spec") and not value:
            raise ValueError("部位、名称与规格不能为空。")
        if isinstance(value, Decimal):
            value = float(value)
        if c[field] == value:
            continue
        c[field] = value
        c["provenance"][field] = evidence("pending", "用户自填 · 待核" if value is not None else PENDING)
    if c["sourceKind"] == "intake":
        if c["provenance"]["unitPrice"]["state"] != "vision":
            c["priceBasis"] = "手动录入价" if c["unitPrice"] is not None else "待询价"
        if c["packSizeM2"] is not None and c["packUnit"] == PENDING:
            c["packUnit"] = "桶" if c.get("coverage") or re.search("涂料|漆|paint", c["name"], re.I) else "箱"
    return c


def _quote_dates(card, quote, as_of):
    """Effective dates for eligibility, including month-end for either bound."""
    start = team_library._parse_iso_date(quote.get("quotedOn"))
    end = team_library._parse_iso_date(quote.get("validUntil"))
    return start.isoformat() if start else as_of, end.isoformat() if end else None


def _budget_anchor_card(card, as_of):
    """Exclude ineligible ledger prices from the optional anchor fill."""
    quotes = card.get("priceQuotes") or []
    cutoff = team_library._reference_date(as_of)
    eligible = [q for q in quotes if team_library.quote_date_status(q, cutoff) == "eligible"]
    if len(eligible) == len(quotes):
        return card
    return {**card, "priceQuotes": eligible, "unitPrice": None, "priceRangeNote": None,
            "priceRangeLow": None, "priceRangeHigh": None}


def _select_active_quote(c: dict, as_of: str) -> dict | None:
    """Pick the single deterministic matching quote for c['unitPrice'] (row-order independent, never resurrects cleared prices)."""
    if c.get("priceCleared") or c.get("priceTier") == "trial":
        return None
    pquotes = [q for q in (c.get("priceQuotes") or []) if isinstance(q, dict)]
    if not pquotes:
        return None
    cutoff = team_library._reference_date(as_of)

    def _is_exp(q: dict) -> bool:
        return team_library.quote_date_status(q, cutoff) != "eligible"

    up = c.get("unitPrice")
    if up is None:
        # Preserve imported historical/expired comparableM2 quote when card was NOT manually cleared and is NOT range-only.
        if team_library.select_active_range_quote(pquotes, ref_date=as_of) is not None:
            return None
        comp = [q for q in pquotes if q.get("comparableM2") and q.get("amount") is not None]
        if not comp:
            return None
        non_exp = [q for q in comp if not _is_exp(q)]
        pool = non_exp or comp
        pool.sort(key=team_library.quote_sort_key)
        return pool[-1]
    active_id = c.get("activeQuoteId")
    if active_id:
        exact_matches = [
            q for q in pquotes
            if q.get("id") == active_id and q.get("comparableM2") and q.get("amount") is not None
            and abs(float(q["amount"]) - float(up)) < 1e-6
        ]
        if exact_matches:
            exact_matches.sort(key=team_library.quote_sort_key)
            return exact_matches[-1]
    matching = [
        q for q in pquotes
        if q.get("comparableM2") and q.get("amount") is not None and abs(float(q["amount"]) - float(up)) < 1e-6
    ]
    if not matching:
        return None
    non_exp = [q for q in matching if not _is_exp(q)]
    pool = non_exp or matching
    pool.sort(key=team_library.quote_sort_key)
    return pool[-1]


def register(study, c):
    material_intake.isolate_reference(c)
    mid, domain = c["id"], c["domain"]
    source = study["source"]
    cutoff = team_library._reference_date(str(source["as_of"]))
    as_of = cutoff.isoformat()
    matched_q = _select_active_quote(c, as_of)

    q_quoted_on, q_valid_until = _quote_dates(c, matched_q or {}, as_of)
    ineligible = bool(matched_q and (
        team_library.quote_date_status(matched_q, cutoff) != "eligible"
        or (matched_q.get("region") and source.get("region") and matched_q["region"] != source["region"])
        or matched_q.get("taxMode") == "excluded"
    ))

    def _resolved_tier_and_kind():
        """Classify active quote into strict 4-tier semantics: formal | public | range | trial | None.

        Formal approval ('formal' / 'project_quote') STRICTLY requires an amount-matched, eligible quote in priceQuotes;
        stale card-level priceTier='formal' alone can NEVER self-approve an unmatched or edited price.
        """
        q_kind = (matched_q.get("priceKind") if matched_q else "") or ""
        manual_basis = bool(re.search(r"自填|手填|手工|手动|试算|示例", str(c.get("priceBasis") or "")))
        if manual_basis or c.get("priceTier") == "trial" or c.get("sourceKind") == "study_mock":
            return "trial", "reference", "trial"
        if matched_q is not None and q_kind:
            if q_kind in ("project_quote", "vendor_quote", "verified_quote", "bid_line"):
                return "formal", "project_quote", "formal"
            if q_kind in ("gov_info", "manufacturer_list", "retail_snapshot", "wholesale_reference", "public_reference"):
                return "public", "public_reference", "public_reference"
            return "trial", "reference", "trial"
        if (
            c.get("priceTier") == "public"
            or c["sourceKind"] in ("official_catalog", "web_manufacturer", "pdf_knowledge", "open_epd")
        ):
            return "public", "public_reference", "public_reference"
        return "trial", "reference", "trial"

    rng_q = None if c.get("priceCleared") else team_library.select_active_range_quote(
        c.get("priceQuotes") or [], ref_date=as_of
    )
    # A ledger takes precedence over cached display bounds, even when no range survives.
    use_cache = not c.get("priceCleared") and not c.get("priceQuotes")
    range_low = rng_q["priceLow"] if rng_q else c.get("priceRangeLow") if use_cache else None
    range_high = rng_q["priceHigh"] if rng_q else c.get("priceRangeHigh") if use_cache else None
    is_range_only = (
        not c.get("priceCleared")
        and c.get("unitPrice") is None
        and matched_q is None
        and range_low is not None
        and range_high is not None
    )

    # Commercial MOQ & step tiers come atomically from the single winning quote (never mixed across rows!).
    if matched_q is not None:
        moq_raw = str(matched_q.get("minOrderQty") or "").strip()
        raw_tiers = matched_q.get("tiers") or []
    elif is_range_only and rng_q is not None:
        moq_raw = str(rng_q.get("minOrderQty") or "").strip()
        raw_tiers = []
    elif c.get("priceCleared"):
        moq_raw = str(c.get("moq") or "").strip()
        raw_tiers = []
    else:
        moq_raw = str(c.get("moq") or "").strip()
        raw_tiers = c.get("tiers") or []
    moq_hit = re.search(r"\d+(?:\.\d+)?", moq_raw)
    q_moq = moq_hit.group(0) if moq_hit else "0"
    q_tiers = sorted(deepcopy(raw_tiers), key=lambda t: float(t["min_quantity"])) if raw_tiers else []

    if domain != "floor":
        lib = study.setdefault("spatial_catalog", deepcopy(poc_spatial.catalog()))
        if any(i["id"] == mid for i in lib[domain]):
            return
        eff_price = None if ineligible or c.get("priceCleared") else c["unitPrice"]
        resolved_tier, _, _ = _resolved_tier_and_kind()
        eff_tier = resolved_tier if eff_price is not None else ("range" if is_range_only else None)
        spec = dict(id=mid, name=c["name"], code=c["sku"], spec=c["spec"], unit="m2",
                    category="other", packSizeM2=c["packSizeM2"], packUnit=c["packUnit"],
                    unitPrice=eff_price, priceTier=eff_tier,
                    moq=q_moq, tiers=q_tiers,
                    rangeLow=str(range_low) if is_range_only else None,
                    rangeHigh=str(range_high) if is_range_only else None,
                    sourceUrl=c["sourceUrl"], imageUrl=c.get("imageUrl"), color=c["color"],
                    thickness=c["thickness"], fireRating=c["fireRating"], wasteRate="0",
                    bandAccent=c["color"], note=c["notes"], priceBasis=c["priceBasis"])
        if domain == "ceiling":
            # No inferred sheet count: procurement uses the reviewed area per pack directly.
            spec.update(nrc=c["nrc"], panelsPerPack=None, moduleSizes=["按覆盖面积"])
        else:
            spec["coverage"] = c.get("coverage")
        lib[domain].append(spec)
        return
    if mid in study.get("selections", {}) or (c["sourceKind"] == "study_mock"
            and any(m["id"] == mid for m in source["materials"])):
        return
    mat = dict(id=mid, revision=1, name=c["name"], sku=c["sku"], category="other", unit="m2",
               spec=c["spec"], pack_size=str(c["packSizeM2"]) if c["packSizeM2"] is not None else None,
               pack_unit=c["packUnit"], uses=["floor"], color=c["color"], image_url=c.get("imageUrl", ""),
               notes=c["notes"], tags=[], source_refs=[{"url":s["url"]} for s in c["sources"] if s.get("url")],
               moq=q_moq, tiers=q_tiers)
    if is_range_only:
        mat.update(
            price_tier="range",
            price_range_low=str(range_low),
            price_range_high=str(range_high),
            price_range_source=c.get("priceBasis") or f"参考区间 · ¥{range_low}–{range_high}/m²",
        )
    quote = None
    has_historical_audit_q = bool(not c.get("priceCleared") and c["unitPrice"] is None and matched_q is not None)
    if (not c.get("priceCleared") and c["unitPrice"] is not None) or has_historical_audit_q:
        raw_amount = c["unitPrice"] if c["unitPrice"] is not None else matched_q["amount"]
        q_region = (matched_q.get("region") if matched_q else "") or source["region"]
        raw_tax = matched_q.get("taxMode") if matched_q else None
        if raw_tax in ("included", "excluded"):
            q_tax_mode = raw_tax
        elif c["sourceKind"] in ("study_mock", "team_private"):
            q_tax_mode = "included"
        else:
            q_tax_mode = "unknown"
        q_currency = (matched_q.get("currency") if matched_q else None) or "CNY"
        q_unit = (matched_q.get("priceUnit") if matched_q else None) or "m2"
        q_status = "pending" if ineligible else "approved"
        _, q_price_kind, q_source_kind = _resolved_tier_and_kind()
        # The engine stores the start of the quoted period for display. The
        # eligibility check above uses its month-end, including on the first day.
        raw_start = (matched_q or {}).get("quotedOn")
        if team_library._parse_iso_date(raw_start) and len(raw_start) == 7:
            q_quoted_on = raw_start + "-01"
        # The engine parses dates even on pending quotes and rejects reversed
        # intervals. Keep rejected input for audit without passing invalid dates.
        if q_valid_until and q_quoted_on > q_valid_until:
            q_quoted_on = q_valid_until
        quote = dict(id="quote-" + mid, revision=1, material_id=mid, material_revision=1, supplier_id=None,
                     unit_price=str(raw_amount), quoted_on=q_quoted_on, valid_until=q_valid_until,
                     currency=q_currency, price_unit=q_unit, region=q_region, status=q_status,
                     price_kind=q_price_kind,
                     scope="material", tax_mode=q_tax_mode, freight=None, tiers=q_tiers,
                     moq=q_moq, locator=(matched_q.get("sourceLabel") if matched_q else None) or c["priceBasis"],
                     source_kind=q_source_kind)
        if matched_q and team_library.quote_date_status(matched_q, cutoff) == "invalid":
            quote.update(raw_quoted_on=raw_start, raw_valid_until=matched_q.get("validUntil"))
    if "selections" in study:
        study["selections"][mid] = {"material":mat, "quote":quote, "identity":{
            "material_id":mid, "material_revision":1, "quote_id":quote["id"] if quote else None,
            "quote_revision":1 if quote else None}}
    else:
        study.setdefault("pool_floor_selections", {})[mid] = {"material": mat, "quote": quote}


def sync_registered(study, c, *, changed_keys: set[str] | None = None):
    """Update live pricing/spec records in-place while preserving untouched frozen quotes & ceiling module packaging."""
    mid, domain = c["id"], c["domain"]
    source = study["source"]
    ck = changed_keys

    if domain != "floor":
        lib = study.setdefault("spatial_catalog", deepcopy(poc_spatial.catalog()))
        existing = next((i for i in lib[domain] if i["id"] == mid), None)
        if existing is None:
            register(study, c)
            return
        existing.update(
            name=c["name"],
            spec=c["spec"],
            thickness=c["thickness"],
            fireRating=c["fireRating"],
            note=c.get("notes", ""),
            priceBasis=c["priceBasis"],
        )
        if ck is None or "pack_size" in ck:
            existing["packSizeM2"] = c["packSizeM2"]
            if domain == "ceiling" and ck is not None and "pack_size" in ck:
                existing["panelsPerPack"] = None
        if ck is None or "pack_unit" in ck:
            existing["packUnit"] = c["packUnit"]
        if ck is None or "unit_price" in ck:
            existing["unitPrice"] = c["unitPrice"]
            if ck is not None and "unit_price" in ck:
                # Manual price override clears legacy supplier step-tiers and range bounds.
                existing["tiers"] = []
                existing["rangeLow"] = None
                existing["rangeHigh"] = None
                existing["priceTier"] = "trial" if c["unitPrice"] is not None else None
            else:
                existing["priceTier"] = (
                    "public" if c["sourceKind"] in ("official_catalog", "web_manufacturer", "pdf_knowledge", "open_epd") else "trial"
                ) if c["unitPrice"] is not None else None
        if domain == "ceiling" and (ck is None or "nrc" in ck):
            existing["nrc"] = c.get("nrc")
        if domain == "wall" and ck and "coverage" in ck:
            existing["coverage"] = c.get("coverage")
        return

    # Native mock floor material in study["source"]["materials"]
    native_mat = next((m for m in source["materials"] if m["id"] == mid), None)
    if native_mat is not None:
        native_mat["name"] = c["name"]
        native_mat["spec"] = c["spec"]
        native_mat["notes"] = c.get("notes", "")
        if ck is None or "pack_size" in ck:
            native_mat["pack_size"] = str(c["packSizeM2"]) if c["packSizeM2"] is not None else None
        if ck is None or "pack_unit" in ck:
            native_mat["pack_unit"] = c["packUnit"]
        if ck is None or "unit_price" in ck:
            quote = next((q for q in source["quotes"] if q["material_id"] == mid), None)
            if c["unitPrice"] is None:
                source["quotes"] = [q for q in source["quotes"] if q["material_id"] != mid]
            elif quote is not None:
                quote["unit_price"] = str(c["unitPrice"])
                quote["locator"] = c["priceBasis"]
            else:
                source["quotes"].append(dict(
                    id="quote-" + mid, revision=1, material_id=mid, material_revision=1, supplier_id=None,
                    unit_price=str(c["unitPrice"]), quoted_on=source["as_of"], valid_until=None,
                    currency="CNY", price_unit="m2", region=source["region"], status="approved",
                    price_kind="reference", scope="material", tax_mode="included", freight=None, tiers=[],
                    moq="0", locator=c["priceBasis"], source_kind="trial",
                ))
        return

    # Confirmed study frozen floor selection: preserve original quote identity & pack-denominated quote on metadata edits
    selections = study.get("selections", study.get("pool_floor_selections", {}))
    if mid in selections and ("selections" in study or (ck is not None and "unit_price" not in ck)):
        sel = selections[mid]
        mat = sel["material"]
        mat["name"] = c["name"]
        mat["spec"] = c["spec"]
        mat["notes"] = c.get("notes", "")
        if ck is None or "pack_size" in ck:
            mat["pack_size"] = str(c["packSizeM2"]) if c["packSizeM2"] is not None else None
        if ck is None or "pack_unit" in ck:
            mat["pack_unit"] = c["packUnit"]
        if ck is not None and "unit_price" in ck:
            if c["unitPrice"] is None:
                sel["quote"] = None
                sel.setdefault("identity", {})["quote_id"] = None
                sel["identity"]["quote_revision"] = None
            else:
                q = dict(
                    id="quote-" + mid, revision=1, material_id=mat["id"], material_revision=mat.get("revision", 1),
                    supplier_id=None, unit_price=str(c["unitPrice"]), quoted_on=source["as_of"], valid_until=None,
                    currency="CNY", price_unit="m2", region=source["region"], status="approved",
                    price_kind="reference", scope="material", tax_mode="included", freight=None, tiers=[],
                    moq="0", locator=c["priceBasis"], source_kind="trial",
                )
                sel["quote"] = q
                sel.setdefault("identity", {})["quote_id"] = q["id"]
                sel["identity"]["quote_revision"] = 1
        return

    # Custom/pooled floor selection
    container = study["selections"] if "selections" in study else study.setdefault("pool_floor_selections", {})
    container.pop(mid, None)
    register(study, c)


def isolate_study_references(study):
    for mid, card in study.get("pool_materials", {}).items():
        if not material_intake.isolate_reference(card):
            continue
        if card["domain"] == "floor":
            selection = study.get("selections", study.get("pool_floor_selections", {})).get(mid)
            if selection:
                selection["material"].update(spec=card["spec"], pack_size=(
                    str(card["packSizeM2"]) if card["packSizeM2"] is not None else None),
                    pack_unit=card["packUnit"], source_refs=[])
        else:
            for item in study.get("spatial_catalog", {}).get(card["domain"], []):
                if item["id"] == mid:
                    item.update({k: card[k] for k in ("spec", "packSizeM2", "packUnit", "fireRating", "thickness", "sourceUrl")})


def bind(study, changes, zid, c):
    if zid not in changes["assignments"]:
        raise ValueError("分区不存在。")
    locked = any(z["id"] == zid and z.get("locked") for z in study["source"]["zones"])
    if locked and not study.get("floorplan"):
        raise ValueError("锁定分区不能替换材料。")
    domain = c["domain"]
    changes["selected_zone"] = zid
    if domain == "floor":
        changes["assignments"][zid] = c["id"]
        return
    config = changes.setdefault("spatial_config", deepcopy(poc_spatial.config_for(study)))
    key = domain + "s"
    lib = study["spatial_catalog"]
    selected = config[key].setdefault(zid, deepcopy(lib["defaults"][domain]))
    selected.update(enabled=True, materialId=c["id"])
    if domain == "ceiling":
        spec = next(item for item in lib[domain] if item["id"] == c["id"])
        if selected.get("moduleSize") not in spec["moduleSizes"]:
            selected["moduleSize"] = spec["moduleSizes"][0]
        selected["nrc"] = spec["nrc"]


def add_routes(router, prefix, store, lookup, edit, result, default_workspace):
    path = prefix + "/materials"
    source_cache = OrderedDict()
    source_cache_lock = Lock()

    def cached_sources(item):
        mid = item["id"]
        with source_cache_lock:
            cached = source_cache.get(mid)
            if cached is not None and cached[0] > monotonic():
                source_cache.move_to_end(mid)
                return cached[1]

        links = live_sources(item)
        # Retry empty responses sooner so temporary provider failures can recover.
        expires = monotonic() + (300 if links else 30)
        with source_cache_lock:
            source_cache[mid] = (expires, links)
            source_cache.move_to_end(mid)
            if len(source_cache) > 128:
                source_cache.popitem(last=False)
        return links

    def context(workspace, study_id):
        study = lookup(workspace, study_id)
        isolate_study_references(study)
        directory = store.root / workspace / "swatches" / study["id"]
        directory.mkdir(parents=True, exist_ok=True)
        return study, directory

    def anchor(card, workspace):
        return attach_price_anchor(card, db_path=store.path, workspace=workspace)

    def surface_pool(study, workspace, surface):
        candidates = {c["id"]: c for c in catalog_candidates(surface, study)}
        for c in cached_cards_for_surface(store.root / "manufacturer_cache", surface):
            candidates.setdefault(c["id"], c)
        candidates.update(enriched_cards(workspace, surface))
        for c in team_library.load_team_materials(store.root, workspace):
            if c.get("domain") == surface:
                candidates[c["id"]] = c
        candidates.update((k, c) for k, c in study.get("pool_materials", {}).items() if c.get("domain") == surface)
        return candidates

    def enriched_cards(workspace, surface):
        cards = {}
        for file in (store.root / workspace / "manufacturer_cache").glob("enrich-*.json"):
            try:
                rows = json.loads(file.read_text(encoding="utf-8"))["items"]
                cards.update((r["id"], r) for r in rows if r.get("domain") == surface)
            except (OSError, ValueError, TypeError, KeyError):
                continue
        return cards

    def locate(study, directory, workspace, mid, surface=None):
        manifest = _safe_manifest_path(directory, mid)
        for s in ((surface,) if surface else ("floor", "wall", "ceiling")):
            pool = surface_pool(study, workspace, s)
            if mid in pool:
                return deepcopy(pool[mid]), pool
        if manifest.is_file():
            c = json.loads(manifest.read_text(encoding="utf-8"))
            if c["id"] == mid and (not surface or c["domain"] == surface):
                return c, surface_pool(study, workspace, c["domain"])
        raise HTTPException(404, "找不到此材料。")

    def rag_context(workspace, study_id, requested):
        from .rag_engine import get_index, workspace_docs
        from .poc_studies import COLLECTION, KIND
        if study_id and requested and study_id != requested:
            raise HTTPException(422, "试算标识不一致")
        sid = study_id or requested
        rows = []
        if sid:
            study = store.get(workspace, COLLECTION, sid)
            if not study or study.get("kind") != KIND or study.get("source_workspace") != workspace:
                raise HTTPException(404, "找不到该工作区试算")
            rows = study.get("pool_materials", {}).values()
        idx = get_index(store.root)
        return idx, workspace_docs(store.root, workspace, rows, idx.as_of)

    @router.get(path + "/rag/status")
    def rag_status(workspace: Workspace = default_workspace, study_id: str = ""):
        idx, extra = rag_context(workspace, study_id, None)
        return {**idx.status, "overlayCount": len(extra)}

    @router.post(path + "/rag/query")
    def rag_query(payload: RagQuery, workspace: Workspace = default_workspace, study_id: str = ""):
        from .rag_engine import query_rag
        idx, extra = rag_context(workspace, study_id, payload.study_id)
        return query_rag(**payload.model_dump(exclude={"study_id"}), index=idx, overlay=extra)

    @router.post(path + "/rag/compare-summary")
    def rag_compare(payload: RagCompare, workspace: Workspace = default_workspace, study_id: str = ""):
        from .rag_engine import compare_summary
        if len(set(payload.material_ids)) != len(payload.material_ids):
            raise HTTPException(422, "请选择不同材料")
        idx, extra = rag_context(workspace, study_id, payload.study_id)
        try:
            return compare_summary(payload.material_ids, idx, extra)
        except KeyError:
            raise HTTPException(404, "材料不在当前证据库中") from None

    @router.get(path + "/price-calibration")
    def price_calibration(workspace: Workspace = default_workspace, study_id: str = ""):
        study, _ = context(workspace, study_id)
        counts = Counter(anchor(c, workspace)["priceAnchor"]["anchorTier"] for s in ("floor", "wall", "ceiling")
                         for c in surface_pool(study, workspace, s).values())
        total = sum(counts.values())
        evidenced = total - counts["category_baseline"] - counts["surface_reserve"]
        coverage = dict(totalCards=total, anchoredCards=total, evidencedCards=evidenced,
                        evidencedRatio=evidenced / total if total else 0, byTier=dict(counts))
        return {k: v for k, v in load_calibration().items() if k != "seedMarketQuotes"} | {"coverage": coverage}

    @router.get(path + "/quotes/audit")
    def quotes_audit(
        workspace: Workspace = default_workspace,
        study_id: str = "",
        warn_days: int = 30,
        as_of: str | None = None,
    ):
        from .poc_studies import COLLECTION, KIND
        if as_of not in (None, "") and team_library._parse_iso_date(as_of) is None:
            raise HTTPException(422, "as_of 必须是有效的 YYYY-MM-DD 或 YYYY-MM 日期")

        by_id: dict[str, dict[str, Any]] = {}
        ledgers: dict[str, dict[tuple, dict[str, Any]]] = {}

        def include(card, origin):
            if not isinstance(card, dict) or not card.get("id"):
                return
            mid = str(card["id"])
            ledger = ledgers.setdefault(mid, {})
            # An empty study copy must not erase the workspace's selection.
            if mid not in by_id or card.get("priceQuotes") or card.get("priceCleared"):
                by_id[mid] = dict(card)
            for q in card.get("priceQuotes") or []:
                if not isinstance(q, dict):
                    continue
                key = ("id", q["id"]) if q.get("id") else team_library._quote_dedupe_key(q)
                entry = ledger.setdefault(key, {**q, "origins": []})
                if origin not in entry["origins"]:
                    entry["origins"].append(origin)

        for card in team_library.load_team_materials(store.root, workspace, for_audit=True):
            include(card, "workspace")
        if study_id:
            study = store.get(workspace, COLLECTION, study_id)
            if not study or study.get("kind") != KIND or study.get("source_workspace") != workspace:
                raise HTTPException(404, "找不到该工作区试算")
            for card in study.get("pool_materials", {}).values():
                include(card, "study")
        for mid, card in by_id.items():
            card["priceQuotes"] = list(ledgers[mid].values())
            if not card.get("activeQuoteId"):
                card["activeQuoteId"] = card.get("selectedQuoteId")
        audit = team_library.audit_quote_expirations(
            list(by_id.values()),
            ref_date=as_of,
            warn_days=warn_days,
            downgrade=False,
        )
        return {"workspace": workspace, "studyId": study_id or None, **audit}

    @router.post(path + "/substitutes")
    def substitutes(query: SubstituteQuery, workspace: Workspace = default_workspace, study_id: str = ""):
        study, directory = context(workspace, study_id)
        target, pool = locate(study, directory, workspace, query.material_id, query.surface)
        return find_substitutes(target, pool.values(), max_ratio=query.max_ratio, limit=query.limit,
                                db_path=store.path, workspace=workspace)

    @router.post(path + "/{material_id}/hunt-prices")
    def hunt_prices(material_id: str, workspace: Workspace = default_workspace, study_id: str = "", refresh: bool = False):
        study, directory = context(workspace, study_id)
        card, _ = locate(study, directory, workspace, material_id)
        cache = store.root / workspace / "manufacturer_cache"
        hunt = harvest_live_prices(card, card["domain"], cache, db_path=store.path, workspace=workspace, refresh=refresh)
        anchor(card, workspace)
        if hunt["quotes"]:
            if material_id in study.get("pool_materials", {}) and study["pool_materials"][material_id] != card:
                study["pool_materials"][material_id] = card
                save(study, workspace, False)
            save_enriched_snapshot(cache, card, hunt["meta"].get("provider"))
            remember(directory, card)
        return {"material": card, **hunt}

    @router.post(path + "/discover")
    def discover(query: Discovery, workspace: Workspace = default_workspace, study_id: str = ""):
        study, directory = context(workspace, study_id)
        cache_dir = store.root / "manufacturer_cache"
        ws_enrich_dir = store.root / workspace / "manufacturer_cache"
        # Load workspace team library once and partition by surface (eliminates 3x redundant JSON reads)
        team_all = team_library.load_team_materials(store.root, workspace)
        team_by_surface: dict[str, list[dict]] = {"floor": [], "wall": [], "ceiling": []}
        for tc in team_all:
            if tc.get("domain") in team_by_surface:
                team_by_surface[tc["domain"]].append(tc)
        cached_by_surface = {
            s: team_by_surface[s] + cached_cards_for_surface(cache_dir, s)
            for s in ("floor", "wall", "ceiling")
        }
        items = ranked(query, study, extra_candidates=cached_by_surface[query.surface], db_path=store.path, workspace=workspace)

        providers = live_providers_available()
        live_meta = {
            "available": bool(providers),
            "providers": providers,
            "triggered": False,
            "cacheHit": False,
            "provider": None,
            "searchQueries": [],
            "checkedAt": None,
            "addedCount": 0,
            "priceHuntCount": 0,
            "verifiedUrlCount": 0,
            "droppedUrlCount": 0,
            "error": None,
        }

        links = []
        if query.live and query.brief.strip():
            live_meta["triggered"] = True
            search = partial(search_manufacturer_live,
                query.brief,
                query.surface,
                cache_dir,
                limit=min(query.limit, 6),
                refresh=query.refresh,
            )
            if query.hunt_prices:
                with ThreadPoolExecutor(max_workers=2) as executor:
                    prices = executor.submit(harvest_live_prices, query.brief, query.surface, ws_enrich_dir,
                                             db_path=store.path, workspace=workspace, refresh=query.refresh)
                    live_res = executor.submit(search).result()
                    hunt = prices.result()
                    live_meta["priceHuntCount"] = len(hunt["quotes"])
                    live_meta["priceHuntMeta"] = hunt["meta"]
            else:
                live_res = search()
            live_meta["cacheHit"] = bool(live_res.get("cacheHit"))
            live_meta["provider"] = live_res.get("provider")
            live_meta["searchQueries"] = live_res.get("searchQueries") or []
            live_meta["checkedAt"] = live_res.get("checkedAt")
            live_meta["verifiedUrlCount"] = int(live_res.get("verifiedUrlCount") or 0)
            live_meta["droppedUrlCount"] = int(live_res.get("droppedUrlCount") or 0)
            live_meta["error"] = live_res.get("error")

            live_cards = live_res.get("items") or []
            if live_cards:
                pc = _parse_constraints(query)
                existing_ids = {i["id"] for i in items}
                existing_sigs = {
                    (str(i.get("brand", "")).casefold(), str(i.get("name", "")).casefold(), str(i.get("spec", "")).casefold())
                    for i in items
                }
                fresh_cards = []
                for raw_card in live_cards:
                    c = deepcopy(raw_card)
                    sig = (str(c.get("brand", "")).casefold(), str(c.get("name", "")).casefold(), str(c.get("spec", "")).casefold())
                    if c["id"] in existing_ids or sig in existing_sigs:
                        continue
                    tier, gaps, _ = evaluate_card_gaps(c, pc)
                    c["matchTier"] = ("exact", "quote", "alternative")[tier]
                    c["matchGaps"] = gaps
                    existing_ids.add(c["id"])
                    existing_sigs.add(sig)
                    fresh_cards.append(c)
                live_meta["addedCount"] = len(fresh_cards)
                # Put newly fetched manufacturer cards first so user sees live results immediately.
                items = (fresh_cards + items)[:query.limit]
                # Refresh cached surface map for brand status
                cached_by_surface[query.surface] = cached_cards_for_surface(cache_dir, query.surface)
        elif not query.local_only and query.brief.strip() and items and items[0]["sourceKind"] == "official_catalog":
            links = cached_sources(items[0])
            if links:
                items[0]["sources"] = items[0]["sources"] + links

        # Overlay workspace-scoped enriched card snapshots so private edits never cross workspaces.
        enriched_by_id = {}
        if ws_enrich_dir.is_dir():
            for p in ws_enrich_dir.glob("enrich-*.json"):
                try:
                    data = json.loads(p.read_text(encoding="utf-8"))
                    for it in data.get("items", []):
                        if isinstance(it, dict) and it.get("id"):
                            enriched_by_id[it["id"]] = it
                except (OSError, ValueError):
                    continue
        if enriched_by_id:
            items = [
                deepcopy(enriched_by_id[i["id"]]) | {"matchTier": i["matchTier"], "matchGaps": i["matchGaps"]}
                if i["id"] in enriched_by_id
                and i["id"] not in study.get("pool_materials", {})
                and i.get("sourceKind") != "team_private"
                else i
                for i in items
            ]

        for item in items:
            anchor(item, workspace)
            if item["id"] in study.get("pool_materials", {}):
                continue
            remember(directory, {k: v for k, v in item.items() if k not in ("matchTier", "matchGaps")})

        cross_hits = cross_surface_hits(query, study, extra_by_surface=cached_by_surface)
        brand_info = detect_brand_info(query.brief, study, extra_by_surface=cached_by_surface)

        relaxed = any(item["matchTier"] != "exact" for item in items)
        origin = "公开参考"
        has_team = any(i["sourceKind"] == "team_private" for i in items)
        has_web = any(i["sourceKind"] == "web_manufacturer" for i in items)
        has_pdf_kb = any(i["sourceKind"] == "pdf_knowledge" for i in items)
        has_epd = any(i["sourceKind"] == "open_epd" for i in items)
        has_official = any(i["sourceKind"] == "official_catalog" for i in items)
        has_trial = any(i["sourceKind"] not in ("official_catalog", "web_manufacturer", "pdf_knowledge", "open_epd", "team_private") for i in items)
        if has_web:
            origin = "官网联网缓存" if (live_meta["cacheHit"] or not live_meta["triggered"]) else "官网联网抽取"
        elif has_team and not (has_pdf_kb or has_epd or has_official or has_trial):
            origin = "团队私有库"
        elif has_pdf_kb or has_epd:
            origin = "团队库 / 官方手册与 EPD 知识库" if has_team else "官方手册与开放 EPD 知识库"
        elif has_trial:
            origin = "试算库与公开目录" if has_official else "试算参考"
        if links:
            origin = "联网目录"
        return {
            "items": items,
            "note": "完整匹配不足 3 项，已补入待询价或相近方案。" if relaxed else None,
            "source": origin,
            "detectedBrand": brand_info,
            "crossSurfaceHits": cross_hits,
            "parsedIntent": parse_designer_intent(query.brief, query.surface),
            "liveMeta": live_meta,
            "teamIds": [tc["id"] for tc in team_all],
        }

    def job_local(query, workspace, study_id, price_id):
        if price_id:
            study, directory = context(workspace, study_id)
            card, _ = locate(study, directory, workspace, price_id, query.surface)
            return [anchor(card, workspace)]
        offline = query.model_copy(update={"live": False, "local_only": True})
        return discover(offline, workspace, study_id)["items"]

    def job_brand(query, deadline):
        return search_manufacturer_live(query.brief, query.surface, store.root / "manufacturer_cache",
                                        limit=min(query.limit, 6), refresh=query.refresh, deadline_monotonic=deadline)

    def job_price(query, deadline, workspace, study_id, price_id):
        target = query.brief
        if price_id:
            study, directory = context(workspace, study_id)
            target, _ = locate(study, directory, workspace, price_id, query.surface)
        return harvest_live_prices(target, query.surface, store.root / workspace / "manufacturer_cache",
                                   db_path=store.path, workspace=workspace, refresh=query.refresh, deadline_monotonic=deadline)

    def job_prepare(cards, query, workspace, study_id):
        study, directory = context(workspace, study_id)
        constraints = _parse_constraints(query)
        output = []
        for candidate in cards:
            if candidate.get("domain") != query.surface:
                continue
            mid = candidate["id"]
            card = deepcopy(study.get("pool_materials", {}).get(mid, candidate))
            tier, gaps, _ = evaluate_card_gaps(card, constraints)
            anchor(card, workspace)
            if mid not in study.get("pool_materials", {}):
                remember(directory, card)
            output.append(dict(card, matchTier=("exact", "quote", "alternative")[tier], matchGaps=gaps))
        return output

    def job_add(workspace, study_id, cards):
        for attempt in range(4):
            study, _ = context(workspace, study_id)
            pool = study.setdefault("pool_materials", {})
            added = []
            for candidate in cards:
                mid = candidate["id"]
                if mid not in pool:
                    card = deepcopy(candidate)
                    register(study, card)
                    pool[mid] = card
                    added.append(mid)
            if not added:
                return []
            try:
                save(study, workspace, False)
                return added
            except Conflict:
                if attempt == 3:
                    raise

    discovery_jobs.add_routes(router, path, context, default_workspace, job_local, job_brand,
                             job_price, job_prepare, job_add)

    @router.post(path + "/intake")
    async def intake(request: Request, workspace: Workspace = default_workspace, study_id: str = ""):
        study, directory = context(workspace, study_id)
        multipart = request.headers.get("content-type", "").startswith("multipart/form-data")
        if multipart:
            async with request.form(max_files=1, max_fields=3) as form:
                file = form.get("file")
                if not isinstance(file, UploadFile):
                    raise HTTPException(422, "缺少图片文件")
                raw = await file.read(material_intake.MAX_BYTES + 1)
                name, surface = file.filename or "小样", form.get("surface")
        else:
            payload = await request.json()
            if not isinstance(payload, dict):
                raise ValueError("无效图片数据")
            data = payload.get("image")
            if not isinstance(data, str) or len(data) > material_intake.MAX_BYTES * 4 // 3 + 128:
                raise ValueError("无效图片数据或图片过大")
            try:
                raw = base64.b64decode(data.split(",")[-1], validate=True)
            except (ValueError, binascii.Error) as exc:
                raise ValueError("无效 base64 图片") from exc
            name, surface = payload.get("filename", "小样"), payload.get("surface")
        if not isinstance(name, str) or len(name) > 500:
            raise ValueError("文件名无效")
        c = await run_in_threadpool(material_intake.analyze, raw, name, surface, not multipart, study,
                                    directory, request.url.path.rsplit("/", 1)[0], workspace)
        anchor(c, workspace)
        remember(directory, c)
        return c

    @router.get(path + "/{material_id}/swatch")
    def swatch(material_id: str, workspace: Workspace = default_workspace, study_id: str = ""):
        _, directory = context(workspace, study_id)
        if not re.fullmatch(r"intake-[a-f0-9]{32}", material_id):
            raise HTTPException(404, "找不到小样")
        file = directory / (material_id + ".png")
        if not file.is_file():
            raise HTTPException(404, "找不到小样")
        return FileResponse(file, media_type="image/png", headers={"X-Content-Type-Options":"nosniff"})

    @router.get(path + "/{material_id}/reference")
    def reference_swatch(material_id: str, workspace: Workspace = default_workspace, study_id: str = ""):
        _, directory = context(workspace, study_id)
        if not re.fullmatch(r"intake-[a-f0-9]{32}", material_id):
            raise HTTPException(404, "找不到参考图")
        ref = directory / (material_id + ".ref.png")
        file = ref if ref.is_file() else (directory / (material_id + ".png"))
        if not file.is_file():
            raise HTTPException(404, "找不到参考图")
        return FileResponse(file, media_type="image/png", headers={"X-Content-Type-Options": "nosniff"})

    def save(study, workspace, canvas):
        for pooled in study.get("pool_materials", {}).values():
            budget_card = _budget_anchor_card(pooled, str(study["source"]["as_of"]))
            pooled["priceAnchor"] = anchor(budget_card, workspace)["priceAnchor"]
        projected = poc_canvas.active(study) if canvas else study
        result(store, projected)
        saved = store.write(workspace, "poc_studies", study, study["id"], study["revision"], "material_pool")
        return result(store, poc_canvas.active(saved) if canvas else saved)

    @router.post(path)
    def commit(payload: Commit, workspace: Workspace = default_workspace, study_id: str = ""):
        study, directory = context(workspace, study_id)
        if study["revision"] != payload.expected_revision:
            raise Conflict("试算版本已变化。")
        pool = study.setdefault("pool_materials", {})
        cards = []
        for review in payload.materials:
            mid = review.material_id
            if mid not in pool:
                manifest = directory / (mid + ".json")
                if not manifest.is_file():
                    raise HTTPException(404, "此材料不在本试算中。")
                c = reviewed(json.loads(manifest.read_text(encoding="utf-8")), review)
                register(study, c)
                pool[mid] = c
            if review.match_gaps is not None:
                pool[mid]["matchGaps"] = review.match_gaps
            cards.append(pool[mid])
        if payload.compare:
            study["compare_ids"] = list(dict.fromkeys(c["id"] for c in cards))
        active = poc_canvas.active(study) if payload.canvas else study
        if payload.changes is not None or payload.bind_zone_id:
            from .poc import Changes
            changes = parse(Changes, active["changes"] if payload.changes is None else payload.changes).model_dump(
                mode="json", exclude_unset=True)
            if payload.bind_zone_id:
                bind(active, changes, payload.bind_zone_id, cards[0])
            study = edit(store, study, {"expected_revision":study["revision"], "changes":changes})
        return save(study, workspace, payload.canvas)

    @router.patch(path + "/{material_id}")
    def patch_material(material_id: str, payload: MaterialPatch, workspace: Workspace = default_workspace, study_id: str = ""):
        study, directory = context(workspace, study_id)
        manifest = _safe_manifest_path(directory, material_id)
        if study["revision"] != payload.expected_revision:
            raise Conflict("试算版本已变化。")
        pool = study.setdefault("pool_materials", {})
        if material_id in pool:
            c = deepcopy(pool[material_id])
        else:
            if manifest.is_file():
                loaded = json.loads(manifest.read_text(encoding="utf-8"))
                if loaded.get("id") != material_id:
                    raise HTTPException(404, "找不到此材料。")
                c = loaded
            else:
                from .material_discovery import catalog_candidates
                found = None
                for surf in ("floor", "wall", "ceiling"):
                    found = next((item for item in catalog_candidates(surf, study) if item["id"] == material_id), None)
                    if found:
                        break
                if found is None:
                    found = next((item for item in team_library.load_team_materials(store.root, workspace) if item["id"] == material_id), None)
                if found is None:
                    raise HTTPException(404, "找不到此材料。")
                c = deepcopy(found)
        _normalize_card_types(c)
        updates = payload.model_dump(exclude_unset=True, exclude={"expected_revision", "canvas"})
        prov = c.setdefault("provenance", {})
        field_map = {
            "name": "name",
            "brand": "brand",
            "material_type": "materialType",
            "spec": "spec",
            "thickness": "thickness",
            "pack_size": "packSizeM2",
            "pack_unit": "packUnit",
            "unit_price": "unitPrice",
            "fire_class": "fireClass",
            "fire_rating": "fireRating",
            "slip_grade": "slipGrade",
            "nrc": "nrc",
            "notes": "notes",
        }
        changed_keys: set[str] = set()
        for key, value in updates.items():
            target = field_map[key]
            if key == "nrc":
                if value is not None:
                    txt = format(Decimal(str(value)), "f")
                    if "." in txt:
                        txt = txt.rstrip("0").rstrip(".")
                    value = txt
            elif key in ("slip_grade", "fire_class") and value is None:
                value = "unknown"
            elif isinstance(value, Decimal):
                value = float(value)
            elif isinstance(value, str):
                value = value.strip()
            if key in ("name", "spec") and not value:
                raise HTTPException(422, "材料名称与规格不能为空。")
            if c.get(target) == value and not (key == "unit_price" and value is None and not c.get("priceCleared")):
                continue
            changed_keys.add(key)
            c[target] = value
            if key == "slip_grade":
                c["slipRating"] = PENDING if value == "unknown" else value
                c["slipEvidence"] = "unknown"
                c["slipCite"] = None
            if key == "notes":
                c["wearAndJoint"] = value or c.get("wearAndJoint", "")
            if key in ("fire_class", "fire_rating"):
                c["fireEvidence"] = "unknown"
                c["fireCite"] = None
                c["fireStandard"] = None
                c["fireCiteUrl"] = None
            if key == "fire_class" and "fire_rating" not in updates:
                c["fireRating"] = PENDING if value == "unknown" else f"{value} 级"
                prov["fireRating"] = evidence("pending", "用户编辑 · 自填" if value != "unknown" else PENDING)
            if target in prov or c.get("referenceKind") == "category_reference":
                prov[target] = evidence("pending", "用户编辑 · 自填" if value not in (None, "", "unknown", PENDING) else PENDING)
        if "unit_price" in changed_keys:
            team_library.stamp_manual_price(c)
            c["activeQuoteId"] = None
            c["tiers"] = []
            if c["unitPrice"] is None:
                c["priceCleared"] = True
                c["priceTier"] = None
                c["priceRangeLow"] = None
                c["priceRangeHigh"] = None
                c["priceRangeNote"] = None
                c["priceBasis"] = "待补价"
            else:
                c["priceCleared"] = False
                c["priceTier"] = "trial"
                c["priceRangeLow"] = None
                c["priceRangeHigh"] = None
                c["priceRangeNote"] = None
                c["priceBasis"] = "手动录入价"
        _normalize_card_types(c)
        # Preflight workspace team_library before mutating study revision so corrupt JSON never leaves partial commit
        if c.get("sourceKind") == "team_private":
            try:
                team_library.preflight_team_library(store.root, workspace)
            except ValueError as exc:
                raise HTTPException(422, str(exc)) from exc
        pool[material_id] = c
        sync_registered(study, c, changed_keys=changed_keys)
        # Commit study revision first so a 409 conflict or validation failure never publishes dirty side effects
        out = save(study, workspace, payload.canvas)
        team_library.upsert_team_material(store.root, workspace, c)
        remember(directory, {k: v for k, v in c.items() if k not in ("matchTier", "matchGaps")})
        out["material"] = c
        return out

    @router.post(path + "/{material_id}/enrich")
    def enrich_material(material_id: str, payload: Enrich | None = None, workspace: Workspace = default_workspace, study_id: str = ""):
        """Fill missing boxes (price range, cited fire rating, colorways, PDF brochure) on any material card."""
        study, directory = context(workspace, study_id)
        manifest = _safe_manifest_path(directory, material_id)
        pool = study.get("pool_materials", {})
        if material_id in pool:
            base = deepcopy(pool[material_id])
        else:
            if manifest.is_file():
                loaded = json.loads(manifest.read_text(encoding="utf-8"))
                if loaded.get("id") != material_id:
                    raise HTTPException(404, "找不到此材料。")
                base = loaded
            else:
                from .material_discovery import catalog_candidates
                found = None
                for surf in ("floor", "wall", "ceiling"):
                    found = next((item for item in catalog_candidates(surf, study) if item["id"] == material_id), None)
                    if found:
                        break
                if found is None:
                    found = next((item for item in team_library.load_team_materials(store.root, workspace) if item["id"] == material_id), None)
                if found is None:
                    raise HTTPException(404, "找不到此材料。")
                base = deepcopy(found)

        if payload and payload.expected_revision is not None and payload.expected_revision != study["revision"]:
            raise Conflict("试算版本已变化。")
        if material_intake.isolate_reference(base) or (base.get("sourceKind") == "intake" and not base.get("sourceUrl")):
            return {"card": base, "material": base, "meta": {"ok": False, "filled": [], "error": "小样型号待核，请先核对后手动补充参数。"}}
        ws_enrich_dir = None if material_id in pool else store.root / workspace / "manufacturer_cache"
        updated, meta = enrich_material_card(deepcopy(base), ws_enrich_dir)
        if material_id in pool:
            # Only adopt missing SKU specs. Preserve all commercial fields and their evidence.
            proposal, updated = updated, deepcopy(base)
            groups = (("spec",), ("thickness",), ("packSizeM2", "packUnit"), ("coverage",), ("nrc",),
                      ("materialComposition",), ("fireRating", "fireClass", "fireStandard", "fireCite", "fireCiteUrl", "fireEvidence"),
                      ("slipRating", "slipGrade", "slipCite", "slipEvidence"), ("brochureUrl", "brochureTitle"),
                      ("sourceUrl",), ("finishes",))
            filled = []
            for field, *related in groups:
                empty = (None, "", PENDING, "unknown", [])
                if meta.get("ok") and base.get(field) in empty and proposal.get(field) not in empty:
                    filled.append(field)
                    for key in [field, *related]:
                        if key in proposal and base.get(key) in empty:
                            updated[key] = proposal[key]
                            if key in proposal.get("provenance", {}):
                                updated.setdefault("provenance", {})[key] = proposal["provenance"][key]
            labels = {"spec": "规格尺寸", "thickness": "厚度", "packSizeM2": "包装面积", "coverage": "涂布率",
                      "nrc": "吸声 NRC", "materialComposition": "材质构成", "fireRating": "防火等级",
                      "slipRating": "防滑等级", "brochureUrl": "样册原件", "sourceUrl": "材料来源", "finishes": "色卡"}
            meta = {**meta, "filled": [labels[key] for key in filled]}
            response = {}
            if filled:
                pool[material_id] = updated
                sync_registered(study, updated, changed_keys={"pack_size" if k == "packSizeM2" else k for k in filled}
                                | ({"pack_unit"} if "packSizeM2" in filled else set()))
                response["result"] = save(study, workspace, bool(payload and payload.canvas))
            return {**response, "card": updated, "material": updated, "meta": meta,
                    "revision": response["result"]["study"]["revision"] if response else study["revision"]}
        anchor(updated, workspace)
        if updated.get("sourceKind") == "team_private" and meta.get("ok"):
            team_library.upsert_team_material(store.root, workspace, updated)
        remember(directory, {k: v for k, v in updated.items() if k not in ("matchTier", "matchGaps")})
        return {"card": updated, "material": updated, "meta": meta, "revision": study["revision"]}

    @router.post(path + "/import-url")
    def import_url(payload: UrlImport, workspace: Workspace = default_workspace, study_id: str = ""):
        """Directly fetch and extract a verified material card from an official webpage or PDF brochure URL."""
        _, directory = context(workspace, study_id)
        cache_dir = store.root / "manufacturer_cache"
        try:
            card, meta = import_material_from_url(payload.url, payload.surface, cache_dir)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        anchor(card, workspace)
        remember(directory, {k: v for k, v in card.items() if k not in ("matchTier", "matchGaps")})
        return {"items": [card], "material": card, "meta": meta}

    @router.get(path + "/knowledge/stats")
    def kb_stats(workspace: Workspace = default_workspace):
        """Report local verified PDF brochure knowledge base, ÖKOBAUDAT EPD snapshot, workspace team library, and bSDD URIs."""
        stats = knowledge_base_stats()
        stats["teamPrivate"] = team_library.team_library_stats(store.root, workspace)
        stats["providers"] = provider_status()
        return stats

    @router.get(path + "/providers/status")
    def search_providers_status():
        """Report configured search & cloud OCR providers plus registered official manufacturer download centers."""
        return provider_status()

    @router.get(path + "/gov-info-prices")
    def gov_info_prices(
        surface: Literal["floor", "wall", "ceiling", "general"] | None = None,
        q: str = "",
        limit: int = 100,
        offset: int = 0,
    ):
        """Return free municipal construction info-price benchmarks (pre-tax comprehensive prices, e.g. Guangzhou)."""
        bounded = max(1, min(limit, 150))
        start = max(0, offset)
        all_matches = load_gov_info_prices(surface=surface, q=q)
        items = all_matches[start : start + bounded]
        return {
            "items": items,
            "count": len(items),
            "total": len(all_matches),
            "offset": start,
            "limit": bounded,
            "hasMore": start + len(items) < len(all_matches),
            "region": "广州",
            "taxMode": "excluded",
        }

    @router.get(path + "/free-textures")
    def free_textures(surface: Surface | None = None, q: str = "", limit: int = 48, offset: int = 0):
        """Return curated CC0 1.0 architectural PBR texture previews (ambientCG, zero-key, zero copyright risk)."""
        bounded = max(1, min(limit, 60))
        start = max(0, offset)
        all_matches = load_free_textures(surface=surface, q=q)
        items = all_matches[start : start + bounded]
        return {
            "items": items,
            "count": len(items),
            "total": len(all_matches),
            "offset": start,
            "limit": bounded,
            "hasMore": start + len(items) < len(all_matches),
            "license": "CC0 1.0 Public Domain",
        }

    @router.get(path + "/team/template")
    def team_template():
        """Download a UTF-8 BOM CSV price-sheet template for team private material batch import."""
        raw = team_library.sample_template_csv()
        return Response(
            content=raw,
            media_type="text/csv; charset=utf-8",
            headers={
                "Content-Disposition": 'attachment; filename="Aurora-Team-Materials-Template.csv"',
                "X-Content-Type-Options": "nosniff",
            },
        )

    assets = store.root / "team_library" / "pdf_assets"

    def pdf_document(doc_id):
        if not re.fullmatch(r"[a-f0-9]{16}", doc_id):
            raise HTTPException(404)
        file = store.root / "team_library" / "docs" / f"{doc_id}.pdf"
        if not file.is_file():
            raise HTTPException(404)
        return file

    def review_folder(directory, review_id):
        folder = directory / "reviews" / review_id
        if not folder.is_dir():
            raise HTTPException(404, "找不到本次复核草稿。")
        return folder

    def read_candidate(folder, mid):
        file = _safe_manifest_path(folder, mid)
        if not file.is_file():
            raise HTTPException(404, "候选卡不存在。")
        return json.loads(file.read_text(encoding="utf-8"))

    @router.get(path + "/team-pdf/{doc_id}/page/{page_num}.png")
    def pdf_page(doc_id: str, page_num: int):
        file = pdf_document(doc_id)
        if not 1 <= page_num <= pdf_catalog.MAX_PAGES:
            raise HTTPException(422, "原页超出范围。")
        target = assets / doc_id / f"page-{page_num}.png"
        if not target.exists():
            try:
                with pdf_catalog.render(file, page_num) as image:
                    pdf_catalog.save_png(image, target)
            except ValueError as exc:
                raise HTTPException(422, str(exc)) from exc
        return FileResponse(target, media_type="image/png")

    @router.get(path + "/team-pdf/{doc_id}/swatch/{swatch_id}.png")
    def pdf_swatch(doc_id: str, swatch_id: str):
        pdf_document(doc_id)
        if not re.fullmatch(r"[a-f0-9]{24}", swatch_id):
            raise HTTPException(404)
        target = assets / doc_id / (swatch_id + ".png")
        if not target.is_file():
            raise HTTPException(404)
        return FileResponse(target, media_type="image/png")

    def sync_pdf_sample(study, card):
        """Carry the reviewed texture into the pool and its registered procurement record."""
        mid = card["id"]
        updates = {key: deepcopy(card[key]) for key in ("pdfEvidence", "color", "imageUrl")}
        study["pool_materials"][mid].update(updates)
        if card["domain"] == "floor":
            for source in ("selections", "pool_floor_selections"):
                selection = study.get(source, {}).get(mid)
                if selection:
                    selection["material"].update(image_url=card["imageUrl"], color=card["color"])
        else:
            for item in study["spatial_catalog"][card["domain"]]:
                if item["id"] == mid:
                    item.update(imageUrl=card["imageUrl"], color=card["color"], bandAccent=card["color"])

    @router.post(path + "/pdf/recrop")
    def pdf_recrop(payload: PdfCrop, request: Request, workspace: Workspace = default_workspace, study_id: str = ""):
        study, directory = context(workspace, study_id)
        if not pdf_catalog.valid_bbox(payload.bbox):
            raise HTTPException(422, "裁切框无效。")
        file = pdf_document(payload.doc_id)
        base = request.url.path.removesuffix("/pdf/recrop")
        folder = review_folder(directory, payload.review_id) if payload.review_id else directory
        mid = payload.material_id
        pool = study.get("pool_materials", {})
        team = {}
        if mid and not payload.review_id:
            team_library.preflight_team_library(store.root, workspace)
            team = next((c for c in team_library.load_team_materials(store.root, workspace) if c["id"] == mid), {})
        durable = mid and not payload.review_id and (mid in pool or team)
        if durable and payload.expected_revision is None:
            raise HTTPException(422, "修改已保存卡片需要 expected_revision。")
        if payload.expected_revision is not None and study["revision"] != payload.expected_revision:
            raise Conflict("试算版本已变化。")
        if mid:
            card = deepcopy(pool.get(mid) or team) if durable else read_candidate(folder, mid)
            if card.get("pdfEvidence", {}).get("docId") != payload.doc_id:
                raise HTTPException(422, "材料与原件不匹配。")
        else:
            import hashlib
            import pdfplumber
            with pdfplumber.open(file) as pdf:
                if not 1 <= payload.page <= len(pdf.pages) <= pdf_catalog.MAX_PAGES:
                    raise HTTPException(422, "原页超出范围。")
                page = pdf.pages[payload.page-1]
                kind = pdf_catalog.manual_layout(page)
                region = pdf_catalog.Region(payload.page, kind)
                card = team_library.pdf_region_card(region, "手动小样", payload.surface,
                    hashlib.sha256(file.read_bytes()).hexdigest(), len(pdf.pages), uuid4().hex[:12])
            url = f"{base}/team/docs/{payload.doc_id}.pdf"
            card.update(name=f"手动小样 · P.{payload.page}", brochureUrl=url, sourceUrl=url)
            card["sources"][0].update(url=url, isPdf=True)
        try:
            with pdf_catalog.render(file, payload.page) as image:
                key, color = pdf_catalog.crop(image, payload.bbox, assets / payload.doc_id, payload.page)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        ev = card["pdfEvidence"]
        if ev["page"] != payload.page:
            import pdfplumber
            with pdfplumber.open(file) as pdf:
                ev["layoutKind"] = pdf_catalog.manual_layout(pdf.pages[payload.page-1])
        ev.update(page=payload.page, bbox=payload.bbox, reviewStatus="crop_reviewed", cropHash=key)
        card.update(imageUrl=f"{base}/team-pdf/{payload.doc_id}/swatch/{key}.png", color=color)
        response = {}
        if durable:
            if mid in pool:
                sync_pdf_sample(study, card)
            with team_library.pdf_sample_update(store.root, workspace, card):
                response["result"] = save(study, workspace, payload.canvas)
        remember(folder, card)
        return {**response, "card": card, "revision": response.get("result", {"study": study})["study"]["revision"]}

    @router.post(path + "/pdf/confirm")
    def pdf_confirm(payload: PdfConfirm, workspace: Workspace = default_workspace, study_id: str = ""):
        study, directory = context(workspace, study_id)
        if study["revision"] != payload.expected_revision:
            raise Conflict("试算版本已变化。")
        folder = review_folder(directory, payload.review_id)
        cards = [read_candidate(folder, mid) for mid in dict.fromkeys(payload.material_ids)]
        if payload.destination == "team":
            meta = team_library.save_team_materials(store.root, workspace, cards)
            for card in cards:
                remember(directory, card)
            return {"saved": meta, "revision": study["revision"]}
        pool = study.setdefault("pool_materials", {})
        for card in cards:
            if card["id"] not in pool:
                register(study, card)
                pool[card["id"]] = card
            elif card.get("pdfEvidence", {}).get("reviewStatus") == "crop_reviewed":
                sync_pdf_sample(study, card)
        data = save(study, workspace, payload.canvas)
        return {"result": data, "revision": data["study"]["revision"]}

    @router.get(path + "/team/docs/{doc_id}.pdf")
    def team_pdf_doc(doc_id: str):
        file = pdf_document(doc_id)
        return FileResponse(file, media_type="application/pdf", headers={"X-Content-Type-Options": "nosniff"})

    @router.post(path + "/import-batch")
    async def import_batch(request: Request, workspace: Workspace = default_workspace, study_id: str = ""):
        """Batch-import team private material library from Excel (.xlsx), CSV/TSV price sheets, or local supplier PDFs."""
        study, directory = context(workspace, study_id)
        # Study imports evaluate expiry at the costing cutoff. Workspace storage
        # independently reconciles the same ledger against today's date.
        ref_date = study["source"]["as_of"]
        async with request.form(max_files=team_library.MAX_IMPORT_FILES, max_fields=20) as form:
            raw_surface = str(form.get("surface") or "floor").strip().lower()
            default_surface = raw_surface if raw_surface in ("floor", "wall", "ceiling") else "floor"
            dry_run = str(form.get("dry_run") or "").strip().lower() in ("1", "true", "yes")
            review_id = uuid4().hex if dry_run and form.get("review") == "true" else None
            uploads = [v for k, v in form.multi_items() if k in ("file", "files") and isinstance(v, UploadFile)]
            if not uploads:
                raise HTTPException(422, "请至少选择一个 .xlsx / .csv / .tsv 报价表或 .pdf 供应商手册。")
            if len(uploads) > team_library.MAX_IMPORT_FILES:
                raise HTTPException(422, f"单次最多上传 {team_library.MAX_IMPORT_FILES} 个文件。")
            file_blobs: list[tuple[str, bytes]] = []
            for up in uploads:
                data = await up.read(team_library.MAX_IMPORT_FILE_BYTES + 1)
                if not data or len(data) > team_library.MAX_IMPORT_FILE_BYTES:
                    raise HTTPException(422, f"文件 {up.filename or '未命名'} 为空或超过 15 MB。")
                file_blobs.append((up.filename or "upload", data))

        def _process():
            all_cards: list[dict] = []
            warnings: list[str] = []
            kinds: set[str] = set()
            pdf_docs: list[tuple[bytes, list[dict]]] = []
            for fname, blob in file_blobs:
                ext = fname.rsplit(".", 1)[-1].lower() if "." in fname else ""
                if ext in ("xlsx", "csv", "tsv"):
                    cards, warns = team_library.parse_spreadsheet_bytes(
                        blob, fname, default_surface=default_surface, ref_date=ref_date,
                    )
                    kinds.add("spreadsheet")
                elif ext == "pdf":
                    cards, warns = team_library.parse_local_pdf_bytes(
                        blob, fname, default_surface=default_surface, asset_root=assets if review_id or not dry_run else None,
                        asset_url=request.url.path.removesuffix("/import-batch") + "/team-pdf")
                    pdf_docs.append((blob, cards))
                    kinds.add("pdf")
                else:
                    raise ValueError(f"不支持的文件格式：{fname}（仅支持 .xlsx / .csv / .tsv / .pdf）")
                all_cards.extend(cards)
                warnings.extend(warns)
            if (review_id or not dry_run) and all_cards:
                if not dry_run:
                    team_library.preflight_team_library(store.root, workspace)
                docs_path = request.url.path.removesuffix("/import-batch") + "/team/docs"
                for blob, cards in pdf_docs:
                    doc_id = team_library.save_team_pdf_doc(store.root, blob)
                    url = f"{docs_path}/{doc_id}.pdf"
                    for card in cards:
                        card.update(brochureUrl=url, sourceUrl=url)
                        card["sources"][0].update(url=url, isPdf=True)
                        card.setdefault("provenance", {})["sourceUrl"] = evidence("researched", url)
                        if card.get("fireEvidence") == "cited":
                            card["fireCiteUrl"] = url
            deduped = team_library.merge_team_cards(all_cards, ref_date=ref_date, resolve_missing_dimensions=False)
            for c in deduped:
                anchor(c, workspace)
            if review_id:
                folder = directory / "reviews" / review_id
                folder.mkdir(parents=True)
                for card in deduped:
                    remember(folder, card)
            save_meta = None
            if not dry_run and deduped:
                save_meta = team_library.save_team_materials(store.root, workspace, deduped)
                for c in deduped:
                    remember(directory, c)
            by_surface = {"floor": 0, "wall": 0, "ceiling": 0}
            for c in deduped:
                if c["domain"] in by_surface:
                    by_surface[c["domain"]] += 1
            return {
                "items": deduped,
                "dryRun": dry_run,
                "reviewId": review_id,
                "warnings": warnings,
                "summary": {
                    "parsedCount": len(deduped),
                    "fileCount": len(file_blobs),
                    "bySurface": by_surface,
                    "kinds": sorted(kinds),
                    "saved": save_meta,
                },
            }

        try:
            return await run_in_threadpool(_process)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc

    @router.post(path + "/import-pdf-llm")
    async def import_pdf_llm(request: Request, workspace: Workspace = default_workspace, study_id: str = ""):
        """Extract structured material SKUs from a brand catalog or local info-price PDF with verbatim page citations & telemetry."""
        from .adapters.pdf_llm_extractor import extract_pdf_skus_with_llm

        _, directory = context(workspace, study_id)
        async with request.form(max_files=1, max_fields=15) as form:
            upload = form.get("file")
            if not upload or not hasattr(upload, "read"):
                raise HTTPException(422, "请上传一个 PDF 文件。")
            blob = await upload.read(team_library.MAX_IMPORT_FILE_BYTES + 1)
            if not blob or len(blob) > team_library.MAX_IMPORT_FILE_BYTES:
                raise HTTPException(422, "PDF 文件为空或超过 15 MB。")
            fname = str(getattr(upload, "filename", "") or "catalog.pdf")
            default_surface = str(form.get("surface") or "floor").strip().lower()
            if default_surface not in ("floor", "wall", "ceiling"):
                default_surface = "floor"
            doc_kind = str(form.get("doc_kind") or "auto").strip().lower()
            if doc_kind not in ("auto", "brand_catalog", "gov_info_price"):
                doc_kind = "auto"
            pages_raw = str(form.get("pages") or "").strip()
            page_numbers = [int(p) for p in re.findall(r"\d+", pages_raw)] or None
            provider = str(form.get("provider") or "auto").strip().lower()
            source_url = str(form.get("source_url") or "").strip() or None
            source_label = str(form.get("source_label") or "").strip() or None
            dry_run = str(form.get("dry_run") or "").strip().lower() in ("1", "true", "yes")
            review_id = uuid4().hex if dry_run and str(form.get("review") or "").strip().lower() in ("1", "true", "yes") else None

        def _run():
            from . import ai_policy
            with ai_policy.guard_paid_call("PDF 供应商目录智能解析", Decimal("0.03")):
                res = extract_pdf_skus_with_llm(
                    blob,
                    fname,
                    page_numbers=page_numbers,
                    doc_kind=doc_kind,
                    default_surface=default_surface,
                    source_url=source_url,
                    source_label=source_label,
                    provider=provider if provider in ("auto", "openai", "deepseek", "gemini") else "auto",
                )
            cards = res["cards"]
            if (review_id or not dry_run) and cards:
                if not dry_run:
                    team_library.preflight_team_library(store.root, workspace)
                docs_path = request.url.path.removesuffix("/import-pdf-llm") + "/team/docs"
                doc_id = team_library.save_team_pdf_doc(store.root, blob)
                doc_url = f"{docs_path}/{doc_id}.pdf"
                for c in cards:
                    if not c.get("brochureUrl"):
                        c["brochureUrl"] = doc_url
                    if not c.get("sourceUrl"):
                        c["sourceUrl"] = doc_url
                        if c.get("sources"):
                            c["sources"][0].update(url=doc_url, isPdf=True)
            for c in cards:
                anchor(c, workspace)
            if review_id:
                folder = directory / "reviews" / review_id
                folder.mkdir(parents=True)
                for c in cards:
                    remember(folder, c)
            save_meta = None
            if not dry_run and cards:
                save_meta = team_library.save_team_materials(store.root, workspace, cards)
                for c in cards:
                    remember(directory, c)
            by_surface = {"floor": 0, "wall": 0, "ceiling": 0}
            for c in cards:
                if c.get("domain") in by_surface:
                    by_surface[c["domain"]] += 1
            return {
                "items": cards,
                "dryRun": dry_run,
                "reviewId": review_id,
                "warnings": res["warnings"],
                "documentMeta": res["documentMeta"],
                "telemetry": res["telemetry"],
                "saved": save_meta,
                "summary": {
                    "parsedCount": len(cards),
                    "fileCount": 1,
                    "bySurface": by_surface,
                    "kinds": ["pdf_llm"],
                    "saved": save_meta,
                },
            }

        try:
            return await run_in_threadpool(_run)
        except (ValueError, RuntimeError) as exc:
            raise HTTPException(422, str(exc)) from exc

    @router.delete(path + "/team/{material_id}")
    def delete_team_item(material_id: str, workspace: Workspace = default_workspace, study_id: str = ""):
        """Delete a single material from the workspace team private library."""
        context(workspace, study_id)
        try:
            deleted = team_library.delete_team_material(store.root, workspace, material_id)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        if not deleted:
            raise HTTPException(404, "团队私有库中未找到此材料。")
        return {"ok": True, "deletedId": material_id, "teamPrivate": team_library.team_library_stats(store.root, workspace)}

    @router.get(path + "/open-epd/search")
    def open_epd_search(q: str, surface: Surface = "floor", limit: int = 8,
                        workspace: Workspace = default_workspace, study_id: str = ""):
        """Live zero-auth federated search across 4 EN 15804 EPD nodes (ÖKOBAUDAT, Environdec, IBU, EPD Norway)."""
        _, directory = context(workspace, study_id)
        bounded = max(1, min(limit, 16))
        try:
            cards = search_oekobaudat_live(q, surface, limit=bounded)
        except Exception as exc:
            raise HTTPException(502, f"开放 EPD 联合检索失败：{type(exc).__name__}") from exc
        for c in cards:
            anchor(c, workspace)
            remember(directory, c)
        translated, changed = translate_epd_query(q)
        return {"items": cards, "translatedQuery": translated if changed else None, "source": "4节点开放 EPD（ÖKOBAUDAT · Environdec · IBU · EPD Norway）", "count": len(cards)}

    @router.delete(path + "/{material_id}")
    def remove(material_id: str, expected_revision: int, canvas: bool = False,
               workspace: Workspace = default_workspace, study_id: str = ""):
        study, _ = context(workspace, study_id)
        if study["revision"] != expected_revision:
            raise Conflict("试算版本已变化。")
        pool = study.get("pool_materials", {})
        if material_id not in pool:
            raise HTTPException(404, "材料未入池。")
        for changes in (study["changes"], study.get("canvas_changes") or {}):
            cfg = changes.get("spatial_config", {})
            refs = list(changes.get("assignments", {}).values())
            for key, field in (("walls","materialId"), ("ceilings","materialId"), ("splices","secondaryMaterialId")):
                refs.extend(row.get(field) for row in cfg.get(key, {}).values())
            if material_id in refs:
                raise Conflict("材料仍被分区引用。")
        c = pool.pop(material_id)
        study["compare_ids"] = [mid for mid in study.get("compare_ids", []) if mid != material_id]
        if c["domain"] == "floor":
            if "selections" in study and c["sourceKind"] != "study_frozen":
                study["selections"].pop(material_id, None)
            else:
                study.get("pool_floor_selections", {}).pop(material_id, None)
        elif c["sourceKind"] != "wall_library":
            lib = study["spatial_catalog"]
            lib[c["domain"]] = [m for m in lib[c["domain"]] if m["id"] != material_id]
        return save(study, workspace, canvas)
