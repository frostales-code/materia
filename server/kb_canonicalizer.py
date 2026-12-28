"""Cross-source SKU canonicalizer and physical-spec conflict arbitrator (MIC-227 / KB-1).

Merges identical SKUs ingested from heterogeneous sources (brand PDF manuals,
merchant CSV/XLSX quotes, and verified web pages) into one canonical material entity
while keeping physical specification facts strictly decoupled from the 4-tier price ledger.
"""
from __future__ import annotations

from copy import deepcopy
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import json
import re
from typing import Any
import unicodedata

PENDING_TOKENS = ("", "待补充", "待核", "unknown", "na", "n/a", "none", "-")
_BRAND_SUFFIX_RE = re.compile(
    r"(?:股份有限公司|有限责任公司|有限公司|集团|建材|瓷砖|陶瓷|石材|装饰材料|大理石瓷砖|大理石|co\.?,?\s*ltd\.?|s\.?r\.?l\.?|group|ceramiche|ceramics?)$",
    re.I,
)
_AUTO_SKU_PREFIX_RE = re.compile(r"^(?:team|pdfllm|web|intake|poc|epd)[-_]", re.I)


def _norm_text(raw: Any) -> str:
    if raw is None:
        return ""
    return unicodedata.normalize("NFKC", str(raw)).strip()


def _is_meaningful(raw: Any) -> bool:
    return _norm_text(raw).casefold() not in PENDING_TOKENS


def normalize_brand(brand: Any) -> str:
    text = _norm_text(brand).casefold()
    if not text or text in PENDING_TOKENS:
        return ""
    prev = None
    while prev != text:
        prev = text
        text = _BRAND_SUFFIX_RE.sub("", text).strip(" ·-_.,/()")
    return re.sub(r"\s+", "", text)


def normalize_sku(sku: Any, card_id: str = "") -> str:
    text = _norm_text(sku)
    if not text or text.casefold() in PENDING_TOKENS:
        return ""
    if _AUTO_SKU_PREFIX_RE.match(text):
        return ""
    if card_id and text.upper() == card_id[-8:].upper():
        return ""
    compact = re.sub(r"[\s\-_/·]+", "", text).casefold()
    # Require at least 3 chars and at least one digit to avoid collapsing generic prose words
    if len(compact) < 3 or not any(ch.isdigit() for ch in compact):
        return ""
    return compact


def normalize_spec_dimensions(spec: Any) -> str:
    text = _norm_text(spec).casefold()
    if not text or text in PENDING_TOKENS:
        return ""
    text = re.sub(r"(?<=\d)\s*[x×*]\s*(?=\d)", "x", text)
    m = re.search(r"(\d{2,5})x(\d{2,5})(?:\s*(cm|mm))?", text)
    if not m:
        return ""
    a, b = int(m.group(1)), int(m.group(2))
    unit = m.group(3)
    if unit == "cm" or (unit is None and max(a, b) <= 180):
        a, b = a * 10, b * 10
    lo, hi = sorted((a, b))
    return f"{lo}x{hi}"


def _norm_decimal_str(raw: Any) -> str:
    text = _norm_text(raw)
    if not text or text.casefold() in PENDING_TOKENS:
        return ""
    m = re.search(r"(\d+(?:[.,]\d+)?)", text)
    if not m:
        return ""
    try:
        dec = Decimal(m.group(1).replace(",", ".")).normalize()
        return format(dec, "f")
    except InvalidOperation:
        return ""


def normalize_thickness(raw: Any) -> str:
    """Compare explicit gauges in millimetres, retaining fractional precision."""
    value = _norm_decimal_str(raw)
    if value and re.search(r"cm|厘米", _norm_text(raw), re.I):
        return format((Decimal(value) * 10).normalize(), "f")
    return value


_THIRD_DIM = re.compile(
    r"\d{2,5}\s*[x×*]\s*\d{2,5}\s*(?:mm|cm)?\s*[x×*]\s*(\d+(?:[.,]\d+)?\s*(?:mm|cm)?)", re.I
)
_FINISHES = {
    "matte": r"哑光|亚光|哑面|亚面|\bmatte?\b",
    "polished": r"抛光|亮光|亮面|镜面|高光|\b(?:polished|glossy|gloss)\b",
    "soft": r"柔光|柔面|\b(?:soft|satin)\b",
    "textured": r"纹理面|凹凸|荔枝面|肌理|粗面|磨砂|结构面|\btextured\b",
}


def normalize_finish(card: dict[str, Any]) -> str:
    # Prefer a declared finish to a generic material category or family name.
    for field in ("surfaceFinish", "finish", "finishType", "surface", "spec", "name", "materialType"):
        raw = _norm_text(card.get(field)).casefold()
        if raw in PENDING_TOKENS:
            continue
        matches = [key for key, pattern in _FINISHES.items() if re.search(pattern, raw)]
        if matches:
            return "+".join(matches)
        if field in ("surfaceFinish", "finish", "finishType"):
            return raw
    return ""


def _norm_physical_value(field: str, raw: Any) -> str:
    if not _is_meaningful(raw):
        return ""
    if field == "thickness":
        return normalize_thickness(raw)
    if field in ("packSizeM2", "nrc"):
        return _norm_decimal_str(raw)
    if field in ("fireRating", "slipGrade"):
        return re.sub(r"\s+", "", _norm_text(raw)).upper()
    return _norm_text(raw).casefold()


def _source_authority_rank(card: dict[str, Any], field: str) -> tuple[int, str]:
    """Higher tuple wins when picking a non-conflicting canonical value (row-order independent)."""
    ev = card.get("pdfEvidence") or {}
    cites = ev.get("fieldCitations") or {}
    cite = cites.get(field) if isinstance(cites, dict) else None
    if isinstance(cite, dict) and cite.get("verified") is True:
        return (4, str(card.get("id") or ""))
    if ev.get("layoutKind") == "llm_structured_pdf":
        return (3, str(card.get("id") or ""))
    sk = str(card.get("sourceKind") or "")
    if sk in ("official_catalog", "pdf_knowledge", "web_manufacturer"):
        return (2, str(card.get("id") or ""))
    if sk == "team_private":
        return (1, str(card.get("id") or ""))
    return (0, str(card.get("id") or ""))


def _source_descriptor(card: dict[str, Any], field: str) -> dict[str, Any]:
    ev = card.get("pdfEvidence") or {}
    cites = ev.get("fieldCitations") or {}
    cite = cites.get(field) if isinstance(cites, dict) else None
    page = None
    if isinstance(cite, dict) and isinstance(cite.get("page"), int):
        page = cite["page"]
    elif isinstance(ev.get("page"), int):
        page = ev["page"]
    sources = card.get("sources") or []
    first_src = sources[0] if sources and isinstance(sources[0], dict) else {}
    label = (
        card.get("brochureTitle")
        or first_src.get("title")
        or first_src.get("kind")
        or card.get("sourceKind")
        or card.get("id")
    )
    url = card.get("sourceUrl") or card.get("brochureUrl") or first_src.get("url")
    return {
        "cardId": card.get("id"),
        "source": str(label),
        "page": page,
        "url": url,
    }


def _variant(card: dict[str, Any]) -> tuple[str, str, str]:
    domain = _norm_text(card.get("domain") or "floor").casefold()
    brand = normalize_brand(card.get("brand"))
    sku = normalize_sku(card.get("sku"), str(card.get("id") or ""))
    identity = f"sku::{domain}::{brand}::{sku}" if brand and sku else f"id::{card.get('id')}"
    gauges = {normalize_thickness(card.get("thickness"))}
    inline = _THIRD_DIM.search(_norm_text(card.get("spec")))
    if inline:
        gauges.add(normalize_thickness(inline[1]))
    return identity, "+".join(sorted(gauges - {""})), normalize_finish(card)


def canonical_sku_key(card: dict[str, Any]) -> str:
    """An exact key never drops a declared finish or third dimension."""
    return "::".join((*_variant(card), normalize_spec_dimensions(card.get("spec"))))


def _nominal_thickness_match(rows, precise_rows) -> bool:
    """A whole-mm sheet observation can disagree with a verified fractional PDF value.

    Only reconcile with corroborating manufacturer data at the same pack size.
    Explicit third dimensions and different declared finishes remain distinct.
    """
    if any(_THIRD_DIM.search(_norm_text(c.get("spec"))) for c in rows + precise_rows):
        return False
    if not all(c.get("sourceKind") == "team_private" and not c.get("pdfEvidence") for c in rows):
        return False
    packs = {_norm_decimal_str(c.get("packSizeM2")) for c in rows}
    return (
        len(packs) == 1 and "" not in packs
        and any(_source_authority_rank(c, "thickness")[0] == 4
                and _norm_decimal_str(c.get("packSizeM2")) in packs for c in precise_rows)
        and any(c.get("sourceKind") == "web_manufacturer" for c in precise_rows)
    )


def _group_cards_canonically(
    cards: list[dict[str, Any]], *, resolve_missing_dimensions: bool,
) -> list[tuple[str, list[dict[str, Any]]]]:
    """Build all dimensioned groups before assigning any incomplete row."""
    known = {}
    unknown = {}
    for card in cards:
        variant = _variant(card)
        dim = normalize_spec_dimensions(card.get("spec"))
        if dim:
            known.setdefault((*variant, dim), []).append(card)
        else:
            unknown.setdefault(variant, []).append(card)

    # Keep the existing cross-source thickness conflict contract for a uniquely
    # corroborated nominal observation, without rounding exact variant keys.
    by_size = {}
    for key in known:
        identity, gauge, finish, dim = key
        if identity.startswith("sku::"):
            by_size.setdefault((identity, dim), []).append(key)
    for keys in by_size.values():
        if len(keys) != 2:
            continue  # Missing finish must never bridge multiple variants.
        precise, nominal = sorted(keys, key=lambda key: "." not in key[1])
        gauge = precise[1]
        if "." not in gauge or "+" in gauge or precise[2]:
            continue
        rounded = str(Decimal(gauge).to_integral_value(rounding=ROUND_HALF_UP))
        if nominal[1] == rounded and _nominal_thickness_match(known[nominal], known[precise]):
            known[precise].extend(known.pop(nominal))

    by_variant = {}
    for key in known:
        by_variant.setdefault(key[:3], []).append(key)
    for variant, rows in unknown.items():
        candidates = by_variant.get(variant, [])
        key = candidates[0] if resolve_missing_dimensions and len(candidates) == 1 else (*variant, "")
        known.setdefault(key, []).extend(rows)

    groups = []
    for key, rows in sorted(known.items()):
        if len(rows) > 1:
            rows.sort(key=lambda c: (str(c.get("id")), json.dumps(c, sort_keys=True, default=str)))
        groups.append(("::".join(key), rows))
    return groups


def _pick_canonical_base(items: list[dict[str, Any]]) -> dict[str, Any]:
    """Deterministically choose the base card regardless of input row order."""
    def base_key(c: dict[str, Any]) -> tuple:
        sk = str(c.get("sourceKind") or "")
        # Prefer team_private/official_catalog stable IDs over ephemeral web cards, then tie-break by id
        sk_rank = {"team_private": 3, "official_catalog": 2, "pdf_knowledge": 2, "web_manufacturer": 1}.get(sk, 0)
        has_pdf = 1 if c.get("pdfEvidence") else 0
        return (sk_rank, has_pdf, str(c.get("id") or ""))

    ordered = sorted(items, key=base_key)
    return deepcopy(ordered[-1])


def _resolved(conflict: dict[str, Any]) -> bool:
    return conflict.get("resolved") is True or conflict.get("status") == "resolved"


def _lock_conflicts(merged: dict[str, Any], conflicts: list[dict[str, Any]]) -> None:
    """A repeated observation cannot resolve an earlier disagreement."""
    for conflict in conflicts:
        if not isinstance(conflict, dict) or _resolved(conflict):
            continue
        field = conflict.get("field")
        if field not in ("fireRating", "slipGrade", "nrc"):
            continue
        merged.setdefault("provenance", {})[field] = {
            "state": "pending", "basis": conflict.get("note") or "跨源多值冲突待人工核对",
        }
        evidence = {"fireRating": "fireEvidence", "slipGrade": "slipEvidence", "nrc": "nrcEvidence"}
        merged[evidence[field]] = "pending"
        if field == "nrc":
            merged[field] = None


def _copy_pdf_citation(card, citation):
    """Bind a copied citation to its original document, even across repeated merges."""
    result = deepcopy(citation)
    if not isinstance(result, dict):
        return result
    ev = card["pdfEvidence"]
    identity = {k: ev.get(k) or card.get(k) for k in ("docId", "docSha256", "brochureTitle")}
    if any(result.get(k) and identity[k] and result[k] != identity[k] for k in ("docId", "docSha256")):
        return result  # A prior merge already attached a different document.
    for key, value in identity.items():
        if value and not result.get(key):
            result[key] = value
    return result


def _copy_evidence_record(merged, winner, field):
    """Keep the winning claim, citation and PDF excerpt on the same source."""
    if field == "fireRating":
        related = ("fireClass", "fireStandard", "fireEvidence", "fireCite", "fireCiteUrl")
    elif field == "slipGrade":
        related = ("slipStandard", "slipEvidence", "slipCite", "slipCiteUrl")
        merged["slipRating"] = winner[field]
    else:
        related = ("nrcEvidence", "nrcCite", "nrcCiteUrl")
    for key in related:
        merged[key] = deepcopy(winner.get(key))
    citations = (merged.get("pdfEvidence") or {}).get("fieldCitations", {})
    source = (winner.get("pdfEvidence") or {}).get("fieldCitations") or {}
    for key in (field, *related):
        if key in source:
            citations[key] = _copy_pdf_citation(winner, source[key])
        else:
            citations.pop(key, None)


def arbitrate_physical_specs(
    items: list[dict[str, Any]],
    merged: dict[str, Any],
) -> list[dict[str, Any]]:
    """Reconcile whole observations. Keep unresolved disputes across reimports."""
    conflicts = {}
    for card in items:
        for cf in card.get("evidenceConflicts") or []:
            if isinstance(cf, dict):
                sig = (cf.get("field"), tuple(sorted(str(v) for v in (cf.get("values") or []))))
                if sig not in conflicts or _resolved(conflicts[sig]):
                    conflicts[sig] = deepcopy(cf)

    for field in ("spec", "thickness", "packSizeM2", "fireRating", "slipGrade", "nrc"):
        observations = {}
        for card in sorted(items, key=lambda c: _source_authority_rank(c, field), reverse=True):
            raw = card.get(field)
            value = normalize_spec_dimensions(raw) if field == "spec" else _norm_physical_value(field, raw)
            if not value:
                continue
            if field == "fireRating":
                standard = re.sub(r"[\s-]+", "", _norm_text(card.get("fireStandard"))).upper()
                value = f"{standard}::{value}"
            observations.setdefault(value, card)
        if not observations:
            continue

        winner = next(iter(observations.values()))
        merged[field] = winner[field]
        if field in ("fireRating", "slipGrade", "nrc"):
            _copy_evidence_record(merged, winner, field)
        if field == "packSizeM2" and _is_meaningful(winner.get("packUnit")):
            merged["packUnit"] = winner["packUnit"]

        prov = merged.setdefault("provenance", {})
        if len(observations) == 1:
            desc = _source_descriptor(winner, field)
            page_tag = f" P.{desc['page']}" if desc["page"] else ""
            prov[field] = deepcopy((winner.get("provenance") or {}).get(field)) or {
                "state": "researched", "basis": f"{desc['source']}{page_tag}",
            }
            continue

        claims = []
        for normalized, source in observations.items():
            claim = {"value": str(source[field]), "normalized": normalized, **_source_descriptor(source, field)}
            if field == "fireRating":
                claim.update(fireStandard=source.get("fireStandard"), fireEvidence=source.get("fireEvidence"),
                             fireCite=source.get("fireCite"), fireCiteUrl=source.get("fireCiteUrl"))
            claims.append(claim)
        values = sorted(c["value"] for c in claims)
        sig = (field, tuple(values))
        # A fresh disagreement cannot inherit an old resolution for the same values.
        if sig in conflicts and _resolved(conflicts[sig]):
            del conflicts[sig]
        conflicts.setdefault(sig, {
            "field": field, "values": values, "claims": claims, "severity": "needs_review",
            "note": f"同 SKU 跨源物理参数冲突（{field}：{' / '.join(values)}），请对照原件页码人工核定",
        })
        prov[field] = {"state": "pending", "basis": "跨源多值冲突待人工核对"}

    result = list(conflicts.values())
    _lock_conflicts(merged, result)
    return result


def merge_sources_and_pdf_evidence(items: list[dict[str, Any]], merged: dict[str, Any]) -> None:
    """Accumulate all unique source records and verified PDF citations across merged cards."""
    merged_sources: list[dict[str, Any]] = []
    seen_src: set[tuple] = set()
    # Deterministic order: PDF sources first, then verified web, then CSV/team
    def src_sort(c: dict[str, Any]) -> tuple:
        return (1 if c.get("pdfEvidence") else 0, 1 if c.get("brochureUrl") else 0, str(c.get("id") or ""))

    for card in sorted(items, key=src_sort, reverse=True):
        if card.get("brochureUrl") and not merged.get("brochureUrl"):
            merged["brochureUrl"] = card["brochureUrl"]
            merged["brochureTitle"] = card.get("brochureTitle") or merged.get("brochureTitle")
        if card.get("sourceUrl") and not merged.get("sourceUrl"):
            merged["sourceUrl"] = card["sourceUrl"]
        for s in card.get("sources") or []:
            if not isinstance(s, dict):
                continue
            key = (str(s.get("url") or ""), str(s.get("title") or ""), str(s.get("kind") or ""))
            if key not in seen_src:
                seen_src.add(key)
                merged_sources.append(deepcopy(s))

    if merged_sources:
        merged["sources"] = merged_sources

    # Merge PDF evidence & verified fieldCitations so CSV/web updates NEVER wipe PDF page citations
    pdf_cards = [c for c in items if isinstance(c.get("pdfEvidence"), dict)]
    if pdf_cards:
        pdf_cards.sort(key=lambda c: (len((c["pdfEvidence"].get("fieldCitations") or {})), str(c.get("id") or "")))
        base_ev = deepcopy(pdf_cards[-1]["pdfEvidence"])
        combined_cites = {key: _copy_pdf_citation(pdf_cards[-1], cite)
                          for key, cite in (base_ev.get("fieldCitations") or {}).items()}
        for c in pdf_cards:
            for fk, cite in (c["pdfEvidence"].get("fieldCitations") or {}).items():
                if fk not in combined_cites or (isinstance(cite, dict) and cite.get("verified") is True):
                    combined_cites[fk] = _copy_pdf_citation(c, cite)
        base_ev["fieldCitations"] = combined_cites
        merged["pdfEvidence"] = base_ev
        if not merged.get("brochureTitle"):
            for c in pdf_cards:
                if c.get("brochureTitle"):
                    merged["brochureTitle"] = c["brochureTitle"]
                    break


def canonicalize_card_groups(
    cards: list[dict[str, Any]], *, resolve_missing_dimensions: bool = True,
) -> list[tuple[str, dict[str, Any], list[dict[str, Any]]]]:
    """Group cards canonically and produce (canonical_key, merged_spec_base, raw_group_items)."""
    out: list[tuple[str, dict[str, Any], list[dict[str, Any]]]] = []
    for ckey, group_items in _group_cards_canonically(cards, resolve_missing_dimensions=resolve_missing_dimensions):
        if len(group_items) == 1:
            single = deepcopy(group_items[0])
            single["canonicalKey"] = ckey
            _lock_conflicts(single, single.get("evidenceConflicts") or [])
            out.append((ckey, single, group_items))
            continue
        merged = _pick_canonical_base(group_items)
        merge_sources_and_pdf_evidence(group_items, merged)
        conflicts = arbitrate_physical_specs(group_items, merged)
        if conflicts:
            merged["evidenceConflicts"] = conflicts
        merged["canonicalKey"] = ckey
        merged["mergedSourceIds"] = sorted({str(c.get("id") or "") for c in group_items if c.get("id")})
        out.append((ckey, merged, group_items))
    return out
