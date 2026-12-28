"""Standard Merchant CSV/XLSX & Public Brand URL ingestion adapter with 4-tier price isolation & telemetry."""
from __future__ import annotations

from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
import json
from pathlib import Path
import re
import time
from typing import Any

from ..manufacturer_search import import_material_from_url
from ..team_library import parse_spreadsheet_bytes


def parse_tier_spec(raw: Any) -> list[dict[str, str]]:
    """Parse tiered pricing specs such as '50:128;120:118' or JSON arrays into engine-ready Decimal strings."""
    if not raw:
        return []
    if isinstance(raw, list):
        items = raw
    else:
        text = str(raw).strip()
        if not text:
            return []
        if text.startswith("["):
            try:
                items = json.loads(text)
            except ValueError:
                return []
        else:
            items = []
            for segment in re.split(r"[;；,\n]+", text):
                seg = segment.strip()
                if not seg:
                    continue
                m = re.match(
                    r"(?:>=|≥|满)?\s*(\d+(?:\.\d+)?)\s*(?:m[²2]|㎡|箱|包)?\s*[:：=@→\-]\s*[¥￥]?\s*(\d+(?:\.\d+)?)",
                    seg,
                    re.I,
                )
                if m:
                    items.append({"min_quantity": m.group(1), "unit_price": m.group(2)})
    normalized: list[dict[str, str]] = []
    for entry in items:
        if not isinstance(entry, dict):
            continue
        mq = entry.get("min_quantity", entry.get("minQty", entry.get("min")))
        up = entry.get("unit_price", entry.get("unitPrice", entry.get("price")))
        try:
            dmq = Decimal(str(mq))
            dup = Decimal(str(up))
            if dmq.is_finite() and dup.is_finite() and dmq > 0 and dup > 0:
                normalized.append({"min_quantity": format(dmq, "f"), "unit_price": format(dup, "f")})
        except (InvalidOperation, ValueError, TypeError):
            continue
    normalized.sort(key=lambda t: Decimal(t["min_quantity"]))
    return normalized


def classify_card_price_tier(card: dict[str, Any]) -> str | None:
    """Resolve the strict four-tier price state of an ingested card: formal | public | range | None."""
    explicit = card.get("priceTier")
    if explicit in ("formal", "public", "range", "trial"):
        return explicit
    quotes = card.get("priceQuotes") or []
    unit_price = card.get("unitPrice")
    if unit_price is not None:
        comp = [q for q in quotes if q.get("comparableM2") and q.get("amount") is not None]
        kind = (comp[-1].get("priceKind") if comp else "") or ""
        if kind in ("project_quote", "vendor_quote", "verified_quote", "bid_line"):
            return "formal"
        if kind in ("gov_info", "manufacturer_list", "retail_snapshot", "wholesale_reference", "public_reference"):
            return "public"
        if card.get("sourceKind") in ("official_catalog", "web_manufacturer", "pdf_knowledge", "open_epd"):
            return "public"
        return "trial"
    # No single-point CNY/m² unit price: check if a CNY/m² reference range exists
    for q in quotes:
        if (
            q.get("currency") == "CNY"
            and q.get("priceUnit") == "m2"
            and q.get("priceLow") is not None
            and q.get("priceHigh") is not None
        ):
            return "range"
    if card.get("priceRangeLow") is not None and card.get("priceRangeHigh") is not None:
        return "range"
    return None


def ingest_merchant_csv_bytes(
    raw: bytes,
    filename: str,
    *,
    default_surface: str = "floor",
) -> dict[str, Any]:
    """Ingest a standard merchant CSV/XLSX quote sheet with strict 4-tier classification & telemetry."""
    t0 = time.perf_counter()
    cards, warnings = parse_spreadsheet_bytes(raw, filename, default_surface=default_surface)
    tier_counts = {"formal": 0, "public": 0, "range": 0, "unpriced": 0, "trial": 0}
    for card in cards:
        tier = classify_card_price_tier(card)
        card["priceTier"] = tier
        if tier == "range":
            # Ensure reference ranges NEVER leak a fake average into unitPrice
            card["unitPrice"] = None
            rng_q = next(
                (q for q in (card.get("priceQuotes") or []) if q.get("priceLow") is not None and q.get("priceHigh") is not None),
                None,
            )
            if rng_q:
                card["priceRangeLow"] = float(rng_q["priceLow"])
                card["priceRangeHigh"] = float(rng_q["priceHigh"])
                card["priceRangeNote"] = f"¥{rng_q['priceLow']:g}–{rng_q['priceHigh']:g}/m²"
                card["priceBasis"] = f"参考区间 · {card['priceRangeNote']}"
            tier_counts["range"] += 1
        elif tier is None:
            card["unitPrice"] = None
            tier_counts["unpriced"] += 1
        else:
            tier_counts[tier] = tier_counts.get(tier, 0) + 1
    latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    return {
        "cards": cards,
        "warnings": warnings,
        "telemetry": {
            "filename": Path(filename).name,
            "cardCount": len(cards),
            "tierCounts": tier_counts,
            "latencyMs": latency_ms,
            "usage": {"promptTokens": 0, "completionTokens": 0, "totalTokens": 0},
            "estimatedCostUsd": 0.0,
            "estimatedCostCny": 0.0,
            "recordedAt": datetime.now(timezone.utc).isoformat(),
        },
    }


def ingest_public_url_with_telemetry(
    url: str,
    surface: str,
    cache_dir: Path,
) -> dict[str, Any]:
    """Fetch & parse a public brand product/datasheet URL via MATERIA's verified importer with timing telemetry."""
    t0 = time.perf_counter()
    card, meta = import_material_from_url(url, surface, cache_dir)
    latency_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    card["priceTier"] = classify_card_price_tier(card)
    return {
        "card": card,
        "meta": meta,
        "telemetry": {
            "url": url,
            "surface": surface,
            "latencyMs": latency_ms,
            "priceTier": card["priceTier"],
            "unitPrice": card.get("unitPrice"),
            "packSizeM2": card.get("packSizeM2"),
            "spec": card.get("spec"),
            "recordedAt": datetime.now(timezone.utc).isoformat(),
        },
    }
