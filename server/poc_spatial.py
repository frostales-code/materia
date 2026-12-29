"""Versioned interior configurations and the three-layer study estimate."""
import csv
import io
import json
import math
from collections import defaultdict
from copy import deepcopy
from decimal import Decimal, ROUND_DOWN, localcontext
from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic import Field, StrictBool, StrictFloat, StrictStr

from . import spatial_3d
from .engine import _quote_checks, ceil, fmt, money
from .ingestion import csv_cell
from .workbench import Input, decimal

SURFACES = ("floor", "wall", "ceiling", "detail")
LABELS = {"floor": "地面", "wall": "墙面", "ceiling": "吊顶", "detail": "节点"}
LAYERS = ("material", "linear", "labor")
PRICE_LABELS = {"formal": "已核验报价", "public": "公开参考", "range": "仅参考区间", "trial": "手动录入价"}
Numeric = StrictStr | StrictFloat


class Wall(Input):
    enabled: StrictBool
    materialId: StrictStr
    heightM: Numeric
    openingDeductionM2: Numeric
    detailId: StrictStr | None


class Splice(Input):
    enabled: StrictBool
    axis: Literal["x", "y"]
    ratio: Numeric
    secondaryMaterialId: StrictStr
    detailId: StrictStr | None


class Ceiling(Input):
    enabled: StrictBool
    materialId: StrictStr
    moduleSize: StrictStr
    nrc: Numeric | None = None
    coveLengthM: Numeric | None = None
    coveDetailId: StrictStr | None = None


class Labor(Input):
    enabled: StrictBool
    rates: dict[Literal["floor", "wall", "ceiling", "detail"], Numeric]


class SpatialConfig(Input):
    walls: dict[StrictStr, Wall] = Field(default_factory=dict)
    splices: dict[StrictStr, Splice] = Field(default_factory=dict)
    ceilings: dict[StrictStr, Ceiling] = Field(default_factory=dict)
    labor: Labor = Field(default_factory=lambda: Labor(**catalog()["defaults"]["labor"]))


@lru_cache(maxsize=1)
def catalog():
    path = Path(__file__).resolve().parents[1] / "client/src/spatialCatalog.json"
    return json.loads(path.read_text(encoding="utf-8"))


def demo_config(zones):
    defaults = catalog()["defaults"]
    return {
        "walls": {z["id"]: {**defaults["wall"], "enabled": True} for z in zones},
        "splices": {},
        "ceilings": {z["id"]: {**defaults["ceiling"], "enabled": True,
                     "coveDetailId": defaults["ceiling"]["coveDetailId"] if i == len(zones) - 1 else None}
                     for i, z in enumerate(zones)},
        "labor": deepcopy(defaults["labor"]),
    }


def config_for(study):
    cfg = study["changes"].get("spatial_config")
    if cfg is not None:
        return cfg
    if study.get("catalog_version") and not study["changes"].get("canvas"):
        return demo_config(study["source"]["zones"])
    return {"walls": {}, "splices": {}, "ceilings": {},
            "labor": deepcopy(catalog()["defaults"]["labor"])}


def normalize_edit(study, changes, zones, floor_ids):
    library = study.get("spatial_catalog") or catalog()
    previous = config_for(study)
    cfg = deepcopy(changes.get("spatial_config", previous))
    zone_ids = {z["id"] for z in zones}
    walls, ceilings, details = ({r["id"]: r for r in library[k]} for k in ("wall", "ceiling", "details"))

    def check_detail(value, category):
        if value is not None and details.get(value, {}).get("category") != category:
            raise ValueError("节点类型与当前部位不匹配。")

    for key in ("walls", "splices", "ceilings"):
        if key not in cfg:
            cfg[key] = deepcopy(previous[key])
        if "spatial_config" not in changes:
            cfg[key] = {zid: value for zid, value in cfg[key].items() if zid in zone_ids}
        if set(cfg[key]) - zone_ids:
            raise ValueError("构造设置必须对应当前分区。")
        for z in zones:
            zid = z["id"]
            if z.get("locked") and cfg[key].get(zid) != previous[key].get(zid):
                raise ValueError("锁定区域不能修改构造设置。")

    for wall in cfg["walls"].values():
        if wall["materialId"] not in walls:
            raise ValueError("墙面材料不在冻结目录中。")
        if not decimal(wall["heightM"], "层高", maximum=Decimal("100")):
            raise ValueError("墙面高度必须大于 0。")
        decimal(wall["openingDeductionM2"], "门窗扣减", maximum=Decimal("1000000"))
        check_detail(wall["detailId"], "wall_floor")
    for splice in cfg["splices"].values():
        ratio = decimal(splice["ratio"], "双拼比例", maximum=Decimal(".88"))
        if ratio < Decimal(".12"):
            raise ValueError("双拼比例须在 12% 至 88% 之间。")
        if (splice["enabled"] or splice["secondaryMaterialId"]) and splice["secondaryMaterialId"] not in floor_ids:
            raise ValueError("双拼副材不在该试算冻结的地面材料中。")
        check_detail(splice["detailId"], "floor_splice")
    for ceiling in cfg["ceilings"].values():
        spec = ceilings.get(ceiling["materialId"])
        if not spec or ceiling["moduleSize"] not in spec["moduleSizes"]:
            raise ValueError("吊顶材料与模数不匹配。")
        for key, limit in (("nrc", "1"), ("coveLengthM", "1000000")):
            ceiling.setdefault(key, None)
            decimal(ceiling[key], key, nullable=True, maximum=Decimal(limit))
        ceiling.setdefault("coveDetailId", None)
        check_detail(ceiling["coveDetailId"], "ceiling_cove")
    labor = cfg.setdefault("labor", deepcopy(previous["labor"]))
    if set(labor["rates"]) != set(SURFACES):
        raise ValueError("人工辅料须提供地面、墙面、吊顶和节点四项参考费率。")
    for rate in labor["rates"].values():
        decimal(rate, "人工辅料参考费率", maximum=Decimal("1000000"))
    return {**changes, "spatial_config": cfg}


def price_tier(quote):
    if quote.get("synthetic"):
        return "trial"
    if quote.get("price_kind") == "project_quote":
        return "formal"
    if quote.get("price_kind") == "public_reference" or quote.get("source_kind") in {"public", "public_reference"}:
        return "public"
    return "trial"


def floor_rule(board, material, quote, source_url=None):
    mat_tiers = sorted(material.get("tiers") or [], key=lambda t: Decimal(str(t["min_quantity"])))
    rule = {"id": material["id"], "name": material["name"], "pack": material.get("pack_size"),
            "packUnit": material.get("pack_unit") or "箱", "unitPrice": None, "priceTier": None,
            "source": None, "sourceUrl": source_url, "quoteId": None, "priceUnit": "m2",
            "tiers": mat_tiers, "moq": str(material.get("moq") or "0"),
            "freight": None, "taxRate": None, "incompleteBoundary": False}
    if not quote or quote.get("unit_price") is None:
        if (
            material.get("price_tier") == "range"
            and material.get("price_range_low") is not None
            and material.get("price_range_high") is not None
        ):
            rule.update(
                priceTier="range",
                rangeLow=str(material["price_range_low"]),
                rangeHigh=str(material["price_range_high"]),
                source=material.get("price_range_source") or material.get("notes"),
            )
        return rule
    issues, _ = _quote_checks(board, quote, material)
    if issues:
        return rule
    q_tiers = sorted(quote.get("tiers") or [], key=lambda t: Decimal(str(t["min_quantity"])))
    rule.update(unitPrice=quote["unit_price"], priceTier=price_tier(quote), source=quote.get("locator"),
                quoteId=f'{quote["id"]}:{quote["revision"]}', priceUnit=quote["price_unit"],
                tiers=q_tiers, moq=str(quote.get("moq") or material.get("moq") or "0"))
    if board["cost_boundary"] != "material":
        rule["freight"] = quote.get("freight")
        rule["taxRate"] = "0" if quote.get("tax_mode") == "included" else (
            quote.get("tax_rate") if quote.get("tax_mode") == "excluded" else None)
        rule["incompleteBoundary"] = rule["freight"] is None or rule["taxRate"] is None or (
            board["cost_boundary"] == "installed" and quote.get("scope") != "installed")
    return rule


def study_inputs(store, study, board, workspace):
    if study.get("selections"):
        pairs = {k: (s["material"], s["quote"]) for k, s in study["selections"].items()}
    else:
        source = study["source"]
        quotes = {q["material_id"]: q for q in source["quotes"]}
        pairs = {m["id"]: (m, quotes.get(m["id"])) for m in source["materials"] if m["id"].startswith("poc-tile-")}
        pairs.update({k: (s["material"], s["quote"]) for k, s in study.get("pool_floor_selections", {}).items()})
        pairs.update({k: (s["material"], s["engineQuote"]) for k, s in study.get("catalog_snapshots", {}).items()})
    scales, drawings = {}, {}
    calibration = (study["changes"].get("canvas") or {}).get("calibration")
    for zone in board["zones"]:
        drawing_id = zone.get("drawing_id")
        key = drawing_id, zone.get("drawing_revision")
        if key not in drawings:
            drawings[key] = store.get(workspace, "drawings", *key) if drawing_id else None
        drawing = drawings[key]
        if calibration and (drawing_id, zone.get("page") or 1) == (calibration["drawing_id"], calibration["page"]):
            scales[zone["id"]] = study.get("scale_factor")
        else:
            scales[zone["id"]] = drawing.get("scale_factor") if drawing and drawing.get("scale_confirmed") else None
    provenance = study.get("provenance", {})
    frozen_sources = {(s["id"], s["revision"]): s.get("url") for s in provenance.get("sources", [])}
    refs_by_entity = defaultdict(list)
    for ref in provenance.get("selection_references", []):
        ref_source = ref["reference"]
        url = ref_source.get("url") or frozen_sources.get((ref_source.get("source_id"), ref.get("resolved_source_revision")))
        refs_by_entity[(ref["entity_kind"], ref["entity_id"], ref["entity_revision"])].append(url)

    def source_url(key, material, quote):
        pooled = study.get("pool_materials", {}).get(key, {})
        frozen = study.get("catalog_snapshots", {}).get(key, {})
        candidates = [pooled.get("sourceUrl"), material.get("source_url"), (quote or {}).get("url")]
        for ref in (*pooled.get("sources", []), *frozen.get("sources", []),
                    *material.get("source_refs", []), *(quote or {}).get("source_refs", [])):
            candidates.append(ref.get("url"))
        for kind, entity in (("quote", quote), ("material", material)):
            if entity:
                candidates.extend(refs_by_entity[(kind, entity["id"], entity["revision"])])
        return next((url for url in candidates if url and url.startswith(("https://", "http://"))), None)

    return {"catalog": study.get("spatial_catalog") or catalog(), "scales": scales,
            "floorRules": {key: floor_rule(board, *pair, source_url(key, *pair)) for key, pair in pairs.items()}}


def polygon_metrics(points, scale, splice):
    """Perimeter/seam in micrometres and cut area fraction to nine decimals."""
    if not points or len(points) < 3:
        return None, None, None
    vertices = points[:-1] if points[0] == points[-1] else points
    vertices = [(float(x), float(y)) for x, y in vertices]
    edges = list(zip(vertices, vertices[1:] + vertices[:1]))
    perimeter = 0.0
    for a, b in edges:
        dx, dy = b[0] - a[0], b[1] - a[1]
        perimeter += math.sqrt(dx * dx + dy * dy)

    def normalized(value, places):
        return Decimal(math.floor(value * 10**places + .5)).scaleb(-places)

    perimeter = normalized(perimeter * float(scale), 6) if scale else None
    if not splice:
        return perimeter, None, None
    ix = 0 if splice["axis"] == "x" else 1
    iy = 1 - ix
    coords = [p[ix] for p in vertices]
    cut = min(coords) + (max(coords) - min(coords)) * float(splice["ratio"])
    clipped, left, right = [], [], []
    for a, b in edges:
        if a[ix] <= cut:
            clipped.append(a)
        lower = (a[ix] < cut) != (b[ix] < cut)
        upper = (a[ix] > cut) != (b[ix] > cut)
        if not lower and not upper:
            continue
        t = (cut - a[ix]) / (b[ix] - a[ix])
        other = a[iy] if t == 0 else b[iy] if t == 1 else a[iy] + (b[iy] - a[iy]) * t
        if lower:
            left.append(other)
        if upper:
            right.append(other)
        if lower and upper:
            clipped.append((cut, other) if ix == 0 else (other, cut))

    def twice_area(poly):
        if len(poly) < 3:
            return 0
        x, y = poly[0]
        twice = 0.0
        for a, b in zip(poly[1:], poly[2:]):
            twice += (a[0] - x) * (b[1] - y) - (b[0] - x) * (a[1] - y)
        return abs(twice)

    total = twice_area(vertices)
    fraction = normalized(twice_area(clipped) / total, 9) if total else None
    # Match splitRoom: a seam requires flooring on both sides of the cut.
    left.sort()
    right.sort()
    i = j = 0
    seam = 0.0
    while i + 1 < len(left) and j + 1 < len(right):
        lo = max(left[i], right[j])
        hi = min(left[i + 1], right[j + 1])
        if hi > lo:
            seam += hi - lo
        if left[i + 1] < right[j + 1]:
            i += 2
        else:
            j += 2
    return perimeter, fraction, normalized(seam * float(scale), 6) if scale else None


def compact(value):
    if value is None:
        return None
    s = fmt(value)
    return s.rstrip("0").rstrip(".") if "." in s else s


def calculate(changes, zones, inputs):
    with localcontext(prec=240):
        return _calculate(changes, zones, inputs)


def _calculate(changes, zones, inputs):
    cfg = changes["spatial_config"]
    library = inputs["catalog"]
    wall_specs, ceiling_specs, details = ({r["id"]: r for r in library[k]} for k in ("wall", "ceiling", "details"))
    groups = {}
    orders = defaultdict(list)
    room = {}
    labor = cfg["labor"]
    zero = Decimal(0)

    def add(layer, surface, zone, rule, quantity, waste="0", variant=""):
        key = (layer, surface, rule["id"], rule.get("quoteId"), variant,
               zone.get("batch") or "" if surface == "floor" else "",
               zone.get("delivery_batch") or "" if surface == "floor" else "")
        if quantity == 0:
            return
        if key not in groups:
            groups[key] = {"layer": layer, "surface": surface, "rule": rule, "zoneNet": {}, "net": zero,
                           "required": zero, "unknownQuantity": False, "moduleSize": variant or None}
        g = groups[key]
        zid = zone["id"]
        previous = g["zoneNet"].get(zid, zero)
        g["zoneNet"][zid] = previous + quantity if previous is not None and quantity is not None else None
        if quantity is None:
            g["unknownQuantity"] = True
        else:
            g["net"] += quantity
            g["required"] += quantity * (1 + Decimal(waste))

    def add_labor(surface, zone, quantity):
        if labor["enabled"]:
            add("labor", surface, zone, {"id": "labor-" + surface, "name": LABELS[surface] + "人工辅料",
                "unitPrice": labor["rates"][surface], "priceTier": "trial"}, quantity)

    def add_detail(detail_id, zone, length):
        if detail_id is None:
            return
        d = details[detail_id]
        add("linear", "detail", zone, {**d, "pack": str(d["packLengthM"])}, length)
        add_labor("detail", zone, length)

    for z in zones:
        zid = z["id"]
        measure = changes["measurements"][zid]
        net = Decimal(measure["quantity"]) if measure["confirmed"] and measure["quantity"] is not None else None
        splice = cfg["splices"].get(zid)
        if splice and not splice["enabled"]:
            splice = None
        perim, fraction, seam = polygon_metrics(z.get("points"), inputs["scales"].get(zid), splice)
        primary, secondary = net, None
        if splice:
            primary = net * fraction if net is not None and fraction is not None else None
            secondary = net - primary if primary is not None else None
            add_detail(splice["detailId"], z, seam)
        rule = inputs["floorRules"][changes["assignments"][zid]]
        add("material", "floor", z, rule, primary, z.get("waste_rate") or "0")
        if splice:
            add("material", "floor", z, inputs["floorRules"][splice["secondaryMaterialId"]], secondary, z.get("waste_rate") or "0")
        add_labor("floor", z, net)

        wall_area, skirting, cove = None, None, None
        wall = cfg["walls"].get(zid)
        if wall and wall["enabled"] and wall["materialId"] != "wall-none":
            w = wall_specs[wall["materialId"]]
            if perim is not None:
                height_m = Decimal(str(wall["heightM"]))
                structured = spatial_3d.structured_opening_deductions(
                    (changes.get("canvas") or {}).get("spatial3d"),
                    zid,
                    height_m,
                    scale_m=Decimal(str(inputs["scales"][zid])) if inputs["scales"].get(zid) else None,
                    canvas_zones=(changes.get("canvas") or {}).get("zones"),
                )
                if structured is not None:
                    openings, skirting_cut = structured
                    wall_area = max(zero, perim * height_m - openings)
                    skirting = max(zero, perim - min(perim, skirting_cut))
                else:
                    openings = Decimal(str(wall["openingDeductionM2"]))
                    wall_area = max(zero, perim * height_m - openings)
                    # Width allowance (0.9m per 2.1m²), bounded at 40% of perimeter.
                    door_width = money(openings * 3 / 7)
                    skirting = perim - min(perim * Decimal(".4"), door_width)
            add("material", "wall", z, {**w, "pack": w["packSizeM2"]}, wall_area, w["wasteRate"])
            add_detail(wall["detailId"], z, skirting)
            add_labor("wall", z, wall_area)

        ceiling = cfg["ceilings"].get(zid)
        if ceiling and ceiling["enabled"]:
            c = ceiling_specs[ceiling["materialId"]]
            module = ceiling["moduleSize"]
            if "packSizeM2" in c:
                rule = {**c, "pack": c["packSizeM2"]}
            else:
                sheet = Decimal(library["modules"][module]["areaM2"])
                rule = {**c, "pack": compact(sheet * c["panelsPerPack"]), "sheet": sheet,
                        "packUnit": "张" if c["panelsPerPack"] == 1 else "箱"}
            add("material", "ceiling", z, rule, net, c["wasteRate"], module)
            cove = perim if ceiling["coveLengthM"] is None else Decimal(str(ceiling["coveLengthM"]))
            add_detail(ceiling["coveDetailId"], z, cove)
            add_labor("ceiling", z, net)
        room[zid] = {"perimeter": compact(perim), "floor": compact(net), "floorPrimary": compact(primary), "floorSecondary": compact(secondary),
                     "wall": compact(wall_area), "ceiling": compact(net) if ceiling and ceiling["enabled"] else None,
                     "seam": compact(seam), "skirting": compact(skirting), "cove": compact(cove)}

    rows = []
    for key, group in groups.items():
        rule = group["rule"]
        layer, surface = group["layer"], group["surface"]
        net, required = (None, None) if group["unknownQuantity"] else (group["net"], group["required"])
        net_area = rule.get("packUnit") == "m²(净量)" and rule.get("priceUnit") != "pack"
        pack = Decimal(str(rule["pack"])) if rule.get("pack") is not None and not net_area else None
        price = Decimal(str(rule["unitPrice"])) if rule["unitPrice"] is not None else None
        is_range_only = (
            price is None
            and rule.get("priceTier") == "range"
            and rule.get("rangeLow") is not None
            and rule.get("rangeHigh") is not None
        )
        pack_count, purchase, amount = None, None, None
        range_amount_low, range_amount_high = None, None
        scenario_estimate = None
        if required is not None and (pack or layer == "labor" or net_area):
            if pack:
                pack_count = ceil(required / pack)
                purchase = pack_count * pack
            else:
                purchase = required
            per_pack = rule.get("priceUnit") == "pack"
            moq = Decimal(str(rule.get("moq") or "0"))
            if pack and moq:
                pack_count = max(pack_count, ceil(moq if per_pack else moq / pack))
                purchase = pack_count * pack
            elif not pack and moq and not per_pack and purchase is not None:
                purchase = max(purchase, moq)
            basis = pack_count if per_pack else purchase
            if price is not None:
                for tier in sorted(rule.get("tiers") or [], key=lambda t: Decimal(str(t["min_quantity"]))):
                    if basis >= Decimal(str(tier["min_quantity"])):
                        price = Decimal(str(tier["unit_price"]))
                if net_area and layer == "material":
                    # Missing packaging with net-area fallback MUST NOT unlock formal totals or produce authoritative amount.
                    scenario_estimate = {
                        "unitPrice": compact(price),
                        "amount": fmt(money(basis * price)),
                        "source": "按净量预估（包装待核）",
                    }
                else:
                    amount = money(basis * price)
            elif is_range_only:
                range_amount_low = fmt(money(basis * Decimal(str(rule["rangeLow"]))))
                range_amount_high = fmt(money(basis * Decimal(str(rule["rangeHigh"]))))
            anchor_spec = rule.get("scenarioAnchor")
            if price is None and anchor_spec and anchor_spec.get("unitPrice") is not None and purchase is not None:
                anchor_price = Decimal(str(anchor_spec["unitPrice"]))
                scenario_estimate = {
                    "unitPrice": compact(anchor_price),
                    "amount": fmt(money(purchase * anchor_price)),
                    "source": anchor_spec.get("source") or anchor_spec.get("basisLabel") or "锚点预估",
                }

        status = ("range_only" if is_range_only else "unpriced" if price is None else "quantity_pending" if net is None else
                  "pack_pending" if (purchase is None or (net_area and layer == "material")) else
                  "boundary_pending" if rule.get("incompleteBoundary") else "complete")
        row = {"layer": layer, "surface": surface, "id": rule["id"], "name": rule["name"],
               "zoneIds": list(group["zoneNet"]), "zoneNetQuantities": {zid: compact(v) for zid, v in group["zoneNet"].items()},
               "moduleSize": group["moduleSize"],
               "quantityUnit": "m" if surface == "detail" else "m2",
               "netQuantity": compact(net), "requiredQuantity": compact(required),
               "packCount": compact(pack_count), "packSize": compact(pack), "packUnit": rule.get("packUnit"),
               "sheetCount": compact(ceil(required / rule["sheet"])) if required is not None and rule.get("sheet") else None,
               "purchaseQuantity": compact(purchase), "unitPrice": compact(price),
               "priceUnit": rule.get("priceUnit", "m" if surface == "detail" else "m2"),
               "priceTier": rule.get("priceTier"), "source": rule.get("source") or rule.get("sourceUrl"),
               "status": status, "amount": amount,
               "rangeAmountLow": range_amount_low, "rangeAmountHigh": range_amount_high,
               "scenarioEstimate": scenario_estimate}
        rows.append(row)
        if amount is not None and rule.get("quoteId") and (rule["freight"] is not None or rule["taxRate"] is not None):
            orders[(rule["quoteId"], key[-1])].append((row, rule))

    def allocate(charge, order):
        total = sum((r["amount"] for r, _ in order), zero)
        remaining = charge
        for index, (r, _) in enumerate(order):
            share = remaining if index == len(order) - 1 else (
                (charge * r["amount"] / total).quantize(Decimal(".01"), rounding=ROUND_DOWN) if total else zero)
            r["amount"] += share
            remaining -= share

    for order in orders.values():
        rule = order[0][1]
        if rule["freight"] is not None:
            allocate(money(Decimal(rule["freight"])), order)
        if rule["taxRate"] is not None:
            allocate(money(sum((r["amount"] for r, _ in order), zero) * Decimal(rule["taxRate"])), order)

    def summary(items):
        known = sum((r["amount"] or zero for r in items), zero)
        incomplete = sum(r["status"] != "complete" for r in items)
        unpriced_count = sum(r["status"] == "unpriced" for r in items)
        range_only_count = sum(r["status"] == "range_only" for r in items)
        tier_subtotals = {
            tier: fmt(money(sum((r["amount"] or zero for r in items if r.get("priceTier") == tier), zero)))
            for tier in ("formal", "public", "trial")
        }
        tier_counts = {
            "formal": sum(r.get("priceTier") == "formal" and r["status"] == "complete" for r in items),
            "public": sum(r.get("priceTier") == "public" and r["status"] == "complete" for r in items),
            "trial": sum(r.get("priceTier") == "trial" and r["status"] == "complete" for r in items),
            "range": range_only_count,
            "unpriced": unpriced_count,
        }
        blocked_reasons = []
        if not items:
            blocked_reasons.append("NO_ITEMS")
        if unpriced_count:
            blocked_reasons.append("HAS_UNPRICED_ITEMS")
        if range_only_count:
            blocked_reasons.append("HAS_RANGE_ONLY_ITEMS")
        if any(r["status"] not in ("complete", "unpriced", "range_only") for r in items):
            blocked_reasons.append("HAS_INCOMPLETE_SPEC_OR_BOUNDARY")
        if any(r["status"] == "complete" and r.get("priceTier") == "public" for r in items):
            blocked_reasons.append("HAS_PUBLIC_REFERENCE_PRICES")
        if any(r["status"] == "complete" and r.get("priceTier") == "trial" for r in items):
            blocked_reasons.append("HAS_TRIAL_PRICES")
        formal_total = tier_subtotals["formal"] if items and not blocked_reasons else None
        return {
            "knownSubtotal": fmt(money(known)),
            "total": None if incomplete else fmt(money(known)),
            "unpricedCount": unpriced_count,
            "rangeOnlyCount": range_only_count,
            "incompleteCount": incomplete,
            "formalTotal": formal_total,
            "formalBlockedReasons": blocked_reasons,
            "tierSubtotals": tier_subtotals,
            "tierCounts": tier_counts,
        }

    total = summary(rows)
    surface_totals = {s: summary([r for r in rows if r["surface"] == s and r["layer"] != "labor"]) for s in SURFACES}
    layer_totals = {layer: summary([r for r in rows if r["layer"] == layer]) for layer in LAYERS}
    budget = changes["budget"]
    gap = money(Decimal(budget) - Decimal(total["total"])) if budget is not None and total["total"] is not None else None
    if gap is not None and gap == 0:
        gap = gap.copy_abs()
    for row in rows:
        row["knownAmount"] = fmt(row["amount"])
        row["amount"] = fmt(row["amount"]) if row["status"] == "complete" else None
    return {**total, "budgetGap": fmt(gap), "layers": layer_totals, "surfaces": surface_totals,
            "rows": rows, "rooms": room}


def scheme_summary(estimate, zones, cfg):
    """Summarize pooled procurement, allocating each row's cents by room net quantity."""
    room_totals = defaultdict(lambda: defaultdict(Decimal))
    material_names = defaultdict(lambda: defaultdict(list))
    floor_costs = defaultdict(Decimal)
    pending = defaultdict(set)
    floor_pending = set()
    with localcontext(prec=240):
        for row in estimate["rows"]:
            surface = row["surface"]
            zone_ids = row["zoneIds"]
            if row["layer"] == "material":
                for zid in zone_ids:
                    if row["name"] not in material_names[zid][surface]:
                        material_names[zid][surface].append(row["name"])
            is_floor_material = surface == "floor" and row["layer"] == "material"
            if row["amount"] is None:
                for zid in zone_ids:
                    pending[zid].add(surface)
                if is_floor_material:
                    floor_pending.update(zone_ids)
            if row["knownAmount"] is None:
                continue
            amount = Decimal(row["knownAmount"])
            quantities = row["zoneNetQuantities"]
            total = sum(Decimal(quantities[zid]) for zid in zone_ids)
            remaining = amount
            for index, zid in enumerate(zone_ids):
                share = remaining if index == len(zone_ids) - 1 else (
                    (amount * Decimal(quantities[zid]) / total).quantize(Decimal(".01"), rounding=ROUND_DOWN)
                    if total else Decimal(0))
                room_totals[zid][surface] += share
                if is_floor_material:
                    floor_costs[zid] += share
                remaining -= share

        rooms = []
        for zone in zones:
            zid = zone["id"]
            names = material_names[zid]
            known_subtotal = fmt(money(sum(room_totals[zid].values(), Decimal(0))))
            rooms.append({
                "id": zid, "name": zone["name"], "area_m2": zone["quantity"],
                **{f"{s}_material": " / ".join(names[s]) or None for s in ("floor", "wall", "ceiling")},
                "floor_amount": None if zid in floor_pending or not names["floor"] else fmt(money(floor_costs[zid])),
                "total": None if pending[zid] else known_subtotal,
                "known_subtotal": known_subtotal,
            })
    return {
        "grand_total": estimate["total"], "known_subtotal": estimate["knownSubtotal"],
        "unpriced_count": estimate["unpricedCount"], "incomplete_count": estimate["incompleteCount"],
        "labor_enabled": cfg["labor"]["enabled"], "layers": estimate["layers"],
        "surfaces": {key: value["knownSubtotal"] for key, value in estimate["surfaces"].items()},
        "surface_breakdown": estimate["surfaces"],
        "zone_count": len(zones), "zones": rooms,
    }


def attach(store, study, response, workspace):
    # Keep the legacy two-scheme floor response available to existing callers.
    board = response["replacement"]["board"]
    cfg = config_for(study)
    changes = {**study["changes"], "spatial_config": cfg}
    zones = board["zones"]
    quantities = {z["id"]: z["quantity"] for z in zones}
    effective_changes = {**changes, "measurements": {
        zid: {**m, "quantity": quantities[zid]} for zid, m in changes["measurements"].items()}}
    inputs = study_inputs(store, study, board, workspace)
    from . import poc_canvas
    from .poc_snapshots import listing
    from .price_ledger import attach_price_anchor

    hydrated_study = {**study, "changes": changes, "snapshots": listing(study)}
    if hydrated_study.get("pool_materials"):
        hydrated_study["pool_materials"] = {
            mid: attach_price_anchor(dict(card), db_path=store.path, workspace=workspace)
            for mid, card in hydrated_study["pool_materials"].items()
        }
    response["study"] = hydrated_study
    response["spatial_inputs"] = inputs
    response["spatial"] = calculate(effective_changes, zones, inputs)
    response["spatial_summary"] = scheme_summary(response["spatial"], zones, cfg)
    # Compare the original floor finish on the same geometry and common wall,
    # ceiling and labor assumptions. Splices belong to the working floor scheme.
    baseline_zones = response["baseline"]["board"]["zones"]
    baseline_cfg = {**cfg, "splices": {}}
    assignments = (poc_canvas.confirmed_baseline(study) if "baseline_assignments" in study
                   else dict.fromkeys(effective_changes["assignments"], "poc-tile-01"))
    baseline = calculate({**effective_changes, "assignments": assignments, "spatial_config": baseline_cfg},
                         baseline_zones, inputs)
    response["baseline_spatial_summary"] = scheme_summary(baseline, baseline_zones, baseline_cfg)
    return response


def export_csv(data):
    study, estimate, inputs = data["study"], data["spatial"], data["spatial_inputs"]
    names = {z["id"]: z["name"] for z in data["replacement"]["board"]["zones"]}
    catalog = inputs["catalog"]
    ceilings = {spec["id"]: spec for spec in catalog["ceiling"]}
    sources = {
        "floor": {rule["id"]: rule.get("sourceUrl") for rule in inputs["floorRules"].values()},
        "wall": {rule["id"]: rule.get("sourceUrl") for rule in catalog["wall"]},
        "ceiling": {rule["id"]: rule.get("sourceUrl") for rule in catalog["ceiling"]},
        "detail": {rule["id"]: rule.get("sourceUrl") for rule in catalog["details"]},
    }
    buf = io.StringIO()
    writer = csv.writer(buf)
    headers = ["试算版本", "费用层", "部位", "采购项", "分区", "模数", "净量", "需求量", "计量单位",
               "包装数", "每包装容量", "包装单位", "需求张数", "采购量", "单价_CNY", "计价单位",
               "价格来源类型", "来源", "声学NRC", "来源链接", "金额_CNY", "已知金额_CNY", "状态"]
    writer.writerow(headers)
    layers = {"material": "主材", "linear": "延米节点", "labor": "人工辅料"}
    labels = {**LABELS, "detail": "构造节点"}
    status = {"unpriced": "待补价", "range_only": "仅参考区间", "quantity_pending": "待确认工程量", "pack_pending": "待确认包装",
              "boundary_pending": "费用口径待补", "complete": "已计入"}
    configs = study["changes"]["spatial_config"]["ceilings"]
    for row in estimate["rows"]:
        surface, mid = row["surface"], row["id"]
        nrc = ""
        if surface == "ceiling":
            values = {}
            for zid in row["zoneIds"]:
                config = configs.get(zid, {})
                value = config.get("nrc")
                if value is None:
                    value = ceilings.get(config.get("materialId"), {}).get("nrc")
                values[compact(Decimal(str(value))) if value is not None else "待核"] = None
            nrc = " / ".join(values)
        writer.writerow([study["revision"], layers[row["layer"]], labels[surface], csv_cell(row["name"]),
                         csv_cell(" / ".join(names[zid] for zid in row["zoneIds"])), csv_cell(row["moduleSize"]),
                         row["netQuantity"], row["requiredQuantity"], row["quantityUnit"], row["packCount"],
                         row["packSize"], csv_cell(row["packUnit"]), row["sheetCount"], row["purchaseQuantity"],
                         row["unitPrice"] if row["unitPrice"] is not None else "待补价", csv_cell(row["priceUnit"]),
                         PRICE_LABELS.get(row["priceTier"]), csv_cell(row["source"]), csv_cell(nrc),
                         csv_cell(sources[surface].get(mid)), row["amount"], row["knownAmount"], status[row["status"]]])
    note = f'含 {estimate["unpricedCount"]} 项待补价' if estimate["unpricedCount"] else (
        "费用待确认" if estimate["incompleteCount"] else "完整")
    writer.writerow([study["revision"], "合计", *([""] * (len(headers) - 5)),
                     estimate["total"], estimate["knownSubtotal"], note])
    return "\ufeff" + buf.getvalue()


