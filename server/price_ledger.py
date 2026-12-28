"""Workspace price evidence and indicative CNY/m² anchors, independent of procurement quotes."""
from __future__ import annotations

from contextlib import closing
from datetime import datetime, timezone
from functools import lru_cache
import hashlib
import json
import math
from pathlib import Path
import re
import sqlite3
from statistics import median

from .knowledge_base import load_gov_info_prices
from .manufacturer_registry import lookup_brand_by_name


@lru_cache(maxsize=1)
def load_calibration():
    path = Path(__file__).resolve().parents[1] / "resources" / "price-calibration-v1.json"
    return json.loads(path.read_text(encoding="utf-8"))


def _number(value):
    try:
        n = float(value)
    except (ValueError, TypeError, OverflowError):
        return None
    return n if math.isfinite(n) and n > 0 and not isinstance(value, bool) else None


_M2 = {"m2", "㎡", "m²", "元/㎡", "元/m2", "元/m²", "平方米"}
_DIMS = re.compile(r"(?<![\d.])(\d+(?:\.\d+)?)\s*(?:mm|毫米)?\s*[x×*]\s*(\d+(?:\.\d+)?)\s*(?![\d.])", re.I)
_BAIT = re.compile(r"小样|样板专拍|色卡专拍|押金")
_COVERAGE = re.compile(r"(\d+(?:\.\d+)?)\s*(?:[-—–~～至]\s*(\d+(?:\.\d+)?))?\s*(?:平方米|㎡|m[2²])\s*/\s*(?:升|L)", re.I)


def _pairs(text):
    return [(float(w), float(h)) for w, h in _DIMS.findall(text or "")]


def convert_quote_to_m2(quote: dict, card: dict) -> dict | None:
    if str(quote.get("currency", "CNY")).upper() not in {"CNY", "RMB", "¥", "￥"}:
        return None
    amount = _number(quote.get("amount", quote.get("rawAmount")))
    unit = str(quote.get("priceUnit", quote.get("rawUnit", ""))).strip().lower()
    note = str(quote.get("note") or "")
    line = str(quote.get("verbatimLine") or quote.get("verbatimPriceLine") or "")
    spec = str(card.get("spec") or "")
    if amount is None or _BAIT.search(note + line):
        return None
    listed = _pairs(line or note)
    specified = _pairs(spec)
    if listed and specified and not ({tuple(sorted(p)) for p in listed} & {tuple(sorted(p)) for p in specified}):
        return None
    formula = None
    if unit in _M2:
        price = amount
    elif unit in {"sheet", "张", "piece", "片", "块"}:
        pairs = _pairs(note) or listed or specified
        if not pairs:
            return None
        w, h = pairs[0]
        area = w * h / 1e6
        if not 0.02 <= area <= 15:
            return None
        price = amount / area
        zh = {"sheet": "张", "piece": "片"}.get(unit, unit)
        formula = f"¥{amount:g}/{zh} ÷ ({w:g}×{h:g}mm = {area:.2f}m²) ≈ ¥{price:.0f}/m²"
    elif unit in {"pack", "box", "箱", "包"}:
        area = _number(card.get("packSizeM2"))
        if not area or area <= 0.05:
            return None
        price = amount / area
        zh = {"pack": "包", "box": "箱"}.get(unit, unit)
        formula = f"¥{amount:g}/{zh} ÷ {area:g}m²/{zh} ≈ ¥{price:.0f}/m²"
    elif unit in {"bucket", "桶", "l", "升"}:
        liters = 1.0
        if unit in {"bucket", "桶"}:
            # A mass-only package cannot use a different volume from the catalog.
            packaging = next((s for s in (note, line, spec) if re.search(r"\d\s*(?:kg|公斤|千克|L\b|升|L桶)", s, re.I)), "")
            volumes = re.findall(r"(\d+(?:\.\d+)?)\s*(?:升|L(?![a-z]))", packaging, re.I)
            if len(set(volumes)) != 1 or not 0.5 <= float(volumes[0]) <= 50:
                return None
            liters = float(volumes[0])
        for context in (str(card.get("coverage") or ""), note, line):
            hit = _COVERAGE.search(context)
            if hit:
                break
        else:
            return None
        cov = (float(hit[1]) + float(hit[2] or hit[1])) / 2
        if not cov:
            return None
        coats = 2 if "单遍" in context or not re.search("两遍|体系|成品", context) else 1
        price = amount / (liters * cov / coats / 1.10)
        formula = f"¥{amount:g}/{liters:g}L ÷ ({liters:g}L×{cov:g}m²/L ÷ {coats}遍 ÷ 1.1损耗) ≈ ¥{price:.1f}/m²"
    else:
        return None
    cheap_family = re.search("漆|涂料|石膏|装饰膜|paint|gypsum|film", _description(card), re.I)
    if not math.isfinite(price) or price < (2 if cheap_family else 5):
        return None
    return {"normalizedM2": round(price, 2), "formulaNote": formula}


def _description(card):
    return " ".join(str(card.get(k) or "") for k in ("materialType", "name")).casefold()


def brand_slug(brand):
    registered = lookup_brand_by_name(brand)
    return registered.id if registered else str(brand or "").casefold().strip()


_DDL = """
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS price_evidence (
 id TEXT PRIMARY KEY, workspace TEXT NOT NULL, card_id TEXT, brand_slug TEXT,
 surface TEXT NOT NULL, sku TEXT, raw_amount REAL, raw_unit TEXT NOT NULL,
 normalized_m2 REAL, price_low_m2 REAL, price_high_m2 REAL, conversion_formula TEXT,
 price_kind TEXT NOT NULL, scope TEXT NOT NULL, tax_mode TEXT NOT NULL, region TEXT,
 quoted_on TEXT, source_label TEXT, source_url TEXT, verbatim_line TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS price_card ON price_evidence(workspace,card_id);
CREATE INDEX IF NOT EXISTS price_brand ON price_evidence(workspace,brand_slug,surface);
"""


def record_price_evidence(db_path: Path, workspace: str, card: dict, quote: dict) -> bool:
    """Return whether this idempotent write added a new observation."""
    converted = convert_quote_to_m2(quote, card)
    if not converted:
        return False
    path = Path(db_path)
    if path.is_dir():
        path = path / "materials.sqlite3"
    values = dict(workspace=workspace, card_id=card.get("id"), brand_slug=brand_slug(card.get("brand")),
                  surface=card.get("domain") or card.get("surface"), sku=str(card.get("sku") or "").casefold(),
                  raw_amount=float(quote.get("rawAmount", quote.get("amount"))),
                  raw_unit=quote.get("rawUnit") or quote.get("priceUnit"), normalized_m2=converted["normalizedM2"],
                  price_low_m2=_number(quote.get("priceLowM2")), price_high_m2=_number(quote.get("priceHighM2")),
                  conversion_formula=converted["formulaNote"], price_kind=quote.get("priceKind") or "retail_snapshot",
                  scope=quote.get("scope") or "material_only", tax_mode=quote.get("taxMode") or "unknown",
                  region=quote.get("region"), quoted_on=quote.get("quotedOn"), source_label=quote.get("sourceLabel"),
                  source_url=quote.get("sourceUrl"), verbatim_line=quote.get("verbatimPriceLine") or quote.get("verbatimLine"))
    key = [workspace, values["card_id"] or values["brand_slug"], *[values[k] for k in
           ("raw_amount", "raw_unit", "price_low_m2", "price_high_m2", "source_url", "verbatim_line")]]
    values["id"] = hashlib.sha1(json.dumps(key, ensure_ascii=False).encode()).hexdigest()
    values["created_at"] = datetime.now(timezone.utc).isoformat()
    with closing(sqlite3.connect(path, timeout=15)) as conn, conn:
        conn.executescript(_DDL)
        conn.execute("BEGIN IMMEDIATE")
        existed = conn.execute("SELECT 1 FROM price_evidence WHERE id=?", (values["id"],)).fetchone()
        cols = list(values)
        updates = ",".join(f"{k}=excluded.{k}" for k in cols if k not in {"created_at", "id"})
        conn.execute(f"INSERT INTO price_evidence ({','.join(cols)}) VALUES ({','.join(':'+k for k in cols)}) "
                     f"ON CONFLICT(id) DO UPDATE SET {updates}", values)
    return not existed


def _ledger_rows(path, workspace, card):
    if path is None or not Path(path).is_file():
        return []
    with closing(sqlite3.connect(path, timeout=15)) as conn:
        conn.row_factory = sqlite3.Row
        if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='price_evidence'").fetchone():
            return []
        return conn.execute("""SELECT * FROM price_evidence WHERE workspace=? AND surface=? AND
            (card_id=? OR (card_id IS NULL AND brand_slug=? AND brand_slug!='' AND sku=? AND sku!=''))
            ORDER BY quoted_on DESC, created_at DESC, id""", (
            workspace, card.get("domain") or card.get("surface"), card.get("id"), brand_slug(card.get("brand")),
            str(card.get("sku") or "").casefold())).fetchall()



@lru_cache(maxsize=3)
def _gov_rows(surface):
    return load_gov_info_prices(surface=surface)


def match_gov_info_price(card: dict) -> dict | None:
    surface = card.get("domain") or card.get("surface")
    desc = _description(card)
    if surface == "floor" and not re.search("亚麻|橡胶|木地板|瓷砖", desc) and re.search(r"pvc|弹性地材", desc):
        family = "PVC地板"
    elif surface == "wall" and re.search("硅酸钙|无机预涂|洁净板", desc):
        family = next((prefix for term, prefix in (("洁净", "抗菌洁净"), ("pvc", "PVC膜包覆"),
                      ("墙布", "墙布包覆"), ("喷绘", "喷绘"), ("预涂", "无机预涂")) if term in desc), "硅酸钙装饰")
    elif surface == "wall" and re.search("轻质隔墙条板|复合夹芯条板", desc):
        family = "聚苯颗粒复合夹芯条板隔墙"
    elif surface == "ceiling" and ("铝扣板" in desc or card.get("id") == "ceil-aluminum"):
        family = "铝扣板("
    elif surface == "ceiling" and "条扣" in desc:
        family = "铝合金条扣板"
    elif surface == "ceiling" and re.search("铝单板|金属吊顶板|蜂窝铝板|铝蜂窝", desc):
        family = "氟碳喷涂铝单板" if "氟碳" in desc else "铝单板"
    else:
        return None
    rows = [r for r in _gov_rows(surface) if family in r["name"] and r["unit"] == "m2"]
    if not rows:
        return None
    prices = [r["price"] for r in rows]
    value = median(prices)
    thickness = re.search(r"[\d.]+", str(card.get("thickness") or ""))
    if family == "PVC地板" and thickness:
        measured = [(abs(float(m[0]) - float(thickness[0])), r) for r in rows
                    if (m := re.search(r"\d+(?:\.\d+)?(?=\s*mm)", r["spec"], re.I))]
        if measured:
            closest = min(x for x, _ in measured)
            value = median(r["price"] for x, r in measured if x == closest)
    row = min(rows, key=lambda r: abs(r["price"] - value))
    subframe = bool(re.search("含配套龙骨|干挂", row["name"]))
    return dict(lowM2=min(prices), anchorM2=value, highM2=max(prices), sourceUrl=row["sourceUrl"],
                basisLabel="广州信息价(含龙骨·除税)" if subframe else "广州信息价(除税)",
                scope="with_subframe" if subframe else "material_only", taxMode="excluded", evidenceCount=len(rows))


def _category(card, surface, data):
    eligible = [c for c in data["categories"] if surface in c["surfaces"]]
    for hay in (_description(card), str(card.get("notes") or "").casefold()):
        for cat in eligible:
            if any(word.casefold() in hay for word in cat["keywords"]):
                return cat
    return None


_RANGE = re.compile(r"(?:(¥|￥|CNY|RMB|人民币)\s*)?(\d+(?:\.\d+)?)\s*[-–—~～至]\s*[¥￥]?\s*(\d+(?:\.\d+)?)\s*(元)?\s*/\s*(?:m[²2]|㎡|平方米)", re.I)


def resolve_price_anchor(card: dict, *, db_path: Path | None = None, workspace: str = "poc", as_of: str | None = None) -> dict:
    surface = card.get("domain") or card.get("surface") or "floor"
    data = load_calibration()
    cat = _category(card, surface, data)
    baseline = cat or data["surfaceReserves"].get(surface, data["surfaceReserves"]["floor"])
    base = dict(categoryKey=baseline.get("id", surface + "_reserve"), categoryLabel=baseline["label"],
                installAddonM2=baseline["installAddonM2"], subframeOffsetM2=0.0, scope="material_only",
                taxMode="mixed", formulaNote=None, sourceUrl=None, evidenceCount=0)

    def anchor(tier, low, price, high, **meta):
        result = dict(base, **{})
        result.update(meta)
        if result["scope"] not in {"material_only", "installed", "with_subframe"}:
            result["scope"] = "material_only"
        if result["taxMode"] not in {"included", "excluded"}:
            result["taxMode"] = "mixed"
        if result["scope"] == "installed":
            result["includedInstallM2"] = result["installAddonM2"]
            result["installAddonM2"] = 0.0
        if result["scope"] == "with_subframe":
            result["subframeOffsetM2"] = 25.0
        return dict(result, anchorTier=tier, scalableByRegion=not tier.startswith("sku_"),
                    lowM2=round(min(low, price), 2), anchorM2=round(price, 2), highM2=round(max(high, price), 2))

    provenance = (card.get("provenance") or {}).get("unitPrice") or {}
    manual = re.search(r"自填|手填|手工|手动|试算|manual|trial", str(card.get("priceBasis") or "")
                       + str(provenance.get("basis") or ""), re.I)
    unit = _number(card.get("unitPrice"))
    direct, converted = [], []
    for q in card.get("priceQuotes") or ():
        v = convert_quote_to_m2(q, card)
        if not v:
            continue
        if v["formulaNote"]:
            converted.append((q, v))
        elif (not manual and q.get("priceKind") not in ("manual", "trial", "user_entered")
              and (q.get("sourceUrl") or (card.get("sourceKind") == "team_private" and q.get("sourceLabel")))):
            direct.append((q, v))
    price_url = card.get("priceSourceUrl")
    if not direct and unit and not manual and price_url and provenance.get("state") == "researched":
        direct.append(({"sourceUrl": price_url}, {"normalizedM2": unit}))
    quotes = direct or converted
    if quotes:
        q, v = next(((q, v) for q, v in quotes if v["normalizedM2"] == unit or q.get("active")
                     or (q.get("id") and q["id"] == card.get("activeQuoteId"))), quotes[0])
        price = v["normalizedM2"]
        prices = [v["normalizedM2"] for _, v in quotes]
        tier = "sku_verified" if direct else "sku_converted"
        return anchor(tier, min(prices) if len(prices) > 1 else price * .9, price,
                      max(prices) if len(prices) > 1 else price * 1.1,
                      basisLabel=("官方表价折算" if q.get("priceKind") == "manufacturer_list" else "原单位折算")
                      if tier == "sku_converted" else "本款实证单价",
                      formulaNote=v.get("formulaNote"), sourceUrl=q.get("sourceUrl") or price_url,
                      scope=q.get("scope") or card.get("priceScope") or "material_only",
                      taxMode=q.get("taxMode") or card.get("priceTaxMode"), evidenceCount=len(prices))

    rows = _ledger_rows(db_path, workspace, card)
    if as_of:
        rows = [row for row in rows if (row["quoted_on"] or "") <= as_of]
    if rows:
        row = rows[0]
        peers = [r for r in rows if r["scope"] == row["scope"] and r["tax_mode"] == row["tax_mode"]]
        return anchor("market_quote", min(r["price_low_m2"] or r["normalized_m2"] for r in peers), row["normalized_m2"],
                      max(r["price_high_m2"] or r["normalized_m2"] for r in peers), basisLabel="公开市场参考",
                      formulaNote=row["conversion_formula"], sourceUrl=row["source_url"], scope=row["scope"],
                      taxMode=row["tax_mode"], evidenceCount=len(peers))
    note = str(card.get("priceRangeNote") or "")
    m = _RANGE.search(note)
    if m and (m[1] or m[4]) and not _BAIT.search(note) and not re.search(r"USD|HKD|EUR|美元|港元|欧元|\$", note, re.I):
        low, high = float(m[2]), float(m[3])
        if 0 < low <= high:
            return anchor("market_quote", low, (low + high) / 2, high, basisLabel="公开市场参考",
                          sourceUrl=card.get("priceSourceUrl"), evidenceCount=1)
    for seed in data["seedMarketQuotes"]:
        if seed["surface"] != surface:
            continue
        if card.get("id") not in seed.get("matchCardIds", ()) and not (
            seed.get("matchBrand") and brand_slug(seed["matchBrand"]) == brand_slug(card.get("brand"))
            and any(k.casefold() in _description(card) for k in seed["matchKeywords"])
        ):
            continue
        return anchor("market_quote", seed["lowM2"], seed["anchorM2"], seed["highM2"], basisLabel="公开市场参考",
                      sourceUrl=seed["sourceUrl"], taxMode=seed["taxMode"], evidenceCount=1,
                      formulaNote=seed["note"], sourceLabel=seed["sourceLabel"])
    gov = match_gov_info_price(card)
    if gov:
        return anchor("gov_info", gov.pop("lowM2"), gov.pop("anchorM2"), gov.pop("highM2"), **gov)
    return anchor("category_baseline" if cat else "surface_reserve", baseline["lowM2"], baseline["anchorM2"],
                  baseline["highM2"], basisLabel=baseline["label"] + ("基准" if cat else ""))


def attach_price_anchor(card: dict, *, db_path: Path | None = None, workspace: str = "poc") -> dict:
    card["priceAnchor"] = resolve_price_anchor(card, db_path=db_path, workspace=workspace)
    return card

