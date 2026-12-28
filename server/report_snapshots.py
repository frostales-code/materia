"""Append-only client reports. Only creation reads live study, catalog and ledger data."""
import csv
import hashlib
import io
import json
import re
from copy import deepcopy
from decimal import Decimal, ROUND_HALF_UP
from threading import RLock
from typing import Literal
from uuid import uuid4

from fastapi import HTTPException, Response
from pydantic import Field, StrictBool, StrictStr

from . import poc_canvas, poc_spatial, price_ledger
from .db import Conflict, now
from .engine import _quote_checks, fmt, money
from .ingestion import csv_cell
from .poc_materials import _budget_anchor_card, _quote_dates, _select_active_quote
from .workbench import Input

_LOCK = RLock()
_ID = re.compile(r"rpt-[0-9]{8}-[0-9a-f]{16}")
SUMMARY = ("reportId", "createdAt", "studyRevision", "title", "zoneName", "surface", "regionKey",
           "regionLabel", "regionFactor", "costLens", "anchorFillEnabled", "candidateCount")


class Freeze(Input):
    expected_revision: int = Field(ge=1, strict=True)
    canvas: StrictBool = False
    zone_id: StrictStr
    surface: Literal["floor", "wall", "ceiling"]
    candidate_ids: list[StrictStr] = Field(max_length=4)
    region_key: StrictStr
    cost_lens: Literal["material_only", "installed_ref"]
    anchor_fill_enabled: StrictBool
    include_private_links: StrictBool = False
    include_internal_review: StrictBool = False
    report_mode: Literal["comparison", "single_spec"] = "comparison"
    title: StrictStr | None = Field(default=None, max_length=160)


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def difference(value, baseline):
    if value is None or baseline is None:
        return None
    return fmt(money(Decimal(value) - Decimal(baseline)))


def sources(card):
    result = []
    category = card.get("referenceKind") == "category_reference"
    pdf = card.get("pdfEvidence") or {}
    origin = card.get("brochureUrl") or card.get("sourceUrl") or ""
    archive = origin.split("#")[0] if origin.startswith("/api/") else None

    def add(level, label, url=None, page=None, snippet=None):
        item = dict(level=level, label=label, url=url, page=page, snippet=snippet)
        if item not in result:
            result.append(item)

    if pdf and archive:
        for label, cite in [("本地样册原件", pdf), *(pdf.get("fieldCitations") or {}).items()]:
            if not isinstance(cite, dict):
                continue
            page = cite.get("page")
            cite_doc_id = cite.get("docId")
            cite_title = cite.get("brochureTitle")
            if cite_doc_id and pdf.get("docId") and cite_doc_id != pdf.get("docId"):
                cite_archive = re.sub(
                    r"(/(?:team-pdf|team/docs)/)[^/.#]+",
                    lambda m: m.group(1) + str(cite_doc_id),
                    archive,
                )
                cite_label = f"{label} · {cite_title}" if cite_title else label
                add("private_archive", cite_label, f"{cite_archive}#page={page}" if page else cite_archive, page, cite.get("snippet"))
            else:
                add("private_archive", label, f"{archive}#page={page}" if page else archive, page, cite.get("snippet"))
    if pdf.get("reviewStatus") in {"needs_review", "render_crop_suggested", "scanned_review"}:
        add("internal_review_only", "样册识别字段待复核")
    verified = {s.get("url") for s in card.get("sources", []) if s.get("verified") or s.get("sha256")}
    official = card.get("sourceKind") in {"official_catalog", "pdf_knowledge", "open_epd", "web_manufacturer"}
    entries = [*card.get("sources", []),
               {"title": "材料来源", "url": card.get("sourceUrl")},
               {"title": "产品手册", "url": card.get("brochureUrl")},
               {"title": "价格依据", "url": card["priceAnchor"].get("sourceUrl")},
               {"title": "报价来源", "url": card.get("priceSourceUrl")},
               {"title": "防火检测依据", "url": card.get("fireCiteUrl")},
               {"title": "防滑检测依据", "url": card.get("slipCiteUrl")}]
    entries.extend({"title": q.get("sourceLabel") or "报价出处", "url": q.get("sourceUrl")}
                   for q in card.get("priceQuotes") or [])
    entries.extend({"title": "bSDD · " + field, "url": link} for field, link in (card.get("bsddUris") or {}).items())
    if category:
        entries.extend((card.get("categoryReference") or {}).get("sources") or [])
    for s in entries:
        link = s.get("url")
        if not link:
            if s in card.get("sources", []):
                add("internal_review_only", s.get("title") or "来源待核")
            continue
        if link.startswith("/api/"):
            if link.split("#")[0] != archive or not pdf:
                add("private_archive", s.get("title") or "工作区档案", link)
        elif link.startswith(("https://", "http://")):
            public = not category and (official or link in verified or (
                link == card["priceAnchor"].get("sourceUrl") and card["priceAnchor"]["anchorTier"] == "gov_info"))
            add("public_cited" if public else "internal_review_only", s.get("title") or "材料来源", link)
    if category:
        add("internal_review_only", card.get("referenceBasis") or "同类参考，型号待核")
    for gap in card.get("matchGaps") or []:
        add("internal_review_only", gap if isinstance(gap, str) else canonical(gap))
    if not result:
        add("internal_review_only", "工作区材料记录 · 出处待核")
    return result


def prepare(data, store, workspace, region, lens, fill):
    """Copy rules before calibration. The catalog may be a shared cached object."""
    inputs = deepcopy(data["spatial_inputs"])
    study = data["study"]
    board = study["source"]
    materials = {m["id"]: m for m in board["materials"]}
    quotes = {q["material_id"]: q for q in board["quotes"]}
    selected = {**study.get("pool_floor_selections", {}), **study.get("selections", {})}
    cards = {}
    rules = [("floor", key, rule) for key, rule in inputs["floorRules"].items()]
    for surface in ("wall", "ceiling"):
        rules.extend((surface, rule["id"], rule) for rule in inputs["catalog"][surface])
    for surface, key, rule in rules:
        snap = study.get("catalog_snapshots", {}).get(key, {})
        selection = selected.get(key, {})
        material = selection.get("material") or snap.get("material") or materials.get(key, {})
        quote = selection.get("quote") if selection else snap.get("engineQuote") or quotes.get(key)
        pooled = study.get("pool_materials", {}).get(key, {})
        pack_key = "pack" if surface == "floor" else "packSizeM2"
        card = {**material, **rule, "id": key, "domain": surface, "sku": material.get("sku") or rule.get("code"),
                "packSizeM2": rule.get(pack_key), "sourceKind": "official_catalog" if snap else "study_frozen",
                "sources": snap.get("sources") or material.get("source_refs", []), **deepcopy(pooled)}
        if snap:
            card["configuration"] = snap["configuration"]
            card["appearance"] = snap["appearance"]
        issues, warnings = _quote_checks(board, quote, material) if quote and material else ([], [])
        raw_quote = _select_active_quote(card, board["as_of"])
        if raw_quote and _quote_dates(card, raw_quote, board["as_of"])[0] > board["as_of"]:
            issues.append("报价日期晚于估算截点")
        bundled = (quote or {}).get("scope") == "installed" or (raw_quote or {}).get("scope") == "installed"
        if bundled and study["changes"]["spatial_config"]["labor"]["enabled"]:
            issues.append("含安装报价无法与全屋单列人工拆分")
        if issues:
            rule["unitPrice"] = None
        eligible = rule["unitPrice"] is not None
        card["quoteEligibility"] = dict(eligible=eligible, issues=issues or ([] if eligible else ["缺少有效报价"]),
                                        warnings=warnings, incompleteBoundary=bool(rule.get("incompleteBoundary")),
                                        quote=quote, priceUnit=rule.get("priceUnit", "m2"))
        card["listedUnitPrice"] = card.get("unitPrice") if pooled else (quote or {}).get("unit_price", card.get("unitPrice"))
        card["unitPrice"] = rule["unitPrice"]
        card.setdefault("matchGaps", [])
        card.setdefault("pdfEvidence", None)
        as_of = board["as_of"]
        anchor_card = _budget_anchor_card(card, as_of)
        anchor = price_ledger.resolve_price_anchor(anchor_card, db_path=store.path, workspace=workspace, as_of=as_of)
        card["priceAnchor"] = anchor
        card["evidence"] = sources(card)
        cards[surface, key] = card
        if not fill:
            continue
        if not eligible and not rule.get("incompleteBoundary"):
            factor = Decimal(str(region["factor"]))
            amount = Decimal(str(anchor["anchorM2"])) * (factor if anchor["scalableByRegion"] else 1)
            if lens == "installed_ref" and anchor["scope"] != "installed":
                amount += Decimal(str(anchor["installAddonM2"])) * factor
            # Keep strict 4-tier semantics intact (range_only / unpriced NEVER get unitPrice or amount);
            # attach optional anchor ballpark strictly as a separate non-authoritative scenarioAnchor.
            if anchor["scope"] != "installed" or lens == "installed_ref":
                rule["scenarioAnchor"] = {
                    "unitPrice": fmt(amount.quantize(Decimal(".1"), rounding=ROUND_HALF_UP)),
                    "priceUnit": "m2",
                    "basisLabel": anchor["basisLabel"],
                    "source": "锚点预估 · " + anchor["basisLabel"],
                }
        if (rule.get(pack_key) is None and not rule.get("panelsPerPack") and not rule.get("coverage")
                and rule.get("priceUnit") != "pack"):
            rule.update({pack_key: None, "packUnit": "m²(净量)"})
    return inputs, cards


def _norm_dec(v):
    if v is None or v == "":
        return None
    try:
        return str(Decimal(str(v)).normalize())
    except Exception:
        return str(v)


def _norm_spec(v):
    if v is None:
        return None
    s = str(v).strip()
    return s or None


def _norm_tiers(tiers):
    if not tiers:
        return []
    out = []
    for t in tiers:
        if not isinstance(t, dict):
            continue
        mq = _norm_dec(t.get("min_quantity"))
        up = _norm_dec(t.get("unit_price"))
        if mq is not None and up is not None:
            out.append({"min_quantity": mq, "unit_price": up})
    out.sort(key=lambda item: Decimal(item["min_quantity"]))
    return out


def _material_dep_fingerprint(surf: str, mid: str, data: dict, study: dict) -> dict:
    """Build a canonical pricing & spec dependency fingerprint from live unanchored study state."""
    live_inputs = data.get("spatial_inputs") or {}
    floor_rules = live_inputs.get("floorRules") or {}
    spatial_cat = live_inputs.get("catalog") or {}
    pool_mats = study.get("pool_materials") or {}
    pooled = pool_mats.get(mid) or {}

    if surf == "floor":
        rule = floor_rules.get(mid) or {}
        sel = (study.get("selections") or study.get("pool_floor_selections") or {}).get(mid) or {}
        sel_mat = sel.get("material") or {}
        src_mat = next((m for m in (study.get("source") or {}).get("materials", []) if m.get("id") == mid), {})
        if mid in pool_mats:
            live_spec = pool_mats[mid].get("spec")
        elif sel_mat:
            live_spec = sel_mat.get("spec")
        else:
            live_spec = src_mat.get("spec")
        live_pack = rule["pack"] if rule.get("pack") is not None else pooled.get("packSizeM2")
        live_price = rule["unitPrice"] if rule.get("unitPrice") is not None else None
        return {
            "spec": _norm_spec(live_spec),
            "packSizeM2": _norm_dec(live_pack),
            "unitPrice": _norm_dec(live_price),
            "priceUnit": rule.get("priceUnit") or "m2",
            "priceTier": rule.get("priceTier"),
            "moq": _norm_dec(rule.get("moq") or "0") or "0",
            "tiers": _norm_tiers(rule.get("tiers")),
            "rangeLow": _norm_dec(rule.get("rangeLow")),
            "rangeHigh": _norm_dec(rule.get("rangeHigh")),
            "quoteId": rule.get("quoteId"),
        }

    spec_row = next((r for r in spatial_cat.get(surf, []) if r.get("id") == mid), {})
    live_spec = pool_mats[mid].get("spec") if mid in pool_mats else spec_row.get("spec")
    return {
        "spec": _norm_spec(live_spec),
        "packSizeM2": _norm_dec(spec_row.get("packSizeM2")),
        "unitPrice": _norm_dec(spec_row.get("unitPrice")),
        "priceUnit": spec_row.get("priceUnit") or "m2",
        "priceTier": spec_row.get("priceTier"),
        "moq": _norm_dec(spec_row.get("moq") or "0") or "0",
        "tiers": _norm_tiers(spec_row.get("tiers")),
        "rangeLow": _norm_dec(spec_row.get("rangeLow")),
        "rangeHigh": _norm_dec(spec_row.get("rangeHigh")),
        "quoteId": spec_row.get("quoteId"),
    }


def freeze(store, workspace, data, req):
    study = data["study"]
    zones = data["replacement"]["board"]["zones"]
    names = {z["id"]: z["name"] for z in zones}
    zone = next((z for z in zones if z["id"] == req.zone_id), None)
    region = next((r for r in price_ledger.load_calibration()["regions"] if r["id"] == req.region_key), None)
    if not zone or not region:
        raise HTTPException(422, "分区或地区校准项不存在。")
    zid, surface = req.zone_id, req.surface
    changes = deepcopy(study["changes"])
    for z in zones:
        changes["measurements"][z["id"]]["quantity"] = z["quantity"]
    cfg = changes["spatial_config"]
    lens = "material_only" if cfg["labor"]["enabled"] else req.cost_lens
    inputs, cards = prepare(data, store, workspace, region, lens, req.anchor_fill_enabled)
    current = changes["assignments"][zid]
    if surface != "floor":
        setting = cfg[surface + "s"].get(zid, {})
        current = setting.get("materialId") if setting.get("enabled") else None
        if current == "wall-none":
            current = None
    extra_ids = [i for i in req.candidate_ids if i != current]
    ids = ([current] if current else []) + extra_ids
    if req.report_mode == "single_spec":
        if req.candidate_ids or not current or (surface, current) not in cards or current == "wall-none":
            raise HTTPException(422, "单材规格汇报须基于当前部位在用材料，且不得混入候选列表。")
    elif (len(set(req.candidate_ids)) != len(req.candidate_ids) or not ids
            or len(extra_ids) < 1 or len(extra_ids) > 3
            or any((surface, i) not in cards or i == "wall-none" for i in ids)):
        raise HTTPException(422, "请选择当前部位已保存的材料，并至少指定 1 款、最多 3 款不同对比候选。")
    base = poc_spatial.calculate(changes, zones, inputs)

    def shared(estimate, rule_id):
        return {other for row in estimate["rows"] if row["surface"] == surface and row["layer"] == "material"
                and row["id"] == rule_id and zid in row["zoneIds"] for other in row["zoneIds"] if other != zid}

    def rule_id(key):
        return inputs["floorRules"][key]["id"] if surface == "floor" else key

    before_rooms = shared(base, rule_id(current)) if current else set()
    entries = []
    base_zone = None
    for key in ids:
        contender = deepcopy(changes)
        if surface == "floor":
            contender["assignments"][zid] = key
        else:
            setting = contender["spatial_config"][surface + "s"].setdefault(
                zid, deepcopy(inputs["catalog"]["defaults"][surface]))
            setting.update(enabled=True, materialId=key)
            if surface == "ceiling":
                modules = cards[surface, key]["moduleSizes"]
                if setting["moduleSize"] not in modules:
                    setting["moduleSize"] = modules[0]
        local = poc_spatial.calculate(contender, [zone], inputs)
        whole = base if key == current else poc_spatial.calculate(contender, zones, inputs)
        rows = [r for r in local["rows"] if r["surface"] == surface and r["layer"] == "material"]
        selected_row = next((r for r in rows if r["id"] == rule_id(key)), {})
        amount = local["surfaces"][surface]["total"]
        if key == current:
            base_zone = amount
        purchase = {k: selected_row.get(k) for k in ("netQuantity", "requiredQuantity", "purchaseQuantity",
                                                     "packCount", "packSize", "packUnit", "unitPrice", "priceUnit",
                                                     "priceTier", "status", "rangeAmountLow", "rangeAmountHigh",
                                                     "scenarioEstimate")}
        purchase.update(amount=amount, deltaVsCurrent=difference(amount, base_zone), rows=rows,
                        includesAnchor=any(bool(r.get("scenarioEstimate")) or r["packUnit"] == "m²(净量)" for r in rows),
                        missingReasons=[r["status"] for r in rows if r["status"] != "complete"])
        outcome = dict(total=whole["total"], knownSubtotal=whole["knownSubtotal"], missingCount=whole["incompleteCount"],
                       deltaVsCurrent=difference(whole["total"], base["total"]))
        after_rooms = shared(whole, rule_id(key))
        rooms = sorted(before_rooms | after_rooms)
        gap = difference(outcome["deltaVsCurrent"], purchase["deltaVsCurrent"])
        note = ""
        if rooms:
            def pooling(room_ids):
                return "与" + "、".join(names[r] for r in sorted(room_ids)) + "共用同款拼箱凑整"
            if key == current:
                note = "当前" + pooling(before_rooms)
            else:
                note = "；".join(part for part in [
                    "换材前" + pooling(before_rooms) if before_rooms else "",
                    "换材后" + pooling(after_rooms) if after_rooms else "换材后分开采购",
                ] if part)
            if key != current and gap is not None:
                note += f"，全屋实际增减比本区差额{'多' if Decimal(gap) >= 0 else '少'} ¥{abs(Decimal(gap))}"
            elif gap is None:
                note += "，差额待核"
        entries.append(dict(card=cards[surface, key], id=key, isCurrent=key == current,
                            zonePurchase=purchase, projectOutcome=outcome,
                            sharedSkuRooms=[dict(id=r, name=names[r]) for r in rooms], sharedSkuNote=note))
    at = now()
    # Snapshot ALL materials participating in the whole-project calculation (all zones' floor/splice/wall/ceiling + compared candidates).
    dep_pairs: set[tuple[str, str]] = {(surface, entry["id"]) for entry in entries}
    for assigned_mid in (changes.get("assignments") or {}).values():
        if assigned_mid:
            dep_pairs.add(("floor", str(assigned_mid)))
    for sp in (cfg.get("splices") or {}).values():
        if isinstance(sp, dict) and sp.get("enabled") and sp.get("secondaryMaterialId"):
            dep_pairs.add(("floor", str(sp["secondaryMaterialId"])))
    for w_cfg in (cfg.get("walls") or {}).values():
        if isinstance(w_cfg, dict) and w_cfg.get("enabled") and w_cfg.get("materialId") and w_cfg["materialId"] != "wall-none":
            dep_pairs.add(("wall", str(w_cfg["materialId"])))
    for c_cfg in (cfg.get("ceilings") or {}).values():
        if isinstance(c_cfg, dict) and c_cfg.get("enabled") and c_cfg.get("materialId"):
            dep_pairs.add(("ceiling", str(c_cfg["materialId"])))
    dep_materials = {
        f"{s}:{m}": _material_dep_fingerprint(s, m, data, study)
        for s, m in sorted(dep_pairs)
    }
    dependency_snapshot = {
        "studyRevision": study["revision"],
        "zoneId": zid,
        "surface": surface,
        "measurements": {z["id"]: str(z["quantity"]) if z["quantity"] is not None else None for z in zones},
        "floorAssignments": {k: str(v) for k, v in sorted(changes["assignments"].items())},
        "wallSelections": {k: v.get("materialId") for k, v in sorted(cfg["walls"].items()) if v.get("enabled")},
        "ceilingSelections": {k: v.get("materialId") for k, v in sorted(cfg["ceilings"].items()) if v.get("enabled")},
        "materials": dep_materials,
    }
    report = dict(reportId="rpt-" + at[:10].replace("-", "") + "-" + uuid4().hex[:16], createdAt=at,
                  studyId=study["id"], studyName=study["name"], studyRevision=study["revision"], workspace=workspace,
                  reportMode=req.report_mode,
                  canvasMode=req.canvas, zoneId=zid, zoneName=names[zid], surface=surface, asOf=study["source"]["as_of"],
                  regionKey=region["id"], regionLabel=region["label"], regionFactor=region["factor"], costLens=lens,
                  anchorFillEnabled=req.anchor_fill_enabled, laborConfig=cfg["labor"], title=req.title or study["name"],
                  includePrivateLinks=req.include_private_links, includeInternalReview=req.include_internal_review,
                  candidateCount=len(entries), candidates=entries, dependencySnapshot=dependency_snapshot)
    report["contentSha256"] = hashlib.sha256(canonical(report).encode()).hexdigest()
    return report


def evaluate_freshness(report, study, current_data=None):
    """Deterministically evaluate whether a frozen report is still FRESH or STALE_FROZEN after live edits."""
    reasons: list[str] = []
    details: list[dict] = []
    frozen_rev = report.get("studyRevision")
    current_rev = study.get("revision")
    dep = report.get("dependencySnapshot") or {}

    if current_data is not None and dep:
        live_zones = current_data["replacement"]["board"]["zones"]
        live_changes = study["changes"]
        live_cfg = live_changes.get("spatial_config") or {}
        live_measures = {z["id"]: str(z["quantity"]) if z["quantity"] is not None else None for z in live_zones}
        frozen_measures = dep.get("measurements") or {}
        for zid in sorted(set(frozen_measures) | set(live_measures)):
            if frozen_measures.get(zid) != live_measures.get(zid):
                if "ZONE_MEASUREMENT_CHANGED" not in reasons:
                    reasons.append("ZONE_MEASUREMENT_CHANGED")
                details.append({"code": "ZONE_MEASUREMENT_CHANGED", "zoneId": zid,
                                "before": frozen_measures.get(zid), "after": live_measures.get(zid)})

        live_floor = {k: str(v) for k, v in sorted((live_changes.get("assignments") or {}).items())}
        frozen_floor = dep.get("floorAssignments") or {}
        for zid in sorted(set(frozen_floor) | set(live_floor)):
            if frozen_floor.get(zid) != live_floor.get(zid):
                if "MATERIAL_ASSIGNMENT_CHANGED" not in reasons:
                    reasons.append("MATERIAL_ASSIGNMENT_CHANGED")
                details.append({"code": "MATERIAL_ASSIGNMENT_CHANGED", "surface": "floor", "zoneId": zid,
                                "before": frozen_floor.get(zid), "after": live_floor.get(zid)})

        for surf_key, dep_key in (("walls", "wallSelections"), ("ceilings", "ceilingSelections")):
            live_sel = {k: v.get("materialId") for k, v in sorted((live_cfg.get(surf_key) or {}).items()) if v.get("enabled")}
            frozen_sel = dep.get(dep_key) or {}
            for zid in sorted(set(frozen_sel) | set(live_sel)):
                if frozen_sel.get(zid) != live_sel.get(zid):
                    if "MATERIAL_ASSIGNMENT_CHANGED" not in reasons:
                        reasons.append("MATERIAL_ASSIGNMENT_CHANGED")
                    details.append({"code": "MATERIAL_ASSIGNMENT_CHANGED", "surface": surf_key[:-1], "zoneId": zid,
                                    "before": frozen_sel.get(zid), "after": live_sel.get(zid)})

        for mat_key, frozen_meta in (dep.get("materials") or {}).items():
            surf, mid = mat_key.split(":", 1)
            live_meta = _material_dep_fingerprint(surf, mid, current_data, study)
            diffs = {}
            dec_fields = ("packSizeM2", "unitPrice", "moq", "rangeLow", "rangeHigh")
            for fkey in dec_fields:
                if fkey in frozen_meta and _norm_dec(frozen_meta.get(fkey)) != _norm_dec(live_meta.get(fkey)):
                    diffs[fkey] = {"before": frozen_meta.get(fkey), "after": live_meta.get(fkey)}
            if "spec" in frozen_meta and _norm_spec(frozen_meta.get("spec")) != _norm_spec(live_meta.get("spec")):
                diffs["spec"] = {"before": frozen_meta.get("spec"), "after": live_meta.get("spec")}
            for sfield in ("priceTier", "priceUnit", "quoteId"):
                if sfield in frozen_meta and frozen_meta.get(sfield) != live_meta.get(sfield):
                    diffs[sfield] = {"before": frozen_meta.get(sfield), "after": live_meta.get(sfield)}
            if "tiers" in frozen_meta and _norm_tiers(frozen_meta.get("tiers")) != _norm_tiers(live_meta.get("tiers")):
                diffs["tiers"] = {"before": frozen_meta.get("tiers"), "after": live_meta.get("tiers")}
            if diffs:
                if "MATERIAL_SPEC_OR_PRICE_CHANGED" not in reasons:
                    reasons.append("MATERIAL_SPEC_OR_PRICE_CHANGED")
                details.append({"code": "MATERIAL_SPEC_OR_PRICE_CHANGED", "materialKey": mat_key, "diffs": diffs})

    if current_rev != frozen_rev:
        reasons.append("STUDY_REVISION_DRIFT")
        details.append({"code": "STUDY_REVISION_DRIFT", "before": frozen_rev, "after": current_rev})

    is_stale = bool(reasons)
    return {
        "reportId": report["reportId"],
        "freshnessStatus": "STALE_FROZEN" if is_stale else "FRESH",
        "isStale": is_stale,
        "frozenStudyRevision": frozen_rev,
        "currentStudyRevision": current_rev,
        "staleReasons": reasons,
        "staleDetails": details,
    }


def export_csv(report):
    output = io.StringIO(newline="")
    writer = csv.writer(output)
    fields = ["reportId", "studyRevision", "createdAt", "contentSha256", "zoneName", "surface", "regionKey",
              "regionLabel", "regionFactor", "costLens", "anchorFillEnabled"]
    writer.writerow(fields + ["材料", "单价", "本区采购量", "包装单位", "本区箱数", "本区金额", "本区差额", "本区采购明细",
                              "全屋总计", "已知小计", "缺项数", "全屋实际增减", "跨区拼箱说明", "证据分级与出处"])
    for entry in report["candidates"]:
        card, zone, project = (entry[k] for k in ("card", "zonePurchase", "projectOutcome"))
        evidence = [{**e, "url": None if e["level"] == "private_archive" and not report["includePrivateLinks"] else e["url"]}
                    for e in card["evidence"] if e["level"] != "internal_review_only" or report["includeInternalReview"]]
        values = [report[f] for f in fields] + [card["name"], card["unitPrice"], zone["purchaseQuantity"],
                  zone["packUnit"], zone["packCount"], zone["amount"], zone["deltaVsCurrent"],
                  canonical([{k: r[k] for k in ("name", "packCount", "purchaseQuantity", "amount", "packUnit")} for r in zone["rows"]]),
                  project["total"], project["knownSubtotal"], project["missingCount"], project["deltaVsCurrent"],
                  entry["sharedSkuNote"], canonical(evidence)]
        writer.writerow([v if re.fullmatch(r"-?[0-9]+(?:\.[0-9]+)?", str(v)) else csv_cell(v) for v in values])
    return "\ufeff" + output.getvalue()


def add_routes(router, prefix, store, get, result, workspace_type, default_workspace):
    path = prefix + "/reports"
    with store.connect() as conn:
        conn.execute("""CREATE TABLE IF NOT EXISTS frozen_reports (
            id TEXT PRIMARY KEY, workspace TEXT NOT NULL, study TEXT NOT NULL, created TEXT NOT NULL,
            summary TEXT NOT NULL, payload TEXT NOT NULL)""")
        conn.execute("CREATE INDEX IF NOT EXISTS report_history ON frozen_reports(workspace,study,created DESC)")

    @router.post(path)
    def create(req: Freeze, workspace: workspace_type = default_workspace, study_id: str = ""):
        with _LOCK, store.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            study = get(workspace, study_id)
            if study["revision"] != req.expected_revision:
                raise Conflict("研究版本已变化，请刷新后冻结。")
            data = result(store, poc_canvas.active(study) if req.canvas else study)
            report = freeze(store, workspace, data, req)
            summary = {k: report[k] for k in SUMMARY}
            conn.execute("INSERT INTO frozen_reports VALUES(?,?,?,?,?,?)", (report["reportId"], workspace,
                         study["id"], report["createdAt"], canonical(summary), canonical(report)))
        return report

    def _active_context(study_doc: dict, canvas_mode: bool):
        active_doc = poc_canvas.active(study_doc) if canvas_mode else study_doc
        return active_doc, result(store, active_doc)

    @router.get(path)
    def history(workspace: workspace_type = default_workspace, study_id: str = ""):
        study = get(workspace, study_id)
        ctx_cache: dict[bool, tuple[dict, dict]] = {}
        with store.connect() as conn:
            rows = conn.execute("SELECT summary, payload FROM frozen_reports WHERE workspace=? AND study=? ORDER BY created DESC,id DESC",
                                (workspace, study["id"])).fetchall()
        enriched = []
        for summary_raw, payload_raw in rows:
            item = json.loads(summary_raw)
            payload = json.loads(payload_raw)
            is_canvas = bool(payload.get("canvasMode"))
            if is_canvas not in ctx_cache:
                ctx_cache[is_canvas] = _active_context(study, is_canvas)
            active_study, active_data = ctx_cache[is_canvas]
            freshness = evaluate_freshness(payload, active_study, active_data)
            item.update(
                freshnessStatus=freshness["freshnessStatus"],
                isStale=freshness["isStale"],
                staleReasons=freshness["staleReasons"],
                staleDetails=freshness["staleDetails"],
                currentStudyRevision=freshness["currentStudyRevision"],
            )
            enriched.append(item)
        return {"reports": enriched}

    def read(workspace, study_id, report_id):
        if not _ID.fullmatch(report_id):
            raise HTTPException(404, "无效汇报编号。")
        study = get(workspace, study_id)
        with store.connect() as conn:
            row = conn.execute("SELECT payload FROM frozen_reports WHERE id=? AND study=? AND workspace=?",
                               (report_id, study["id"], workspace)).fetchone()
        if not row:
            raise HTTPException(404, "当前研究中找不到此汇报。")
        return json.loads(row[0])

    @router.get(path + "/{report_id}/freshness")
    def freshness(report_id: str, workspace: workspace_type = default_workspace, study_id: str = ""):
        report = read(workspace, study_id, report_id)
        study = get(workspace, study_id)
        active_study, active_data = _active_context(study, bool(report.get("canvasMode")))
        return evaluate_freshness(report, active_study, active_data)

    @router.get(path + "/{report_id}")
    def replay(report_id: str, include_freshness: bool = False, workspace: workspace_type = default_workspace, study_id: str = ""):
        report = read(workspace, study_id, report_id)
        if include_freshness:
            study = get(workspace, study_id)
            active_study, active_data = _active_context(study, bool(report.get("canvasMode")))
            return {"report": report, "freshness": evaluate_freshness(report, active_study, active_data)}
        return report

    @router.get(path + "/{report_id}/export.csv")
    def download(report_id: str, workspace: workspace_type = default_workspace, study_id: str = ""):
        return Response(export_csv(read(workspace, study_id, report_id)), media_type="text/csv; charset=utf-8",
                        headers={"Content-Disposition": f'attachment; filename="{report_id}.csv"'})
