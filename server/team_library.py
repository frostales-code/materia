"""Team private material library: Excel (.xlsx) / CSV / TSV price sheets and local supplier PDF batch ingestion."""
from __future__ import annotations

import calendar
import csv
from contextlib import contextmanager
from copy import deepcopy
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
import hashlib
import io
import json
from pathlib import Path
import re
from threading import RLock
from typing import Any
from uuid import uuid4
import zipfile

from .manufacturer_registry import lookup_brand_by_name
from .manufacturer_search import (
    FIELDS,
    PENDING,
    _clean_url,
    _is_cross_standard_fire_mismatch,
    _parse_fire,
    _parse_nrc,
    _parse_positive_float,
    _parse_slip,
    normalize_price_quote,
)

MAX_IMPORT_FILE_BYTES = 15 * 1024 * 1024
MAX_IMPORT_FILES = 10
MAX_SHEET_ROWS = 400
_TEAM_LOCK = RLock()

_HEADER_MAP: dict[str, tuple[str, ...]] = {
    "name": ("名称", "材料名称", "品名", "产品名称", "产品", "材料", "name", "product", "material", "title"),
    "brand": ("品牌", "厂家", "厂商", "供应商", "产地品牌", "brand", "manufacturer", "supplier", "vendor"),
    "surface": ("部位", "应用部位", "适用部位", "空间部位", "分类部位", "面层", "surface", "domain", "application"),
    "finish": ("表面", "表面处理", "饰面", "工艺", "质感", "finish", "surface_finish"),
    "materialType": ("种类", "品类", "材质", "材料类型", "类型", "category", "type", "materialtype"),
    "spec": ("规格", "尺寸", "规格尺寸", "模数", "spec", "size", "dimension", "dimensions"),
    "thickness": ("厚度", "厚", "thickness"),
    "unitPrice": ("单价", "工程单价", "参考单价", "含税单价", "采购价", "底价", "价格", "报价", "unitprice", "price", "rate"),
    "priceKind": ("报价类型", "价格类型", "口径类型", "pricekind", "pricetype"),
    "region": ("地区", "城市", "区域", "信息价城市", "region", "city"),
    "taxMode": ("含税口径", "税率口径", "是否含税", "taxmode", "tax"),
    "quotedOn": ("报价日期", "期数", "信息价期数", "quotedon", "date"),
    "validUntil": ("有效期", "报价有效期", "validuntil"),
    "minOrderQty": ("起订量", "最小起订量", "moq", "minorderqty"),
    "priceTiers": ("阶梯价", "阶梯报价", "批量价", "tiers", "pricetiers", "tier_prices"),
    "packSizeM2": ("箱规", "每箱面积", "包装面积", "每包面积", "每桶面积", "packsize", "packsizem2", "m2/box", "coverage_m2"),
    "packUnit": ("包装单位", "单位", "packunit", "unit"),
    "fireRating": ("防火", "防火等级", "燃烧等级", "燃烧性能", "fire", "firerating", "fireclass"),
    "slipGrade": ("防滑", "防滑等级", "slip", "slipgrade", "sliprating"),
    "nrc": ("吸声", "吸声系数", "声学", "nrc", "acoustic"),
    "coverage": ("涂布率", "理论涂布率", "coverage"),
    "sku": ("型号", "货号", "编号", "sku", "code", "model"),
    "color": ("颜色", "色号", "主色", "color", "hex"),
    "sourceUrl": ("来源", "链接", "官网", "网址", "手册链接", "url", "source", "sourceurl", "link"),
    "notes": ("备注", "说明", "性能", "特性", "节点建议", "notes", "note", "remark", "remarks"),
}

_NEUTRAL_SWATCHES = ("#9B978E", "#B6B1A8", "#7C7F84", "#A9927D", "#707A74", "#C4BDB2")


def save_team_pdf_doc(root: Path, raw: bytes) -> str:
    """Store a validated supplier PDF once, publishing it atomically."""
    if not raw.lstrip().startswith(b"%PDF") or len(raw) > MAX_IMPORT_FILE_BYTES:
        raise ValueError("无效的供应商 PDF 文件。")
    doc_id = hashlib.sha256(raw).hexdigest()[:16]
    target = root / "team_library" / "docs" / f"{doc_id}.pdf"
    with _TEAM_LOCK:
        if target.is_file():
            return doc_id
        target.parent.mkdir(parents=True, exist_ok=True)
        staging = target.with_name(f"{uuid4().hex}.tmp")
        try:
            staging.write_bytes(raw)
            staging.replace(target)
        finally:
            staging.unlink(missing_ok=True)
    return doc_id


def _team_file(root: Path, workspace: str) -> Path:
    ws = workspace if workspace in ("local", "demo") else "local"
    return root / ws / "team_library" / "materials.json"


def _read_team_items_strict(path: Path) -> list[dict[str, Any]]:
    """Read existing team library strictly so a corrupted JSON file never gets silently wiped on save."""
    if not path.is_file():
        return []
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict) or "items" not in raw or not isinstance(raw["items"], list):
            raise ValueError("invalid root schema")
        out: list[dict[str, Any]] = []
        for item in raw["items"]:
            if not isinstance(item, dict) or not item.get("id") or item.get("domain") not in ("floor", "wall", "ceiling"):
                raise ValueError("malformed item row")
            out.append(item)
        return out
    except (OSError, ValueError) as exc:
        raise ValueError("团队材料库文件损坏或无法读取，已中止写入以防数据丢失。") from exc


def preflight_team_library(root: Path, workspace: str) -> None:
    """Validate existing workspace team library file before mutating study revisions or manifests."""
    _read_team_items_strict(_team_file(root, workspace))


def load_team_materials(
    root: Path, workspace: str = "local", surface: str | None = None, *, for_audit: bool = False,
) -> list[dict[str, Any]]:
    path = _team_file(root, workspace)
    if not path.is_file():
        return []
    try:
        clean = _read_team_items_strict(path)
    except ValueError:
        return []
    rows = [c for c in clean if surface is None or c.get("domain") == surface]
    for row in rows:
        row.pop("_dimensionSources", None)
    if for_audit:
        # Audit the stored selection before applying today's eligibility window.
        return rows
    return [merge_team_cards([c])[0] for c in rows]


def _tiers_signature(tiers: Any) -> tuple:
    if not isinstance(tiers, list):
        return ()
    norm = []
    for t in tiers:
        if isinstance(t, dict):
            norm.append((str(t.get("min_quantity") or ""), str(t.get("unit_price") or "")))
    norm.sort()
    return tuple(norm)


def _quote_dedupe_key(q: dict[str, Any]) -> tuple:
    return (
        q.get("priceKind"),
        q.get("currency"),
        q.get("priceUnit"),
        q.get("region"),
        repr(q.get("quotedOn")),
        repr(q.get("validUntil")),
        q.get("taxMode"),
        q.get("minOrderQty"),
        q.get("amount"),
        q.get("priceLow"),
        q.get("priceHigh"),
        _tiers_signature(q.get("tiers")),
        q.get("sourceLabel"),
        q.get("sourceUrl"),
    )


def _parse_iso_date(value: Any) -> date | None:
    """Quote dates are calendar days or months effective through their last day."""
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}(?:-[0-9]{2})?", value):
        return None
    try:
        if len(value) == 7:
            year, month = int(value[:4]), int(value[5:])
            return date(year, month, calendar.monthrange(year, month)[1])
        return date.fromisoformat(value)
    except ValueError:
        return None


def _reference_date(value: str | None) -> date:
    if value in (None, ""):
        return date.today()
    parsed = _parse_iso_date(value)
    if parsed is None:
        raise ValueError("as_of 必须是有效的 YYYY-MM-DD 或 YYYY-MM 日期")
    return parsed


def quote_date_status(q: dict[str, Any], as_of: date) -> str:
    """Missing bounds are open. Invalid bounds can never approve a quote."""
    start = _parse_iso_date(q.get("quotedOn"))
    end = _parse_iso_date(q.get("validUntil"))
    if ((start is None and q.get("quotedOn") not in (None, ""))
            or (end is None and q.get("validUntil") not in (None, ""))
            or (start and end and start > end)):
        return "invalid"
    if start and start > as_of:
        return "future"
    if end and end < as_of:
        return "expired"
    return "eligible"


def _is_quote_expired(q: dict[str, Any], *, ref_date: str | None = None) -> bool:
    return quote_date_status(q, _reference_date(ref_date)) != "eligible"


def _tier_from_price_kind(price_kind: str | None) -> str | None:
    kind = str(price_kind or "").strip().casefold()
    if kind in ("project_quote", "vendor_quote", "verified_quote", "bid_line"):
        return "formal"
    if kind in ("gov_info", "manufacturer_list", "retail_snapshot", "wholesale_reference", "public_reference"):
        return "public"
    if kind == "reference_range":
        return "range"
    if kind:
        return "trial"
    return None


def quote_sort_key(q: dict[str, Any]) -> tuple:
    """Total-order deterministic key for active quote selection (100% row-order independent)."""
    return (
        _parse_iso_date(q.get("quotedOn")) or date.min,
        _parse_iso_date(q.get("validUntil")) or date.min,
        1 if _tier_from_price_kind(q.get("priceKind")) == "formal" else 0,
        str(q.get("priceKind") or ""),
        str(q.get("amount") if q.get("amount") is not None else ""),
        str(q.get("priceLow") if q.get("priceLow") is not None else ""),
        str(q.get("priceHigh") if q.get("priceHigh") is not None else ""),
        str(q.get("minOrderQty") or ""),
        _tiers_signature(q.get("tiers")),
        str(q.get("id") or ""),
    )


def select_active_range_quote(quotes: list[dict[str, Any]], *, ref_date: str | None = None) -> dict[str, Any] | None:
    as_of = _reference_date(ref_date)
    return max((
        q for q in quotes if isinstance(q, dict)
        and q.get("currency") == "CNY"
        and q.get("priceUnit") == "m2"
        and q.get("priceLow") is not None
        and q.get("priceHigh") is not None
        and quote_date_status(q, as_of) == "eligible"
    ), key=quote_sort_key, default=None)


_select_active_range_quote = select_active_range_quote


def _manual_trial(card: dict[str, Any]) -> bool:
    return card.get("priceTier") == "trial" and card.get("unitPrice") is not None


def _price_time(value: Any) -> datetime | None:
    """Compare manual actions as instants, retaining the local day for quote cutoffs."""
    if isinstance(value, str) and "T" in value:
        try:
            stamp = datetime.fromisoformat(value)
        except ValueError:
            return None
        return stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)
    day = _parse_iso_date(value)
    return datetime.combine(day, datetime.min.time(), timezone.utc) if day else None


def stamp_manual_price(card: dict[str, Any]) -> None:
    stamp = datetime.now().astimezone()
    for field in ("priceClearedAt", "priceEditedAt"):
        previous = _price_time(card.get(field))
        if previous and previous >= stamp:
            stamp = previous + timedelta(microseconds=1)
    if card["unitPrice"] is None:
        card["priceClearedAt"] = stamp.isoformat(timespec="microseconds")
        card.pop("priceEditedAt", None)
    else:
        card["priceEditedAt"] = stamp.isoformat(timespec="microseconds")


def _reconcile_prices(updated: dict[str, Any], items: list[dict[str, Any]], as_of: date) -> None:
    unique = {}
    for card in items:
        for q in card.get("priceQuotes") or []:
            if isinstance(q, dict):
                unique.setdefault(_quote_dedupe_key(q), q)
    quotes = sorted(unique.values(), key=quote_sort_key)
    updated["priceQuotes"] = deepcopy(quotes)

    # A later quote can supersede a dated clear, but an expired replacement
    # must never restore quotes from before that clear.
    clears = [c for c in items if c.get("priceCleared") or c.get("priceClearedAt")]
    # Undated legacy clears still fail closed. Never truncate a new clear to a
    # calendar day when saving it, since a second manual action may follow that day.
    unknown_clear = datetime.max.replace(tzinfo=timezone.utc)
    cleared_at = max((_price_time(c.get("priceClearedAt", c.get("updatedAt"))) or unknown_clear
                      for c in clears), default=None)
    clear_date = cleared_at.date() if cleared_at else None
    if cleared_at:
        updated["priceClearedAt"] = cleared_at.isoformat(timespec="microseconds") if cleared_at != unknown_clear else None
    eligible = [
        q for q in quotes if quote_date_status(q, as_of) == "eligible"
        and (clear_date is None or (
            q.get("quotedOnExplicit") is not False
            and (_parse_iso_date(q.get("quotedOn")) or date.min) > clear_date
        ))
    ]
    active = max((q for q in eligible if q.get("comparableM2") and q.get("amount") is not None),
                 key=quote_sort_key, default=None)
    rng = None if active else select_active_range_quote(eligible, ref_date=as_of.isoformat())
    trial = max((c for c in items if _manual_trial(c) and not c.get("priceCleared")),
                key=lambda c: _price_time(c.get("priceEditedAt")) or datetime.min.replace(tzinfo=timezone.utc),
                default=None)
    edited_at = _price_time(trial.get("priceEditedAt")) if trial else None
    updated.pop("priceEditedAt", None)
    if trial and (not cleared_at or (edited_at and edited_at > cleared_at)):
        if edited_at:
            updated["priceEditedAt"] = trial["priceEditedAt"]
        updated.update(priceCleared=False, activeQuoteId=None, priceTier="trial", unitPrice=trial["unitPrice"],
                       priceBasis=trial.get("priceBasis"), tiers=[], priceRangeLow=None, priceRangeHigh=None,
                       priceRangeNote=None)
        return
    if not clears and not quotes:
        # Preserve legacy prices with no ledger. They cannot establish a formal price.
        priced = next((c for c in items if c.get("unitPrice") is not None), None)
        if updated.get("unitPrice") is None and priced:
            updated.update(unitPrice=priced["unitPrice"], priceTier=priced.get("priceTier"),
                           priceBasis=priced.get("priceBasis"))
        if updated.get("priceTier") == "formal":
            updated.update(priceTier=None, activeQuoteId=None)
        return

    cleared = bool(clears and not (active or rng))
    updated.update(priceCleared=cleared, priceRangeLow=None, priceRangeHigh=None, priceRangeNote=None,
                   tiers=[], moq=None)
    if active:
        same_price = (len(items) == 1 and updated.get("unitPrice") == active["amount"]
                      and updated.get("activeQuoteId") in (None, active.get("id")))
        if not same_price or not updated.get("priceBasis"):
            updated["priceBasis"] = active.get("sourceLabel") or updated.get("priceBasis")
        updated.update(activeQuoteId=active.get("id"), unitPrice=active["amount"],
                       priceTier=_tier_from_price_kind(active.get("priceKind")),
                       moq=active.get("minOrderQty"), tiers=deepcopy(active.get("tiers") or []))
        if active.get("sourceUrl"):
            updated["priceSourceUrl"] = active["sourceUrl"]
    elif rng:
        low, high = rng["priceLow"], rng["priceHigh"]
        note = f"¥{low:g}–{high:g}/m²"
        updated.update(activeQuoteId=rng.get("id"), unitPrice=None, priceTier="range",
                       priceRangeLow=low, priceRangeHigh=high, priceRangeNote=note,
                       priceBasis=rng.get("sourceLabel") or f"参考区间 · {note}", moq=rng.get("minOrderQty"))
    else:
        updated.update(activeQuoteId=None, unitPrice=None, priceTier=None,
                       priceBasis="待补价" if cleared else "报价不在有效期内或非人民币/㎡（见报价台账）")


def merge_team_cards(
    cards: list[dict[str, Any]], *, ref_date: str | None = None, resolve_missing_dimensions: bool = True,
) -> list[dict[str, Any]]:
    """Merge canonical entities and reconcile every ledger, including singletons."""
    from .kb_canonicalizer import canonicalize_card_groups

    as_of = _reference_date(ref_date)
    results = []
    for _, updated, items in canonicalize_card_groups(cards, resolve_missing_dimensions=resolve_missing_dimensions):
        _reconcile_prices(updated, items, as_of)
        results.append(updated)
    return results


def audit_quote_expirations(
    cards: list[dict[str, Any]],
    *,
    ref_date: str | None = None,
    warn_days: int = 30,
    downgrade: bool = False,
) -> dict[str, Any]:
    """Report all expired records, but only reconcile affected price selections."""
    as_of_date = _reference_date(ref_date)
    warn_window = max(0, int(warn_days))
    expired: list[dict[str, Any]] = []
    expiring_soon: list[dict[str, Any]] = []
    active_formal_count = 0
    reconciled = []
    downgraded_ids = []

    for card in cards:
        if not isinstance(card, dict):
            continue
        quotes = [q for q in (card.get("priceQuotes") or []) if isinstance(q, dict)]
        statuses = [(q, quote_date_status(q, as_of_date)) for q in quotes]
        protected = card.get("priceCleared") or _manual_trial(card)
        active_id = None if protected else (card.get("activeQuoteId") or card.get("selectedQuoteId"))
        has_active_formal = not protected and card.get("priceTier") in (None, "formal") and any(
            status == "eligible" and _tier_from_price_kind(q.get("priceKind")) == "formal"
            and q.get("comparableM2") and q.get("amount") is not None
            and (not active_id or active_id == q.get("id"))
            and (card.get("unitPrice") is None or card["unitPrice"] == q["amount"])
            for q, status in statuses
        )
        if has_active_formal:
            active_formal_count += 1
        missing_formal = card.get("priceTier") == "formal" and not has_active_formal
        needs_reconciliation = False
        for q, status in statuses:
            tier = _tier_from_price_kind(q.get("priceKind"))
            is_active = bool(active_id and active_id == q.get("id"))
            needs_downgrade = not protected and (is_active if active_id else tier == "formal" and missing_formal)
            if status != "eligible":
                if needs_downgrade or (not protected and not active_id and (
                    card.get("priceTier") == "public" and tier == "public"
                    or card.get("priceTier") == "range" and q.get("priceLow") is not None
                )):
                    needs_reconciliation = True
                if status == "future":
                    continue
            exp_date = _parse_iso_date(q.get("validUntil"))
            delta_days = (exp_date - as_of_date).days if exp_date else None
            if status == "eligible" and (delta_days is None or delta_days > warn_window):
                continue
            entry = {
                "materialId": card.get("id"),
                "materialName": card.get("name"),
                "brand": card.get("brand"),
                "quoteId": q.get("id"),
                "priceKind": q.get("priceKind"),
                "priceTier": tier,
                "amount": q.get("amount"),
                "currency": q.get("currency"),
                "priceUnit": q.get("priceUnit"),
                "quotedOn": q.get("quotedOn"),
                "validUntil": q.get("validUntil"),
                "isActiveQuote": is_active,
                "sourceLabel": q.get("sourceLabel"),
            }
            if "origins" in q:
                entry["origins"] = deepcopy(q["origins"])
            if status in ("expired", "invalid"):
                expired.append({
                    **entry,
                    "status": status,
                    "daysOverdue": -delta_days if status == "expired" else None,
                    "downgradeRequired": needs_downgrade,
                })
            else:
                expiring_soon.append({**entry, "status": "expiring_soon", "daysRemaining": delta_days})

        if downgrade:
            after = deepcopy(card)
            if needs_reconciliation:
                _reconcile_prices(after, [card], as_of_date)
                if any(after.get(k) != card.get(k) for k in (
                    "priceTier", "activeQuoteId", "unitPrice", "priceRangeLow", "priceRangeHigh", "priceRangeNote"
                )):
                    downgraded_ids.append(card["id"])
            reconciled.append(after)

    expired.sort(key=lambda item: (-(item["daysOverdue"] or 0), str(item["materialId"] or ""), str(item["quoteId"] or "")))
    expiring_soon.sort(key=lambda item: (int(item["daysRemaining"]), str(item["materialId"] or ""), str(item["quoteId"] or "")))

    result: dict[str, Any] = {
        "asOf": as_of_date.isoformat(),
        "warnDays": warn_window,
        "summary": {
            "totalCards": len(cards),
            "activeFormalCount": active_formal_count,
            "expiringSoonCount": len(expiring_soon),
            "expiredCount": len(expired),
        },
        "expiringSoon": expiring_soon,
        "expired": expired,
    }
    if downgrade:
        result["cards"] = reconciled
        result["downgradedMaterialIds"] = downgraded_ids
    return result


def save_team_materials(root: Path, workspace: str, new_cards: list[dict[str, Any]]) -> dict[str, int]:
    from .kb_canonicalizer import canonicalize_card_groups, normalize_spec_dimensions

    path = _team_file(root, workspace)
    path.parent.mkdir(parents=True, exist_ok=True)
    with _TEAM_LOCK:
        existing = _read_team_items_strict(path)
        existing_by_id = {c["id"]: c for c in existing if isinstance(c, dict) and c.get("id")}
        # A previously unique size can become ambiguous on a later import.
        # Reopen just those provisional matches, never a whole import history.
        prior = [row for card in existing for row in card.get("_dimensionSources", [card])]
        sanitized_new: list[dict[str, Any]] = []
        for row in new_cards:
            prev = existing_by_id.get(row.get("id")) if isinstance(row, dict) else None
            if prev and isinstance(prev.get("_dimensionSources"), list) and normalize_spec_dimensions(row.get("spec")):
                dim_srcs = [s for s in prev["_dimensionSources"] if isinstance(s, dict)]
                unknown_q_keys = {
                    _quote_dedupe_key(q)
                    for s in dim_srcs
                    if not normalize_spec_dimensions(s.get("spec"))
                    for q in (s.get("priceQuotes") or [])
                    if isinstance(q, dict)
                }
                sized_q_keys = {
                    _quote_dedupe_key(q)
                    for s in dim_srcs
                    if normalize_spec_dimensions(s.get("spec"))
                    for q in (s.get("priceQuotes") or [])
                    if isinstance(q, dict)
                }
                inherited_only = unknown_q_keys - sized_q_keys
                if inherited_only and isinstance(row.get("priceQuotes"), list):
                    row_copy = deepcopy(row)
                    row_copy.pop("_dimensionSources", None)
                    kept_q = [
                        q for q in row_copy["priceQuotes"]
                        if not (isinstance(q, dict) and _quote_dedupe_key(q) in inherited_only)
                    ]
                    if len(kept_q) != len(row_copy["priceQuotes"]):
                        row_copy["priceQuotes"] = kept_q
                        if not kept_q and not row_copy.get("priceCleared") and not _manual_trial(row_copy):
                            row_copy["unitPrice"] = None
                            row_copy["priceTier"] = "inquiry"
                            row_copy["activeQuoteId"] = None
                    sanitized_new.append(row_copy)
                    continue
            sanitized_new.append(row)
        incoming = {id(row) for row in sanitized_new}
        merged = []
        added = updated = 0
        today = date.today()
        for _, card, items in canonicalize_card_groups(prior + sanitized_new):
            fresh = [row for row in items if id(row) in incoming]
            if fresh:
                if len(fresh) == len(items):
                    added += 1
                else:
                    updated += 1
            _reconcile_prices(card, items, today)
            if len({bool(normalize_spec_dimensions(row.get("spec"))) for row in items}) > 1:
                # Keep separate, deduplicated ledgers for declared and inferred sizes.
                card["_dimensionSources"] = merge_team_cards(items, resolve_missing_dimensions=False)

            # Retain a rejected selection for audit, never as an effective price.
            selected = {row["activeQuoteId"] for row in fresh if row.get("activeQuoteId")}
            if card.get("activeQuoteId") or card.get("priceCleared") or _manual_trial(card):
                card.pop("selectedQuoteId", None)
            elif len(selected) == 1:
                card["selectedQuoteId"] = selected.pop()
            merged.append(card)
        payload = json.dumps({"version": 1, "items": merged}, ensure_ascii=False, indent=2)
        staging = path.parent / f"{uuid4().hex}.tmp"
        try:
            staging.write_text(payload, encoding="utf-8")
            staging.replace(path)
        finally:
            staging.unlink(missing_ok=True)
    return {"added": added, "updated": updated, "total": len(merged)}


def upsert_team_material(root: Path, workspace: str, card: dict[str, Any]) -> None:
    if card.get("sourceKind") != "team_private":
        return
    save_team_materials(root, workspace, [card])


@contextmanager
def pdf_sample_update(root: Path, workspace: str, card: dict):
    """Serialize team changes and roll back the crop if the study revision loses its race."""
    with _TEAM_LOCK:
        path = _team_file(root, workspace)
        items = _read_team_items_strict(path)
        idx = next((i for i, c in enumerate(items) if c.get("id") == card["id"]), None)
        if idx is None:
            yield
            return
        existing = items[idx]
        updated = deepcopy(existing)
        sample = card["pdfEvidence"]
        # Keep the crop on its source as well if a future size split reopens the match.
        for row in [updated, *updated.get("_dimensionSources", [])]:
            evidence = row.get("pdfEvidence") or {}
            if row is not updated and evidence.get("docId") != sample.get("docId"):
                continue
            for key in ("page", "bbox", "reviewStatus", "layoutKind", "cropHash", "swatchId", "swatchKey"):
                if key in sample:
                    evidence[key] = deepcopy(sample[key])
            # The study may predate workspace corrections. Only fill gaps.
            if sample.get("fieldCitations"):
                evidence["fieldCitations"] = {**deepcopy(sample["fieldCitations"]), **(evidence.get("fieldCitations") or {})}
            row.update(imageUrl=card["imageUrl"], color=card["color"], pdfEvidence=evidence)

        def _write_items(rows: list[dict[str, Any]]) -> None:
            payload = json.dumps({"version": 1, "items": rows}, ensure_ascii=False, indent=2)
            staging = path.parent / f"{uuid4().hex}.tmp"
            try:
                staging.write_text(payload, encoding="utf-8")
                staging.replace(path)
            finally:
                staging.unlink(missing_ok=True)

        items[idx] = updated
        _write_items(items)
        try:
            yield
        except Exception:
            items[idx] = existing
            _write_items(items)
            raise


def delete_team_material(root: Path, workspace: str, material_id: str) -> bool:
    path = _team_file(root, workspace)
    if not path.is_file():
        return False
    with _TEAM_LOCK:
        existing = _read_team_items_strict(path)
        kept = [c for c in existing if c.get("id") != material_id]
        if len(kept) == len(existing):
            return False
        payload = json.dumps({"version": 1, "items": kept}, ensure_ascii=False, indent=2)
        staging = path.parent / f"{uuid4().hex}.tmp"
        try:
            staging.write_text(payload, encoding="utf-8")
            staging.replace(path)
        finally:
            staging.unlink(missing_ok=True)
    return True


def team_library_stats(root: Path, workspace: str = "local") -> dict[str, Any]:
    items = load_team_materials(root, workspace)
    by_surface = {"floor": 0, "wall": 0, "ceiling": 0}
    brands: set[str] = set()
    priced = 0
    for item in items:
        d = item.get("domain")
        if d in by_surface:
            by_surface[d] += 1
        if item.get("brand"):
            brands.add(str(item["brand"]))
        if item.get("unitPrice") is not None:
            priced += 1
    return {
        "total": len(items),
        "bySurface": by_surface,
        "brandCount": len(brands),
        "pricedCount": priced,
    }


def _normalize_surface(raw: str, default_surface: str) -> str:
    txt = (raw or "").strip().casefold()
    if not txt:
        return default_surface
    if any(k in txt for k in ("ceiling", "吊顶", "天花", "顶面", "矿棉", "吸音板", "格栅", "铝扣板")):
        return "ceiling"
    if any(k in txt for k in ("wall", "墙面", "内墙", "墙砖", "涂料", "乳胶漆", "护墙", "壁纸", "墙板")):
        return "wall"
    if any(k in txt for k in ("floor", "地面", "地砖", "地板", "地毯", "水磨石", "卷材", "石塑", "木地板")):
        return "floor"
    return default_surface


def _norm_header(text: str) -> str:
    s = str(text or "").strip().casefold()
    # Strip parenthetical unit suffixes like (元/m²), (m²), (¥/㎡) cleanly without deleting letter 'm' from words like 'Name'
    s = re.sub(r"[（(][^）)]*(?:元|¥|￥|m²|m2|㎡|mm|cny|rmb)[^）)]*[）)]", "", s)
    s = re.sub(r"(?:元\s*/\s*(?:m²|m2|㎡)|/\s*(?:m²|m2|㎡)|¥|￥|㎡)", "", s)
    return re.sub(r"[\s_\-（）()【】\[\]/:：]+", "", s)


def _match_header_column(raw_header: str) -> str | None:
    cleaned = _norm_header(raw_header)
    if not cleaned:
        return None
    # Pass 1: exact match across all fields so '材料单价' / '材料类型' / 'PackSizeM2' / 'Name' never get hijacked
    for field, aliases in _HEADER_MAP.items():
        for alias in aliases:
            if cleaned == _norm_header(alias):
                return field
    # Pass 2: longest-alias-first substring match (excluding overly generic '材料'/'产品' when combined with other nouns)
    ranked_aliases: list[tuple[int, str, str]] = []
    for field, aliases in _HEADER_MAP.items():
        for alias in aliases:
            norm = _norm_header(alias)
            if len(norm) >= 2 and norm not in ("材料", "产品", "规格", "单位"):
                ranked_aliases.append((len(norm), norm, field))
    ranked_aliases.sort(key=lambda x: -x[0])
    for _, norm, field in ranked_aliases:
        if norm in cleaned:
            return field
    return None


def _parse_money(raw: Any, *, header_hint: str = "") -> tuple[float | None, str | None]:
    if raw is None or isinstance(raw, bool):
        return None, None
    s = str(raw).strip()
    if not s or s.casefold() in ("null", "none", "-", "待补", "待询", "待补价", "n/a"):
        return None, None
    # Check both raw header and cell text for non-CNY currencies (EN + ZH) or non-m²/compound pricing units
    for label, text in (("表头", header_hint), ("单元格", s)):
        if text and re.search(r"(?:USD|EUR|GBP|HKD|JPY|AUD|CAD|SGD|HK\$|US\$|\$|€|£|美元|美金|欧元|英镑|港币|港元|日元)", text, re.I):
            return None, f"{label}含非人民币币种「{text[:24]}」，已标为待补价"
        if text and re.search(
            r"(?:[/／]\s*(?:m[³3]|立方米|立方|box|pack|ctn|carton|piece|pc|pcs|roll|sheet|lot|kg|ton|t|小时|每小时|时|天|日|月|年|hr|hour|day|month|yr|year|m(?!2|²)|箱|桶|包|片|张|根|卷|批|项|块|条|套|支|公斤|千克|克|吨|米|延米|升)(?:\b|$|[)）\s/／]))",
            text,
            re.I,
        ):
            return None, f"{label}为非按㎡计价「{text[:24]}」，已标为待补价"
    if re.search(r"(?:(?:^|[¥￥$€£]|CNY|RMB)\s*-\s*\d|\d\s*[-–~至]\s*\d)", s, re.I):
        return None, f"价格为区间或负数「{s[:24]}」，已标为待补价"
    hit = re.fullmatch(
        r"\s*(?:CNY|RMB|¥|￥)?\s*(\d+(?:,\d+)*(?:\.\d+)?|\.\d+)\s*(?:元)?(?:\s*[/／]\s*(?:m[²2]|㎡|平米|平方米))?\s*",
        s,
        re.I,
    )
    if not hit:
        return None, f"无法解析单价「{s[:24]}」，已标为待补价"
    num_str = hit.group(1)
    if "," in num_str:
        if not re.fullmatch(r"\d{1,3}(?:,\d{3})+(?:\.\d+)?", num_str):
            return None, f"千分位/小数格式不明「{s[:24]}」，已标为待补价"
        num_str = num_str.replace(",", "")
    try:
        dec = Decimal(num_str)
    except InvalidOperation:
        return None, f"单价格式无效「{s[:24]}」"
    if not dec.is_finite() or dec <= 0 or dec > Decimal("1000000"):
        return None, f"单价超出有效范围「{s[:24]}」"
    return float(dec), None


def _guess_color(name: str, material_type: str, explicit: str = "") -> str:
    if re.fullmatch(r"#[0-9a-fA-F]{6}", explicit.strip()):
        return explicit.strip().upper()
    hay = f"{name} {material_type}".casefold()
    if any(k in hay for k in ("木", "橡", "胡桃", "wood", "oak")):
        return "#9B7E60"
    if any(k in hay for k in ("白", "珍珠", "卡拉拉", "white")):
        return "#E7E5DF"
    if any(k in hay for k in ("黑", "炭", "深灰", "dark", "charcoal")):
        return "#4B4F55"
    if any(k in hay for k in ("绿", "鼠尾草", "green")):
        return "#7E8E81"
    if any(k in hay for k in ("蓝", "靛", "blue")):
        return "#5F7286"
    idx = int(hashlib.sha1(hay.encode("utf-8")).hexdigest()[:8], 16) % len(_NEUTRAL_SWATCHES)
    return _NEUTRAL_SWATCHES[idx]


def _normalize_price_kind(raw: str) -> str:
    txt = (raw or "").strip().casefold()
    if not txt:
        return "vendor_quote"
    if any(k in txt for k in ("区间", "range")):
        return "reference_range"
    if any(k in txt for k in ("信息价", "造价站", "gov", "info")):
        return "gov_info"
    if any(k in txt for k in ("厂家", "价表", "目录价", "manufacturer", "list")):
        return "manufacturer_list"
    if any(k in txt for k in ("中标", "政采", "招标", "bid")):
        return "bid_line"
    if any(k in txt for k in ("批发", "1688", "公开参考", "公开价", "市场参考", "参考估算", "试算参考", "空间验收试算", "public_reference", "reference_estimate", "wholesale")):
        return "wholesale_reference"
    if any(k in txt for k in ("零售", "电商", "京东", "淘宝", "retail")):
        return "retail_snapshot"
    if any(k in txt for k in ("已核验", "正式报价", "合同", "项目报价", "project_quote", "verified")):
        return "project_quote"
    return "vendor_quote"


def _normalize_tax_mode(raw: str) -> str:
    txt = (raw or "").strip().casefold()
    if not txt:
        return "unknown"
    if any(k in txt for k in ("除税", "不含税", "未税", "excluded")):
        return "excluded"
    if any(k in txt for k in ("含税", "增值税", "included")):
        return "included"
    return "unknown"


def _parse_price_record(
    raw: Any,
    *,
    header_hint: str = "",
    price_kind_raw: str = "",
    region: str = "",
    tax_mode_raw: str = "",
    quoted_on: str = "",
    valid_until: str = "",
    ref_date: str | None = None,
    min_order_qty: str = "",
    source_label: str = "",
    source_url: str | None = None,
) -> tuple[float | None, dict[str, Any] | None, str | None]:
    """Parse a spreadsheet price cell into (comparable_m2_unit_price, structured_price_quote, warning)."""
    unit_price, warn = _parse_money(raw, header_hint=header_hint)
    s = "" if raw is None or isinstance(raw, bool) else str(raw).strip()
    if not s or s.casefold() in ("null", "none", "-", "待补", "待询", "待补价", "n/a"):
        return None, None, None

    kind = _normalize_price_kind(price_kind_raw)
    tax_mode = _normalize_tax_mode(tax_mode_raw or header_hint)
    if unit_price is not None:
        quote = normalize_price_quote(
            price_kind=kind,
            amount=unit_price,
            price_unit="m2",
            currency="CNY",
            region=region,
            quoted_on=quoted_on,
            valid_until=valid_until or None,
            tax_mode=tax_mode,
            min_order_qty=min_order_qty or None,
            source_label=source_label,
            source_url=source_url,
        )
        # normalize_price_quote stamps undated sheets on import. That timestamp
        # is not a contractual start date, especially for retrospective studies.
        if not quoted_on:
            quote["quotedOn"] = None
        status = quote_date_status(quote, _reference_date(ref_date))
        if status != "eligible":
            reason = {"invalid": "日期无效", "expired": "已过期", "future": "尚未生效"}[status]
            return None, quote, f"报价（{quoted_on} 至 {valid_until}）{reason}，已保留至台账且不自动参与算量"
        return unit_price, quote, None

    # Reject negative prices outright (including currency-prefixed "¥-180/m²" or "$-50"!)
    if re.search(r"(?:^|[¥￥$€£]|CNY|RMB|USD|EUR|GBP|HKD|JPY)\s*-\s*\d", s, re.I):
        return None, None, warn

    # Reject malformed comma-grouped numbers like "12,34" (never split into range 12–34!)
    for bad_comma in re.findall(r"\d+(?:,\d+)+", s):
        if not re.fullmatch(r"\d{1,3}(?:,\d{3})+", bad_comma):
            return None, None, warn

    # Preserve non-comparable quotes (per-box, per-sheet, per-kg, per-ton, per-m3, per-day, lump-sum lot, range, foreign currency) honestly in priceQuotes
    combined = f"{header_hint} {s}"
    currency = "CNY"
    for pat, cur in (
        (r"HK\$|\bHKD\b|港币|港元", "HKD"),
        (r"US\$|\bUSD\b|美元|美金", "USD"),
        (r"AU\$|\bAUD\b", "AUD"),
        (r"CA\$|\bCAD\b", "CAD"),
        (r"S\$|\bSGD\b", "SGD"),
        (r"\bEUR\b|€|欧元", "EUR"),
        (r"\bGBP\b|£|英镑", "GBP"),
        (r"\bJPY\b|日元", "JPY"),
        (r"\$", "USD"),
    ):
        if re.search(pat, combined, re.I):
            currency = cur
            break

    unit = "m2"
    unit_map = (
        (r"(?:m[²2]|㎡|平米|平方米)\s*[/／]\s*(?:小时|时|hr|hour)(?:\b|$|[)）\s])", "m2/hour"),
        (r"(?:m[²2]|㎡|平米|平方米)\s*[/／]\s*(?:天|日|day)(?:\b|$|[)）\s])", "m2/day"),
        (r"(?:m[²2]|㎡|平米|平方米)\s*[/／]\s*(?:月|month)(?:\b|$|[)）\s])", "m2/month"),
        (r"(?:/|／|元\s*/?\s*)\s*(?:m[³3]|立方米|立方|cbm)(?:\b|$|[)）\s])", "m3"),
        (r"(?:/|／|元\s*/?\s*)\s*(?:批|项|lot)(?:\b|$|[)）\s])", "lot"),
        (r"(?:/|／|元\s*/?\s*)\s*(?:吨|ton|t)(?:\b|$|[)）\s])", "ton"),
        (r"(?:/|／|元\s*/?\s*)\s*(?:kg|公斤|千克)(?:\b|$|[)）\s])", "kg"),
        (r"(?:/|／|元\s*/?\s*)\s*(?:箱|box|carton|ctn)(?:\b|$|[)）\s])", "box"),
        (r"(?:/|／|元\s*/?\s*)\s*(?:桶|bucket|pail)(?:\b|$|[)）\s])", "bucket"),
        (r"(?:/|／|元\s*/?\s*)\s*(?:张|sheet)(?:\b|$|[)）\s])", "sheet"),
        (r"(?:/|／|元\s*/?\s*)\s*(?:片|块|pcs?|piece)(?:\b|$|[)）\s])", "piece"),
        (r"(?:/|／|元\s*/?\s*)\s*(?:卷|roll)(?:\b|$|[)）\s])", "roll"),
        (r"(?:/|／|元\s*/?\s*)\s*(?:包|pack)(?:\b|$|[)）\s])", "pack"),
        (r"(?:/|／|元\s*/?\s*)\s*(?:米|延米|m(?!2|²|3|³))(?:\b|$|[)）\s])", "m"),
    )
    for pat, u_name in unit_map:
        if re.search(pat, combined, re.I):
            unit = u_name
            break

    # Strip area/volume/dimension unit suffixes BEFORE extracting numeric amounts so "USD 50/m2" or "180/m3" never grabs "2"/"3"!
    num_clean = re.sub(r"(?:/|／)\s*(?:m[²2³3]|㎡|sqm|cbm|平米|平方米|立方)(?:\s*[/／]\s*(?:天|日|月|年|day|month))?", "", s, flags=re.I)
    num_clean = re.sub(r"\bm[23]\b", "", num_clean, flags=re.I)
    nums_raw = re.findall(r"(?<![A-Za-z0-9.])\d+(?:,\d{3})*(?:\.\d+)?(?![A-Za-z0-9.])", num_clean)
    nums: list[float] = []
    for n in nums_raw[:2]:
        try:
            v = float(n.replace(",", ""))
            if v > 0:
                nums.append(v)
        except ValueError:
            continue

    amount = nums[0] if len(nums) == 1 else None
    p_low = min(nums) if len(nums) >= 2 else None
    p_high = max(nums) if len(nums) >= 2 else None
    if amount is None and p_low is None:
        return None, None, warn

    quote = normalize_price_quote(
        price_kind=kind,
        amount=amount,
        price_low=p_low,
        price_high=p_high,
        price_unit=unit,
        currency=currency,
        region=region,
        quoted_on=quoted_on,
        valid_until=valid_until or None,
        tax_mode=tax_mode,
        min_order_qty=min_order_qty or None,
        source_label=source_label,
        source_url=source_url,
        note=f"原始报价：{s[:48]}（非人民币元/m²，未自动参与算量）",
    )
    # Explicitly force comparableM2=False because _parse_money rejected it for direct m2 BOQ math
    if not quoted_on:
        quote["quotedOn"] = None
    quote["comparableM2"] = False
    return None, quote, warn


def _build_team_card(
    *,
    name: str,
    brand: str,
    surface: str,
    material_type: str,
    spec: str,
    thickness: str,
    unit_price: float | None,
    pack_size: float | None,
    pack_unit: str,
    fire_raw: str,
    fire_cite: str | None,
    fire_standard: str | None,
    fire_evidence: str,
    slip_raw: str,
    slip_cite: str | None,
    slip_evidence: str,
    nrc_raw: str,
    coverage: str | None,
    sku: str,
    color_raw: str,
    source_url: str | None,
    notes: str,
    origin_label: str,
    finish: str = "",
    brochure_title: str | None = None,
    price_quotes: list[dict[str, Any]] | None = None,
    pack_size_derived: bool = False,
    pack_size_formula: str | None = None,
    pack_pieces_per_box: int | None = None,
    evidence_items: list[dict[str, Any]] | None = None,
    evidence_conflicts: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    from .kb_canonicalizer import normalize_finish, normalize_thickness

    sku_part = sku.strip().casefold()
    sig = f"{surface}|{brand.casefold()}|{name.casefold()}|{spec.casefold()}|{sku_part}"
    # The name/spec already contribute to the ID. Include variant information
    # supplied only in separate sheet columns so it cannot collide downstream.
    gauge = normalize_thickness(thickness)
    finish_key = normalize_finish({"finish": finish, "materialType": material_type})
    if gauge or finish_key:
        sig += f"|{gauge}|{finish_key}"
    mid = f"team-{surface}-{hashlib.sha1(sig.encode('utf-8')).hexdigest()[:10]}"
    # Reject invalid cross-standard pairings (e.g. EN13501-1 Class A) and pass standard into _parse_fire
    if _is_cross_standard_fire_mismatch(fire_standard or fire_raw, fire_raw):
        fire_class, fire_rating = "unknown", PENDING
        fire_evidence = "unverified"
    else:
        fire_class, fire_rating = _parse_fire(fire_raw, fire_standard or "")
    if fire_standard and fire_rating != PENDING and fire_standard.upper() not in fire_rating.upper():
        fire_rating = f"{fire_rating} ({fire_standard})"
    slip_grade, slip_rating = _parse_slip(slip_raw)
    # Detect NRC range in spreadsheet cells (e.g. "0.50–0.70" / "0.50 to 0.70") -> record conflict instead of collapsing to 0.5!
    row_conflicts = list(evidence_conflicts or [])
    nrc_range_hit = re.search(r"(0\.\d{1,2}|1\.00?)\s*(?:[-–—~至到]|\bto\b)\s*(0\.\d{1,2}|1\.00?)", nrc_raw or "", re.I)
    if nrc_range_hit:
        v1, v2 = _parse_nrc(nrc_range_hit.group(1)), _parse_nrc(nrc_range_hit.group(2))
        vals = [v for v in (v1, v2) if v]
        nrc_val = None
        if len(set(vals)) >= 2:
            row_conflicts.append({
                "field": "nrc",
                "values": list(dict.fromkeys(vals)),
                "note": f"表格填报 NRC 为区间（{'–'.join(vals)}），须结合具体厚度与安装构造确认单值",
            })
    else:
        nrc_val = _parse_nrc(nrc_raw) if nrc_raw else None
    evidence_conflicts = row_conflicts or None
    color = _guess_color(name, material_type, color_raw)
    clean_url = _clean_url(source_url)
    checked_at = date.today().isoformat()

    prov = {f: {"state": "pending", "basis": PENDING} for f in FIELDS}
    prov["domain"] = {"state": "researched", "basis": origin_label}
    if spec and spec != PENDING:
        prov["spec"] = {"state": "researched", "basis": origin_label}
    if thickness and thickness != PENDING:
        prov["thickness"] = {"state": "researched", "basis": origin_label}
    if pack_size is not None:
        prov["packSizeM2"] = {
            "state": "researched",
            "basis": f"{origin_label}(推算) · {pack_size_formula}" if pack_size_derived and pack_size_formula else origin_label,
        }
    if unit_price is not None:
        prov["unitPrice"] = {"state": "researched", "basis": origin_label}
    if fire_rating != PENDING:
        prov["fireRating"] = {"state": "researched", "basis": fire_cite or origin_label}
    if slip_grade != "unknown":
        prov["slipGrade"] = {"state": "researched", "basis": slip_cite or origin_label}
    if nrc_val:
        prov["nrc"] = {"state": "researched", "basis": origin_label}
    elif evidence_conflicts and any(c.get("field") == "nrc" for c in evidence_conflicts):
        cf_note = next((c.get("note") for c in evidence_conflicts if c.get("field") == "nrc"), "多值冲突待核")
        prov["nrc"] = {"state": "pending", "basis": cf_note}
    if coverage:
        prov["coverage"] = {"state": "researched", "basis": origin_label}
    if clean_url:
        prov["sourceUrl"] = {"state": "researched", "basis": clean_url}

    sources: list[dict[str, Any]] = []
    if clean_url:
        sources.append({
            "title": f"{brand or '供应商'} · {name}"[:90],
            "url": clean_url,
            "date": checked_at,
            "kind": "团队报价表",
        })
    else:
        sources.append({
            "title": origin_label,
            "date": checked_at,
            "kind": "团队私有库",
        })

    return {
        "id": mid,
        "material_id": mid,
        "applyToken": mid,
        "domain": surface,
        "name": name[:160],
        "sourceKind": "team_private",
        "brand": brand[:80] or "团队私有供应商",
        "sku": sku[:60] or mid.upper(),
        **({"finish": finish} if finish else {}),
        "materialType": material_type[:80] or ("地面主材" if surface == "floor" else "墙面主材" if surface == "wall" else "吊顶主材"),
        "spec": spec[:200] or PENDING,
        "thickness": thickness[:60] or PENDING,
        "packSizeM2": pack_size,
        "packUnit": (pack_unit.strip()[:24] if pack_unit else "") or ("箱" if pack_size is not None else PENDING),
        "packSizeDerived": bool(pack_size_derived),
        "packSizeFormula": pack_size_formula,
        "packPiecesPerBox": pack_pieces_per_box,
        "unitPrice": unit_price,
        "priceTier": (
            "formal"
            if unit_price is not None and any(
                q.get("comparableM2") and q.get("priceKind") in ("project_quote", "vendor_quote", "bid_line")
                for q in (price_quotes or [])
            )
            else "public"
            if unit_price is not None and any(
                q.get("comparableM2") and q.get("priceKind") in ("gov_info", "manufacturer_list", "retail_snapshot", "wholesale_reference", "public_reference")
                for q in (price_quotes or [])
            )
            else "range"
            if unit_price is None and any(
                q.get("currency") == "CNY" and q.get("priceUnit") == "m2" and q.get("priceLow") is not None and q.get("priceHigh") is not None
                for q in (price_quotes or [])
            )
            else None
        ),
        "priceRangeLow": next(
            (q.get("priceLow") for q in (price_quotes or []) if q.get("currency") == "CNY" and q.get("priceUnit") == "m2" and q.get("priceLow") is not None and q.get("priceHigh") is not None),
            None,
        ),
        "priceRangeHigh": next(
            (q.get("priceHigh") for q in (price_quotes or []) if q.get("currency") == "CNY" and q.get("priceUnit") == "m2" and q.get("priceLow") is not None and q.get("priceHigh") is not None),
            None,
        ),
        "priceRangeNote": next(
            (f"¥{q['priceLow']:g}–{q['priceHigh']:g}/m²" for q in (price_quotes or []) if q.get("currency") == "CNY" and q.get("priceUnit") == "m2" and q.get("priceLow") is not None and q.get("priceHigh") is not None),
            None,
        ),
        "priceSourceUrl": clean_url,
        "priceBasis": (
            "已核验报价"
            if unit_price is not None and any(q.get("comparableM2") and q.get("priceKind") in ("project_quote",) for q in (price_quotes or []))
            else "公开参考价"
            if unit_price is not None and any(q.get("comparableM2") and q.get("priceKind") in ("gov_info", "manufacturer_list", "retail_snapshot", "wholesale_reference", "public_reference") for q in (price_quotes or []))
            else "团队报价表"
            if unit_price is not None
            else (
                next(
                    (f"参考区间 · ¥{q['priceLow']:g}–{q['priceHigh']:g}/m²" for q in (price_quotes or []) if q.get("currency") == "CNY" and q.get("priceUnit") == "m2" and q.get("priceLow") is not None and q.get("priceHigh") is not None),
                    "待补价",
                )
            )
        ),
        "priceQuotes": list(price_quotes or []),
        "evidenceItems": list(evidence_items or []),
        "evidenceConflicts": list(evidence_conflicts or []),
        "color": color,
        "brochureUrl": clean_url if (clean_url and clean_url.lower().endswith(".pdf")) else None,
        "brochureTitle": brochure_title,
        "sources": sources,
        "sourceUrl": clean_url,
        "fireClass": fire_class,
        "fireRating": fire_rating,
        "fireStandard": fire_standard,
        "fireCite": fire_cite,
        "fireCiteUrl": clean_url if fire_evidence == "cited" else None,
        "fireEvidence": fire_evidence if fire_rating != PENDING else "unknown",
        "slipGrade": slip_grade,
        "slipRating": slip_rating,
        "slipCite": slip_cite,
        "slipEvidence": slip_evidence if slip_grade != "unknown" else "unknown",
        "nrc": nrc_val,
        "coverage": coverage,
        "wearAndJoint": notes[:240] or f"导入自 {origin_label}。",
        "notes": notes[:400] or f"导入自 {origin_label}",
        "recommendedDetailId": "",
        "provenance": prov,
    }


def parse_spreadsheet_bytes(
    raw: bytes,
    filename: str,
    *,
    default_surface: str = "floor",
    ref_date: str | None = None,
) -> tuple[list[dict[str, Any]], list[str]]:
    """Parse .xlsx, .csv, or .tsv vendor price/material tables into canonical Aurora cards."""
    suffix = Path(filename).suffix.lower()
    rows: list[list[str]] = []
    warnings: list[str] = []

    if suffix == ".xlsx":
        import openpyxl

        try:
            wb = openpyxl.load_workbook(io.BytesIO(raw), read_only=True, data_only=True)
        except (zipfile.BadZipFile, KeyError, OSError, ValueError) as exc:
            raise ValueError(f"{Path(filename).name} 不是有效的 Excel (.xlsx) 文件或文件已损坏。") from exc
        try:
            ws = wb.active
            if ws is None:
                raise ValueError("Excel 文件中没有可读工作表。")
            for row in ws.iter_rows(values_only=True):
                vals = ["" if cell is None else str(cell).strip() for cell in row]
                if any(vals):
                    rows.append(vals)
                if len(rows) > MAX_SHEET_ROWS + 5:
                    warnings.append(f"表格超过 {MAX_SHEET_ROWS} 行，仅解析前 {MAX_SHEET_ROWS} 行。")
                    break
        except Exception as exc:
            raise ValueError(f"{Path(filename).name} 读取失败，工作表 XML 或文件结构可能已损坏。") from exc
        finally:
            wb.close()
    elif suffix in (".csv", ".tsv"):
        text = ""
        for enc in ("utf-8-sig", "utf-8", "gb18030", "gbk"):
            try:
                text = raw.decode(enc)
                break
            except UnicodeDecodeError:
                continue
        if not text:
            raise ValueError("无法识别 CSV/TSV 文件编码，请使用 UTF-8 或 GBK 保存。")
        delimiter = "\t" if suffix == ".tsv" or ("\t" in text.splitlines()[0] and "," not in text.splitlines()[0]) else ","
        reader = csv.reader(io.StringIO(text), delimiter=delimiter)
        for row in reader:
            vals = [cell.strip() for cell in row]
            if any(vals):
                rows.append(vals)
            if len(rows) > MAX_SHEET_ROWS + 5:
                warnings.append(f"表格超过 {MAX_SHEET_ROWS} 行，仅解析前 {MAX_SHEET_ROWS} 行。")
                break
    else:
        raise ValueError("仅支持 .xlsx、.csv 或 .tsv 报价表。")

    if len(rows) < 2:
        raise ValueError("表格至少需要 1 行表头和 1 行材料数据。")

    # Find header row within first 5 rows (strictly '>' keeps the earliest credible header on ties)
    header_idx = 0
    col_map: dict[int, str] = {}
    for idx in range(min(5, len(rows))):
        probe: dict[int, str] = {}
        row_has_other_surface = any(
            re.sub(r"[\s_\-()（）\[\]/\\:：*]+", "", str(c or "")).casefold() != "面层"
            and _match_header_column(c) == "surface"
            for c in rows[idx]
        )
        for c_i, cell in enumerate(rows[idx]):
            cleaned_hdr = re.sub(r"[\s_\-()（）\[\]/\\:：*]+", "", str(cell or "")).casefold()
            field = _match_header_column(cell)
            if cleaned_hdr == "面层":
                # P1-02: Order-independent '面层' disambiguation (check whole row for another surface col,
                # and require exact surface tokens so finish values like '地板纹' never match as 'floor').
                if row_has_other_surface:
                    field = "finish"
                else:
                    sample_vals = [
                        str(r[c_i]).strip().casefold()
                        for r in rows[idx + 1 : idx + 6]
                        if c_i < len(r) and str(r[c_i]).strip()
                    ]
                    looks_surface = bool(sample_vals) and all(
                        re.fullmatch(r"floor|wall|ceiling|地面|地砖|地板|墙面|墙砖|内墙|外墙|吊顶|天花|顶面|顶棚", v)
                        for v in sample_vals
                    )
                    field = "surface" if looks_surface else "finish"
            if field and field not in probe.values():
                probe[c_i] = field
        if "name" in probe.values() and len(probe) > len(col_map):
            header_idx = idx
            col_map = probe
    if "name" not in col_map.values():
        raise ValueError("未在表头中识别到「材料名称 / 品名 / Name」列，可下载标准模板参考。")

    raw_headers = {field: rows[header_idx][c_i] for c_i, field in col_map.items() if c_i < len(rows[header_idx])}
    price_header_hint = raw_headers.get("unitPrice", "")

    cards: list[dict[str, Any]] = []
    skipped = 0
    origin_label = f"团队报价表 · {Path(filename).name}"

    for row_no, row in enumerate(rows[header_idx + 1 : header_idx + 1 + MAX_SHEET_ROWS], start=header_idx + 2):
        record: dict[str, str] = {}
        for c_i, field in col_map.items():
            if c_i < len(row) and row[c_i]:
                record[field] = row[c_i].strip()
        name = record.get("name", "").strip()
        if not name:
            skipped += 1
            continue
        surface = _normalize_surface(record.get("surface") or f"{record.get('materialType', '')} {name}", default_surface)
        brand = record.get("brand", "").strip()
        spec = record.get("spec", "").strip() or PENDING
        thickness = record.get("thickness", "").strip()
        if thickness and re.fullmatch(r"\d+(?:\.\d+)?", thickness):
            thickness = f"{thickness} mm"
        unit_price, price_quote, price_warn = _parse_price_record(
            record.get("unitPrice"),
            header_hint=price_header_hint,
            price_kind_raw=record.get("priceKind", ""),
            region=record.get("region", ""),
            tax_mode_raw=record.get("taxMode", ""),
            quoted_on=record.get("quotedOn", ""),
            ref_date=ref_date,
            valid_until=record.get("validUntil", ""),
            min_order_qty=record.get("minOrderQty", ""),
            source_label=origin_label,
            source_url=record.get("sourceUrl", "").strip() or None,
        )
        if price_quote is not None and record.get("priceTiers"):
            from .adapters.merchant_adapter import parse_tier_spec
            parsed_tiers = parse_tier_spec(record.get("priceTiers"))
            if parsed_tiers:
                price_quote["tiers"] = parsed_tiers
                tier_sig = _tiers_signature(parsed_tiers)
                price_quote["id"] = "pq-" + hashlib.sha1(f"{price_quote['id']}|{tier_sig}".encode("utf-8")).hexdigest()[:10]
        if price_warn and len(warnings) < 8:
            warnings.append(f"第 {row_no} 行「{name[:16]}」：{price_warn}")
        raw_pack_cell = record.get("packSizeM2", "")
        if raw_pack_cell and re.search(r"(?:克|千克|公斤|斤|吨|kg|ton|片|块|张|根|条|支|套|pcs?\b|pieces?|桶|升|L\b|ml|mm|cm|m[³3]|立方)", raw_pack_cell, re.I):
            pack_size = None
            if len(warnings) < 8:
                warnings.append(f"第 {row_no} 行「{name[:16]}」：箱规「{raw_pack_cell[:20]}」含非面积单位，已留空待补")
        else:
            pack_size = _parse_positive_float(raw_pack_cell, max_val=5000)
        pack_unit = record.get("packUnit", "").strip()
        fire_raw = record.get("fireRating", "").strip()
        slip_raw = record.get("slipGrade", "").strip()
        nrc_raw = record.get("nrc", "").strip()
        coverage = record.get("coverage", "").strip() or None
        sku = record.get("sku", "").strip()
        color_raw = record.get("color", "").strip()
        source_url = record.get("sourceUrl", "").strip() or None
        notes = record.get("notes", "").strip()

        card = _build_team_card(
            name=name,
            brand=brand,
            surface=surface,
            material_type=record.get("materialType", "").strip(),
            finish=record.get("finish", ""),
            spec=spec,
            thickness=thickness or PENDING,
            unit_price=unit_price,
            pack_size=pack_size,
            pack_unit=pack_unit,
            fire_raw=fire_raw,
            fire_cite=f"团队表填报 · {fire_raw}" if fire_raw else None,
            fire_standard=None,
            fire_evidence="unverified" if fire_raw else "unknown",
            slip_raw=slip_raw,
            slip_cite=f"团队表填报 · {slip_raw}" if slip_raw else None,
            slip_evidence="unverified" if slip_raw else "unknown",
            nrc_raw=nrc_raw,
            coverage=coverage,
            sku=sku,
            color_raw=color_raw,
            source_url=source_url,
            notes=notes,
            origin_label=origin_label,
            price_quotes=[price_quote] if price_quote else [],
        )
        cards.append(card)

    if skipped:
        warnings.append(f"已跳过 {skipped} 行空名称记录。")
    if not cards:
        raise ValueError("未能从表格中解析出有效材料行。")
    # File-local dimensions are incomplete until the workspace is included.
    return merge_team_cards(cards, ref_date=ref_date, resolve_missing_dimensions=False), warnings


def parse_local_pdf_bytes(
    raw: bytes,
    filename: str,
    *,
    default_surface: str = "floor",
    asset_root: Path | None = None,
    asset_url: str = "/api/poc/materials/team-pdf",
) -> tuple[list[dict[str, Any]], list[str]]:
    from . import pdf_catalog

    if len(raw) > MAX_IMPORT_FILE_BYTES or not raw.lstrip().startswith(b"%PDF"):
        raise ValueError("无效的 PDF 文件或超过大小上限。")
    digest = hashlib.sha256(raw).hexdigest()
    directory = asset_root / digest[:16] if asset_root else None
    try:
        regions, count, warnings = pdf_catalog.analyze(raw, directory)
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError(f"{Path(filename).name} PDF 解析失败，文件可能已损坏或受密码保护。") from exc
    cards = []
    for idx, region in enumerate(regions):
        card = pdf_region_card(region, filename, default_surface, digest, count, str(idx))
        if region.sample:
            key, card["color"] = region.sample
            if directory is not None:
                card["imageUrl"] = f"{asset_url}/{digest[:16]}/swatch/{key}.png"
        cards.append(card)
    return cards, warnings


def pdf_region_card(region, filename, default_surface, digest, count, identifier):
    pages = region.text
    full_text = "\n".join(t for _, t in pages)
    clean_stem = Path(filename).stem or "本地样册材料"
    from .pdf_catalog import attributed_fields

    facts, citations = attributed_fields(region)
    spec = facts.get("spec", PENDING)
    thickness = facts.get("thickness", PENDING)
    brand_obj = lookup_brand_by_name(f"{clean_stem} {full_text[:600]}")
    brand = brand_obj.name if brand_obj else ""
    inferred_surface = _normalize_surface(f"{clean_stem} {full_text[:800]}", default_surface)

    title_name = region.model or (clean_stem if count == 1 else f"{clean_stem} · P.{region.page}")

    note_parts = [f"本地供应商 PDF 解析 · {Path(filename).name}"]
    if facts.get("fireCite"):
        note_parts.append(facts["fireCite"])
    if facts.get("slipCite"):
        note_parts.append(facts["slipCite"])
    if facts.get("nrc"):
        note_parts.append(f"NRC {facts['nrc']}")
    if facts.get("packSizeDerived") and facts.get("packSizeFormula"):
        note_parts.append(f"箱规推算：{facts['packSizeFormula']}")
    elif facts.get("packPiecesPerBox") and facts.get("packSizeM2") is None:
        note_parts.append(f"仅见每箱 {facts['packPiecesPerBox']} 片（缺单片尺寸，未自动换算面积）")
    card = _build_team_card(
        name=title_name,
        brand=brand,
        surface=inferred_surface,
        material_type="供应商样册材料",
        spec=spec,
        thickness=thickness,
        unit_price=None,
        pack_size=facts.get("packSizeM2"),
        pack_unit="箱" if facts.get("packSizeM2") is not None else PENDING,
        fire_raw=facts.get("fireRating", ""),
        fire_cite=facts.get("fireCite"),
        fire_standard=facts.get("fireStandard"),
        fire_evidence="cited" if facts.get("fireRating") else "unknown",
        slip_raw=facts.get("slipGrade", ""),
        slip_cite=facts.get("slipCite"),
        slip_evidence="cited" if facts.get("slipGrade") else "unknown",
        nrc_raw=facts.get("nrc", ""),
        coverage=facts.get("coverage"),
        sku=region.model,
        color_raw="",
        source_url=None,
        notes=" · ".join(note_parts),
        origin_label=f"本地供应商 PDF · {Path(filename).name}",
        brochure_title=Path(filename).name,
        pack_size_derived=bool(facts.get("packSizeDerived")),
        pack_size_formula=facts.get("packSizeFormula"),
        pack_pieces_per_box=facts.get("packPiecesPerBox"),
        evidence_items=facts.get("evidenceItems"),
        evidence_conflicts=facts.get("evidenceConflicts"),
    )
    mid = f"team-{inferred_surface}-{digest[:16]}-{identifier}"
    status = {"render_only": "render_crop_suggested", "scanned_review": "scanned_review"}.get(
        region.kind, "ready" if region.sample and region.model and not region.needs_review and not card["evidenceConflicts"] else "needs_review")
    card.update(id=mid, material_id=mid, applyToken=mid, sku=region.model or PENDING,
                pdfEvidence={"docId": digest[:16], "docSha256": digest, "page": region.page, "pageCount": count,
                             "bbox": list(region.bbox), "layoutKind": region.kind, "reviewStatus": status,
                             "fieldCitations": citations})
    return card


def sample_template_csv() -> bytes:
    """Return a UTF-8 BOM CSV template that opens cleanly in Excel on Windows."""
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow([
        "材料名称", "品牌", "部位", "种类", "规格尺寸", "厚度",
        "单价(元/m²)", "报价类型", "地区", "含税口径", "有效期",
        "每箱面积(m²)", "包装单位", "防火等级", "防滑等级", "吸声NRC", "型号", "备注",
    ])
    writer.writerow([
        "诺贝尔 塞尚灰哑光通体砖", "诺贝尔", "地面", "哑光瓷砖", "600×1200 mm", "10 mm",
        "138", "供应商报价", "上海", "含税", "2026-12-31",
        "1.44", "箱", "A1fl", "R10", "", "RS80912", "2026 华东区工程集采底价（含税不含运）",
    ])
    writer.writerow([
        "立邦 工程净味哑光内墙乳胶漆", "立邦", "墙面", "乳胶漆", "18L/桶 · 两遍涂刷", "0.15 mm",
        "26", "供应商报价", "上海", "含税", "2026-12-31",
        "90", "桶", "A级", "", "", "QA218-18L", "华东项目协议价，按理论涂布率 5m²/L 两遍核算",
    ])
    writer.writerow([
        "可耐福 高吸声矿棉板 600×600", "可耐福", "吊顶", "矿棉吸音板", "600×600 mm", "15 mm",
        "62", "信息价", "深圳", "除税", "2026-11",
        "5.76", "箱", "A级", "", "0.70", "AMF-15", "办公区标准跌级暗架，16片/箱",
    ])
    return buf.getvalue().encode("utf-8-sig")
