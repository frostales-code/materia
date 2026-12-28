"""Study material candidates from published configurations and explicit trial baselines."""
import os
import re
from collections.abc import Iterable
from decimal import Decimal
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from pydantic import Field
from typing import Literal

from . import poc_catalog, poc_spatial
from .knowledge_base import load_domestic_knowledge, load_open_knowledge, load_pdf_knowledge
from .manufacturer_registry import brand_aliases_for, lookup_brand_by_name, parse_brief
from .workbench import Input
from .price_ledger import attach_price_anchor

Surface = Literal["floor", "wall", "ceiling"]
SURFACE_LABELS = {"floor": "地面", "wall": "墙面", "ceiling": "吊顶"}
PENDING = "待补充"
LIVE_SOURCE_TIMEOUT = 3.5
FIELDS = ("color", "domain", "spec", "thickness", "packSizeM2", "coverage", "fireRating",
          "slipGrade", "nrc", "unitPrice", "sourceUrl")


TRIAL_TILES = [
    ("浅灰哑光砖", "80", "#5269b8", "tile.jpg"),
    ("深灰哑光砖", "25", "#254be5", "dark-tile.jpg"),
    ("中灰细面砖", "68", "#788da8", None),
    ("浅灰颗粒砖", "96", "#716cb1", None),
    ("炭灰细面砖", "120", "#4d586c", None),
    ("白色样板砖", None, "#b2bac9", None),
]


def _fin(idx: int, label: str, code: str, color: str, grain: str, feel: str = "") -> dict:
    return {
        "id": f"fin-{idx}",
        "label": label,
        "code": code,
        "color": color,
        "grain": grain,
        "slipGrade": "unknown",
        "feelNote": feel or label,
    }


# Representative standard colorways/textures for built-in catalog families (illustrative palette until sample sign-off).
FAMILY_FINISHES: dict[str, list[dict]] = {
    "marco-rebirth": [
        _fin(1, "浅橡原木", "RB-01", "#C6AF92", "wood", "哑光木纹釉面"),
        _fin(2, "暖胡桃木", "RB-02", "#8C6F52", "wood", "自然拉丝木纹"),
        _fin(3, "烟熏灰橡", "RB-03", "#7E776E", "wood", "低饱和哑光木纹"),
        _fin(4, "深栗棕木", "RB-04", "#5B493B", "wood", "复古木纹"),
    ],
    "marco-portland": [
        _fin(1, "波特兰浅灰", "PT-01", "#B9B8B2", "matte", "微水泥哑光面"),
        _fin(2, "清水暖灰", "PT-02", "#9D9990", "matte", "细颗粒水泥面"),
        _fin(3, "工业中灰", "PT-03", "#7C7F84", "matte", "水泥雾面"),
        _fin(4, "炭黑水泥", "PT-04", "#45484D", "matte", "深色耐磨哑面"),
    ],
    "dongpeng-zunshi": [
        _fin(1, "卡拉拉白", "ZS-01", "#ECEAE5", "matte", "柔光石纹岩板"),
        _fin(2, "云多拉灰", "ZS-02", "#9B9A96", "matte", "天然大理石肌理"),
        _fin(3, "暖砂米灰", "ZS-03", "#C5BCB0", "matte", "细腻石材哑面"),
        _fin(4, "黑金花", "ZS-04", "#2E3034", "gloss", "深色镜面岩板"),
    ],
    "wayon-terrazzo": [
        _fin(1, "奶白细骨料", "WT-01", "#DDD9D0", "speckle", "无机水磨石哑光"),
        _fin(2, "浅灰彩石", "WT-02", "#B5B3AC", "speckle", "经典中颗粒骨料"),
        _fin(3, "暖砂大骨料", "WT-03", "#C2B9A9", "speckle", "复古大骨料水磨石"),
        _fin(4, "深灰玄武", "WT-04", "#5D6064", "speckle", "深色防污哑光"),
    ],
    "wayon-marble": [
        _fin(1, "爵士白", "WM-01", "#EAE8E3", "gloss", "天然大理石光面"),
        _fin(2, "爱马仕灰", "WM-02", "#8E8D89", "matte", "哑光酸洗面"),
        _fin(3, "莎安娜米黄", "WM-03", "#D2C4AE", "gloss", "暖米石材"),
    ],
    "wayon-quartz": [
        _fin(1, "纯白微晶", "WQ-01", "#EFEFED", "matte", "无孔耐污石英石"),
        _fin(2, "冷灰砂岩", "WQ-02", "#A4A7AC", "speckle", "细砂石英石"),
        _fin(3, "深灰星点", "WQ-03", "#54585E", "speckle", "耐磨台面/地面"),
    ],
    "power-kg6189f": [
        _fin(1, "本色白橡", "KG-01", "#C5A882", "wood", "三层实木拉丝面"),
        _fin(2, "烟熏浅橡", "KG-02", "#A38B70", "wood", "哑光清漆"),
        _fin(3, "北美胡桃", "KG-03", "#6B523E", "wood", "深暖实木肌理"),
    ],
    "power-pb1512e": [
        _fin(1, "北欧浅灰橡", "PB-01", "#B8AEA1", "wood", "同步木纹耐磨面"),
        _fin(2, "蜂蜜暖橡", "PB-02", "#BA9469", "wood", "哑光强化木纹"),
        _fin(3, "深咖胡桃", "PB-03", "#644D3B", "wood", "商用级耐磨表层"),
    ],
    "tarkett-optima": [
        _fin(1, "雾灰 864", "3242864", "#B5B9BC", "speckle", "同质透心微粒"),
        _fin(2, "燕麦米 861", "3242861", "#D4CBBF", "speckle", "暖中性商用卷材"),
        _fin(3, "鼠尾草绿 885", "3242885", "#8B9B8E", "speckle", "医疗/办公低饱和色"),
        _fin(4, "深海灰蓝 874", "3242874", "#5F6F7E", "speckle", "高人流耐脏面"),
        _fin(5, "石墨炭灰 869", "3242869", "#4E5156", "speckle", "无方向颗粒"),
    ],
    "forbo-walton": [
        _fin(1, "水泥灰 3369", "3369", "#A8AAA9", "matte", "纯色亚麻油地材"),
        _fin(2, "陶土暖棕 3364", "3364", "#9A6E58", "matte", "天然哑光亚麻"),
        _fin(3, "橄榄灰绿 3371", "3371", "#6D7868", "matte", "极简纯色"),
        _fin(4, "炭黑 3355", "3355", "#3A3D40", "matte", "单色深哑光"),
    ],
    "interface-etched": [
        _fin(1, "银灰编织", "ET-101", "#9FA3A8", "ribbed", "簇绒方块地毯"),
        _fin(2, "暖麻燕麦", "ET-102", "#BDB5A7", "ribbed", "纺织纹理吸声"),
        _fin(3, "深岩灰", "ET-103", "#53575E", "ribbed", "办公高频耐污"),
        _fin(4, "靛蓝灰", "ET-104", "#465568", "ribbed", "低对比条纹"),
    ],
    "egger-eurodekor": [
        _fin(1, "阿尔卑斯白 W1100", "W1100", "#F1F0EC", "matte", "ST9 柔哑饰面"),
        _fin(2, "羊绒灰 U702", "U702", "#BDB7AF", "matte", "ST9 经典暖灰"),
        _fin(3, "哈利法克斯自然橡", "H1180", "#A68866", "wood", "ST37 同步深压纹"),
        _fin(4, "石墨黑 U961", "U961", "#383A3E", "matte", "PM 极致肤感哑面"),
    ],
    "nippon-1277": [
        _fin(1, "珍珠白", "OW001", "#F5F4F0", "matte", "哑光净味内墙漆"),
        _fin(2, "汝窑暖灰", "NN0020-4", "#D8D3C8", "matte", "低饱和建筑灰"),
        _fin(3, "太空漫步", "NN0037-4", "#C8CACB", "matte", "冷调中性灰"),
        _fin(4, "奶咖可可蛋奶", "NN3401-4", "#DCD2C3", "matte", "温润奶白"),
    ],
    "knauf-heradesign": [
        _fin(1, "原木自然色", "HD-NAT", "#C9B491", "ribbed", "1mm 超细木丝吸声"),
        _fin(2, "纯白喷涂 RAL9010", "HD-WHT", "#EFEFEA", "ribbed", "高反射木丝板"),
        _fin(3, "水泥灰 RAL7037", "HD-GRY", "#7C7F82", "ribbed", "工业灰木丝"),
        _fin(4, "炭黑 RAL9005", "HD-BLK", "#2E3033", "ribbed", "影音/剧院深黑"),
    ],
    "johnson-terrazzo": [
        _fin(1, "浅灰颗粒面", "TRZ01T", "#C4C2BC", "speckle", "R12 防滑颗粒"),
        _fin(2, "浅灰自然面", "TRZ01N", "#D0CEC8", "speckle", "R10 室内通用"),
        _fin(3, "暖白水磨石", "TRZ02N", "#E3DFD6", "speckle", "浅色细骨料"),
    ],
}


class Discovery(Input):
    hunt_prices: bool = False
    brief: str = Field(default="", max_length=600)
    surface: Surface
    max_price: Decimal | None = Field(default=None, ge=0, le=1000000)
    fire_class: Literal["A", "B1"] | None = None
    slip_grade: Literal["R9", "R10", "R11"] | None = None
    min_nrc: Decimal | None = Field(default=None, ge=0, le=1)
    limit: int = Field(default=18, ge=1, le=200)
    live: bool = False
    refresh: bool = False
    local_only: bool = False


def evidence(state, basis):
    return {"state": state, "basis": basis}


def card(mid, domain, name, kind, **values):
    result = dict(id=mid, material_id=mid, applyToken=mid, domain=domain, name=name, sourceKind=kind,
                  brand="", sku=mid, materialType="", spec=PENDING, thickness=PENDING, packSizeM2=None,
                  packUnit=PENDING, unitPrice=None, priceBasis="待补价", color="#8E9094", sources=[],
                  fireClass="unknown", slipGrade="unknown", fireEvidence="unknown", slipEvidence="unknown",
                  fireRating=PENDING, slipRating=PENDING, nrc=None, coverage=None, sourceUrl=None,
                  wearAndJoint="", notes="", recommendedDetailId="")
    result.update(values)
    result["provenance"] = {key: evidence("pending", PENDING) for key in FIELDS}
    return result


def match(pattern, value):
    hit = re.search(pattern, value, re.I)
    return hit.group(1) if hit else None


def specs(value):
    """Only extract explicit declarations. Euroclass and alpha-w are distinct metrics."""
    fire = match(r"(?<![A-Za-z0-9])(?:GB\s*)?(A|B1)(?![A-Za-z0-9-])", value)
    slip = match(r"(?<![A-Za-z0-9])(R(?:9|10|11|12))(?!\d)", value)
    thickness = match(r"(\d+(?:\.\d+)?)\s*mm(?![A-Za-z])", value)
    # A planar dimension such as 600 x 600 mm is not a thickness.
    if thickness and Decimal(thickness) > 100:
        thickness = None
    dims = match(r"(\d+(?:\.\d+)?\s*[x×]\s*\d+(?:\.\d+)?(?:\s*[x×]\s*\d+(?:\.\d+)?)?\s*mm)", value)
    coverage = match(r"(\d+(?:\.\d+)?(?:\s*[-–~]\s*\d+(?:\.\d+)?)?\s*(?:㎡|m[²2])\s*[/／]\s*[Ll升])", value)
    nrc = match(r"NRC\s*[:=：≥]?\s*(0(?:\.\d+)?|1(?:\.0+)?)(?![\d.])", value)
    pack = match(r"(\d+(?:\.\d+)?)\s*(?:m[²2]|㎡)\s*[/／]\s*(?:箱|桶|包|pack|box)", value)
    return {k: v for k, v in dict(spec=dims, coverage=coverage, fireClass=fire and fire.upper(), fireRating=fire and fire.upper(),
             slipGrade=slip and slip.upper(), slipRating=slip and slip.upper(), nrc=nrc,
             thickness=thickness and thickness + " mm", packSizeM2=float(pack) if pack and 0 < Decimal(pack) <= 1000000 else None).items() if v is not None}


def mark_fields(c, state, basis):
    for key in FIELDS:
        if key != "color" and c.get(key) not in (None, "", PENDING, "unknown", "待核", "—"):
            c["provenance"][key] = evidence(state, basis)


def floor_candidates(study):
    board = study["source"]
    native = {m["id"]: m for m in board["materials"]}
    quotes = {q["material_id"]: q for q in board["quotes"]}
    for i, (name, price, color, image) in enumerate(TRIAL_TILES, 1):
        mid = f"poc-tile-{i:02}"
        m = native.get(mid, {})
        if m:
            rule = poc_spatial.floor_rule(board, m, quotes.get(mid))
            price = rule["unitPrice"] if rule["priceUnit"] == "m2" else None
        slip = "R11" if i == 4 else "R10"
        c = card(mid, "floor", m.get("name", name), "study_mock", sku=m.get("sku") or f"M-{i:02}",
                 brand="本地试算样例", materialType="哑光瓷砖", color=m.get("color", color),
                 imageUrl=m.get("image_url") or (f"/assets/materials/{image}" if image else None),
                 spec=m.get("spec") or "600 × 600 mm", thickness="9.5 mm", packSizeM2=1.44, packUnit="箱",
                 slipGrade=slip, slipRating=slip, fireRating="A 级（模拟基准）", fireClass="A",
                 fireEvidence="category_baseline", slipEvidence="category_baseline",
                 unitPrice=float(price) if price is not None else None, priceBasis="示例参考价" if price is not None else "待补价",
                 notes="模拟候选，性能未核验", wearAndJoint="试算参考，性能须现场封样核验。")
        mark_fields(c, "pending", "本地试算基准")
        yield c
    for key, selection in study.get("selections", {}).items():
        if key in study.get("pool_materials", {}):
            continue
        m = selection["material"]
        rule = poc_spatial.floor_rule(board, m, selection["quote"])
        price = rule["unitPrice"] if rule["priceUnit"] == "m2" else None
        fields = specs(m.get("spec") or "")
        fields["spec"] = m.get("spec") or PENDING
        fields["packSizeM2"] = float(rule["pack"]) if rule["pack"] else fields.get("packSizeM2")
        c = card(key, "floor", m["name"], "study_frozen", sku=m.get("sku") or key, brand="工作台冻结快照",
                 materialType=m["category"],
                 packUnit=rule["packUnit"], unitPrice=float(price) if price is not None else None,
                 priceBasis="冻结试算" if price is not None else "待补价", **fields)
        yield c


def catalog_candidates(surface, study):
    board = study["source"]
    data = poc_catalog.load_catalog()
    for row in poc_catalog.catalog_rows(data):
        if surface not in row["uses"]:
            continue
        family = row["family"]
        sources = [{"title": s["title"], "url": s["url"], "kind": "官方手册 PDF" if s["url"].lower().endswith(".pdf") else "公开参考"} for s in row["sources"]]
        facts = {f["metric"]: f'{f["value"]} {f.get("unit", "")}'.strip() for f in row["facts"]}
        raw_facts = {f["metric"]: f for f in row["facts"]}
        fields = specs(" ".join([row["name"], row.get("spec", ""), *facts.values()]))
        fire_fact = raw_facts.get("燃烧性能")
        if fire_fact:
            fields["fireRating"] = facts["燃烧性能"]
            if fire_fact.get("reviewState") == "verified" and fire_fact.get("standardEdition"):
                fields["fireEvidence"] = "cited"
                fields["fireStandard"] = fire_fact.get("standardEdition")
                fields["fireCite"] = f'{fire_fact["standardEdition"]} {fire_fact["value"]}'
            else:
                fields["fireEvidence"] = "unverified"
                fields["fireCite"] = f'{fire_fact["value"]} · {fire_fact.get("note") or "标准版次/检测报告待核"}'
        if "厚度" in facts:
            fields["thickness"] = facts["厚度"]
        price = next((q["unitPrice"] for q in row["quotes"] if poc_catalog.quote_eligible(
            q, as_of=board["as_of"], region=board["region"]) and row["appearances"][0]["id"] in q.get("appearanceIds", [])), None)
        fields["spec"] = row.get("spec") or fields.get("spec", PENDING)
        fields["coverage"] = facts.get("理论涂布率") or fields.get("coverage")
        pdf_src = next((s for s in sources if s["url"].lower().endswith(".pdf")), None)
        finishes = FAMILY_FINISHES.get(family["id"], [])
        c = card(f'pub-{surface}-{row["id"]}', surface, row["name"], "official_catalog",
                 sku=row["id"], brand=family["manufacturer"], materialType=row["material"],
                 sources=sources, sourceUrl=sources[0]["url"] if sources else None,
                 brochureUrl=pdf_src["url"] if pdf_src else None,
                 brochureTitle=pdf_src["title"] if pdf_src else None,
                 finishes=finishes,
                 color=finishes[0]["color"] if finishes else "#8E9094",
                 notes=row.get("notes", ""), familyName=family["name"], **fields)
        if row.get("packSize") and row.get("packEvidenceSourceId") and row["unit"] == "m2":
            c.update(packSizeM2=float(row["packSize"]), packUnit=row.get("packUnit") or "箱")
        if price is not None:
            c.update(unitPrice=float(price), priceBasis="公开参考")
        c["wearAndJoint"] = c["notes"] or "公开参考 · 项目适用性待核。"
        mark_fields(c, "researched", c["sourceUrl"] or "公开目录快照")
        if c.get("fireEvidence") == "unverified":
            c["provenance"]["fireRating"] = evidence("pending", c.get("fireCite") or "标准版次待核")
        yield c

    if surface in ("wall", "floor"):
        # Published configuration used as a comparable sample when the photo only identifies a family.
        url = ("https://www.johnson-tiles.com/media/filer_public/6d/42/6d425383-24b1-4b73-b680-5408e8a1fbf6/"
               "terrazzo_-_range_overview_bookletdownload_2021.pdf")
        for sku, size, pack, slip, finish in (
                ("TRZ01T", "600×600", 1.08, "R12", "颗粒面"),
                ("TRZ01N", "600×1200", 1.44, "R10", "自然面")):
            configuration = f"{sku}-{size.replace('×', 'x')}"
            c = card(f"pub-{surface}-{configuration.lower()}", surface, f"Terrazzo Light Stone · {size}", "official_catalog",
                     identityTerms=[configuration],
                     sku=sku, brand="Johnson Tiles", materialType="浅灰水磨石感瓷砖",
                     spec=size + " mm", thickness="9.2 mm", packSizeM2=pack, packUnit="箱",
                     slipGrade=slip, slipRating=slip, slipEvidence="cited", slipCite=f"DIN 51130 {slip} · 技术手册 pp.4-5",
                     fireRating="A1fl (EN 13501-1)", fireEvidence="cited",
                     fireStandard="EN 13501-1", fireCite="EN 13501-1 A1fl · Johnson Tiles 技术手册 pp.4-5", fireCiteUrl=url,
                     brochureUrl=url, brochureTitle="Johnson Tiles · Terrazzo 技术手册 PDF",
                     finishes=FAMILY_FINISHES["johnson-terrazzo"], color="#C4C2BC",
                     notes=finish + " · 适用室内地面或墙面",
                     sourceUrl=url, sources=[{"title":"Johnson Tiles · Terrazzo 技术手册 pp. 4–5", "url":url, "kind":"官方手册 PDF"}])
            mark_fields(c, "researched", url)
            yield c
    if surface == "floor":
        yield from floor_candidates(study)
        yield from load_pdf_knowledge(surface)
        yield from load_domestic_knowledge(surface)
        yield from load_open_knowledge(surface)
        return
    library = poc_spatial.catalog()
    for item in library[surface]:
        if item.get("category") == "none":
            continue
        url = item.get("sourceUrl")
        fields = specs(item["spec"] + " " + item["fireRating"])
        pack = item.get("packSizeM2")
        if surface == "ceiling":
            pack = float(Decimal(library["modules"][item["moduleSizes"][0]]["areaM2"]) * item["panelsPerPack"])
            fields["moduleSizes"] = item["moduleSizes"]
        fields["spec"] = item["spec"]
        c = card(item["id"], surface, item["name"], "wall_library", brand="通用构造项",
                 sku=item["code"], materialType=item.get("category", "吊顶板"),
                 priceBasis="示例参考价" if item["unitPrice"] is not None else "待补价",
                 unitPrice=item["unitPrice"], color=item["color"], packUnit=item.get("packUnit", "箱"),
                 sources=[{"title":item["name"], "kind":"公开参考", "url":url}] if url else [],
                 sourceUrl=url, **fields)
        c.update(fireRating=item["fireRating"], thickness=item["thickness"], packSizeM2=pack,
                 nrc=item.get("nrc", c["nrc"]), wearAndJoint=item.get("note", item["spec"]))
        mark_fields(c, "pending", "本地构造库示例")
        if url:
            c["provenance"]["sourceUrl"] = evidence("researched", url)
        yield c
    yield from load_pdf_knowledge(surface)
    yield from load_domestic_knowledge(surface)
    yield from load_open_knowledge(surface)


def _parse_constraints(query):
    brief = query.brief.casefold()
    budget = match(r"(\d+(?:\.\d+)?)\s*元(?:以内|以下|内)", brief)
    ceiling = query.max_price if query.max_price is not None else Decimal(budget) if budget else None
    hint = specs(query.brief)
    fire = query.fire_class or hint.get("fireClass")
    slip = query.slip_grade or hint.get("slipGrade")
    nrc = query.min_nrc if query.min_nrc is not None else Decimal(hint["nrc"]) if "nrc" in hint else None
    dimension_pair = r"(\d+)\s*[×x]\s*(\d+)"
    size = re.search(dimension_pair, brief)
    dims = size.group() if size else None
    # Slash-separated finishes in a brief are alternatives. Other attributes accumulate.
    looks = [words for prompt, words in (
        (r"微水泥|石材感", ("水泥", "石材", "石感")),
        (r"颗粒", ("颗粒",)), (r"浅暖灰", ("浅暖灰",)), (r"浅灰", ("浅灰",)),
        (r"哑光", ("哑光",)), (r"防滑", ("防滑",)),
        (r"铝扣板|金属扣板", ("铝", "金属", "aluminium", "aluminum")),
    ) if re.search(prompt, brief)]
    constrained = any(v is not None for v in (ceiling, fire, slip, nrc, dims)) or bool(looks)
    return dict(brief=brief, ceiling=ceiling, fire=fire, slip=slip, nrc=nrc,
                dimension_pair=dimension_pair, size=size, dims=dims, looks=looks, constrained=constrained)


def evaluate_card_gaps(c, parsed_constraints, hay=None):
    """Evaluate technical & budget gaps for a single candidate card."""
    if hay is None:
        aliases = brand_aliases_for(c.get("brand"))
        hay = " ".join([
            *(str(c.get(k, "")) for k in ("name", "brand", "spec", "materialType", "sku", "notes", "familyName")),
            *aliases,
        ]).casefold()
        if c["slipGrade"] not in ("unknown", "na"):
            hay += " 防滑"
    gaps = []
    fire = parsed_constraints["fire"]
    slip = parsed_constraints["slip"]
    nrc = parsed_constraints["nrc"]
    size = parsed_constraints["size"]
    dims = parsed_constraints["dims"]
    ceiling = parsed_constraints["ceiling"]
    # ASTM E84 / UL 723 Class A measures surface flame spread (Section 4.3.3), NOT GB 8624 / EN 13501 non-combustibility!
    fire_std_hay = f"{c.get('fireStandard') or ''} {c.get('fireRating') or ''}"
    is_e84_only = bool(re.search(r"ASTM\s*E\s*84|UL\s*723|NFPA\s*255", fire_std_hay, re.I)) and not bool(
        re.search(r"GB\s*8624|EN\s*13501", fire_std_hay, re.I)
    )
    eff_fire_class = "unknown" if is_e84_only else c.get("fireClass")
    if fire and eff_fire_class not in (("A",) if fire == "A" else ("A", "B1")):
        gaps.append(f"{fire}级防火")
    card_slip = c.get("slipGrade") or "unknown"
    if slip and (card_slip in ("unknown", "na") or not str(card_slip).startswith("R") or int(str(card_slip)[1:]) < int(slip[1:])):
        gaps.append(slip)
    has_nrc_conflict = any(
        isinstance(cf, dict) and cf.get("field") == "nrc"
        for cf in (c.get("evidenceConflicts") or [])
    )
    card_nrc = None if has_nrc_conflict else c.get("nrc")
    if nrc is not None and (card_nrc is None or Decimal(str(card_nrc)) < nrc):
        gaps.append(f"NRC ≥ {nrc}")
    if size:
        dimensions = " ".join([c["spec"], *c.get("moduleSizes", [])]).casefold()
        if not any(sorted(pair) == sorted(size.groups()) for pair in re.findall(parsed_constraints["dimension_pair"], dimensions)):
            gaps.append(dims)
    for words in parsed_constraints["looks"]:
        if not any(word in hay for word in words):
            gaps.append("/".join(words))
    price = c["unitPrice"]
    over = ceiling is not None and price is not None and Decimal(str(price)) > ceiling
    if over:
        gaps.append("超预算")
    tier = 2 if gaps else 1 if parsed_constraints["constrained"] and price is None else 0
    return tier, gaps, over


_SCENES = (
    ("后厨|厨房|餐饮湿区|食堂操作间", "scene", "餐饮后厨", "防滑 颗粒 瓷砖 同质 耐污"),
    ("卫生间|淋浴|洗手间|(?<!餐饮)湿区", "scene", "卫浴湿区", "防滑 耐水 瓷砖 石材"),
    ("展厅|美术馆|艺术馆|博物馆|大堂", "scene", "展厅公区", "微水泥 水磨石 岩板 大理石 无机 吸声"),
    ("办公|会议室|报告厅|教室|图书馆|录音|影音|降噪|吸音", "scene", "声学办公/公建", "吸音 吸声 矿棉 岩棉 木丝 地毯"),
    ("医院|医疗|病房|诊室|洁净|康养|养老", "scene", "医疗康养", "同质 PVC 亚麻 抗菌 洁净 防滑"),
    ("酒店|客房|侘寂|原木|温润|暖木|胡桃|橡木", "look", "温润木感/侘寂", "木 橡 胡桃 微水泥 亚麻 暖"),
)


def parse_designer_intent(brief: str, surface: str) -> dict:
    chips, terms = [], []
    labels = set()
    for pattern, kind, label, words in _SCENES:
        if re.search(pattern, brief):
            labels.add(label)
            chips.append(dict(kind=kind, label=label, detail="优先考虑" + "、".join(words.split())))
            terms.extend(words.split())
    tier = None
    for key, label, pattern in (("economy", "经济型", "经济|平价|低预算|实惠|省钱"),
                                ("mid", "中档", "中档|中端|适中"), ("premium", "高档", "高档|高端|奢华|豪华")):
        if re.search(pattern, brief):
            tier = key
            chips.append(dict(kind="budget", label=label, detail="预算偏好"))
            break
    return dict(chips=chips, boostTerms=list(dict.fromkeys(terms)), budgetTier=tier,
                preferFire="A" if "展厅公区" in labels else None,
                preferSlip="R11" if "餐饮后厨" in labels else "R10" if "卫浴湿区" in labels else None,
                preferNrc=Decimal(".65") if "声学办公/公建" in labels and surface in {"wall", "ceiling"} else None)


def ranked(query, study, *, extra_candidates=None, strict_text_only=False, db_path: Path | None = None, workspace="poc"):
    intent = parse_designer_intent(query.brief, query.surface)
    pc = _parse_constraints(query)
    brief = pc["brief"]
    parsed_entity = parse_brief(query.brief)
    target_brand = parsed_entity.brand
    terms = re.findall(r"[a-z0-9]+|[\u3400-\u9fff]+", brief)
    residual_terms = re.findall(r"[a-z0-9]+|[\u3400-\u9fff]+", parsed_entity.residual.casefold()) if target_brand else terms
    constrained = pc["constrained"]
    candidates = {c["id"]: c for c in catalog_candidates(query.surface, study)}
    if extra_candidates:
        for extra in extra_candidates:
            if extra.get("domain") == query.surface and extra["id"] not in candidates:
                candidates[extra["id"]] = dict(extra)
    for mid, pooled in study.get("pool_materials", {}).items():
        if pooled["domain"] == query.surface:
            copy_card = dict(pooled)
            if copy_card.get("slipGrade") is None:
                copy_card["slipGrade"] = "unknown"
            if copy_card.get("nrc") is not None and not isinstance(copy_card["nrc"], str):
                copy_card["nrc"] = format(Decimal(str(copy_card["nrc"])).normalize(), "f")
            candidates[mid] = copy_card
    bigrams = [term[i:i+2] for term in re.findall(r"[\u3400-\u9fff]+", brief) for i in range(len(term) - 1)]
    ranked_items = []
    for c in candidates.values():
        card_brand = lookup_brand_by_name(c.get("brand"))
        aliases = brand_aliases_for(c.get("brand"))
        hay = " ".join([
            *(str(c.get(k, "")) for k in ("name", "brand", "spec", "materialType", "sku", "notes", "familyName")),
            *aliases,
        ]).casefold()
        if c["slipGrade"] not in ("unknown", "na"):
            hay += " 防滑"
        brand_hit = bool(target_brand and card_brand and card_brand.id == target_brand.id)
        score = sum(len(t) for t in terms if t in hay)
        score += sum(1 for pair in bigrams if pair in hay)
        if intent["boostTerms"] and not target_brand and not strict_text_only:
            affinity = sum(1 for term in intent["boostTerms"] if term.casefold() in hay)
            if affinity:
                score += affinity
                if intent["preferSlip"] and str(c.get("slipGrade")) in ("R10", "R11", "R12") and c["slipGrade"] >= intent["preferSlip"]:
                    score += 4
                if intent["preferFire"] and c.get("fireClass") == intent["preferFire"]:
                    score += 4
                if intent["preferNrc"] and c.get("nrc") and Decimal(str(c["nrc"])) >= intent["preferNrc"]:
                    score += 4
        if brand_hit:
            score += 20
            score += sum(len(t) for t in residual_terms if t in hay)
        if strict_text_only and terms and not score:
            continue
        if not constrained and terms and not score:
            continue
        tier, gaps, over = evaluate_card_gaps(c, pc, hay=hay)
        c["matchTier"] = ("exact", "quote", "alternative")[tier]
        c["matchGaps"] = gaps
        budget_rank = (2 if over else 1 if c["unitPrice"] is None else 0) if pc["ceiling"] is not None else 0
        brand_miss = 0 if (not target_brand or brand_hit) else 1
        tier_tie = 0.0
        if intent["budgetTier"] and pc["ceiling"] is None and not strict_text_only:
            attach_price_anchor(c, db_path=db_path, workspace=workspace)
            anc_val = float(c["priceAnchor"]["anchorM2"])
            tier_tie = anc_val if intent["budgetTier"] == "economy" else (-anc_val if intent["budgetTier"] == "premium" else abs(anc_val - 160.0))
        ranked_items.append(((brand_miss, tier, len(gaps), budget_rank, pc["dims"] in gaps, -score, tier_tie), c))
    ranked_items.sort(key=lambda entry: entry[0])
    def anchored(items):
        return [attach_price_anchor(c, db_path=db_path, workspace=workspace) for c in items]

    if strict_text_only:
        return anchored([c for _, c in ranked_items[:query.limit]])
    exact = [c for key, c in ranked_items if key[1] == 0]
    # Preserve all strict matches. Widen only enough to make a useful comparison.
    if len(exact) >= 3 or not constrained:
        return anchored(exact[:query.limit])
    items = [c for key, c in ranked_items if key[1] < 2]
    alternatives = [c for key, c in ranked_items if key[1] == 2]
    seen = set()
    for c in alternatives:
        reason = tuple(c["matchGaps"])
        if reason not in seen:
            items.append(c)
            seen.add(reason)
    return anchored((items + [c for c in alternatives if c not in items])[:min(3, query.limit)])


def cross_surface_hits(query, study, *, extra_by_surface=None):
    """Detect local matches on the other two surfaces so users aren't dead-ended by surface scope."""
    if not query.brief.strip():
        return []
    hits = []
    for surface in ("floor", "wall", "ceiling"):
        if surface == query.surface:
            continue
        probe = query.model_copy(update={"surface": surface, "limit": 24})
        extras = (extra_by_surface or {}).get(surface)
        matched = ranked(probe, study, extra_candidates=extras, strict_text_only=True)
        if matched:
            hits.append({
                "surface": surface,
                "label": SURFACE_LABELS[surface],
                "count": len(matched),
                "sampleNames": [m["name"] for m in matched[:3]],
            })
    return hits


def detect_brand_info(brief, study, *, extra_by_surface=None):
    """Return canonical manufacturer metadata if the brief names a registered brand."""
    parsed = parse_brief(brief)
    if not parsed.brand:
        return None
    brand = parsed.brand
    in_local = False
    for surface in ("floor", "wall", "ceiling"):
        for c in catalog_candidates(surface, study):
            matched = lookup_brand_by_name(c.get("brand"))
            if matched and matched.id == brand.id:
                in_local = True
                break
        if in_local:
            break
    if not in_local and extra_by_surface:
        for items in extra_by_surface.values():
            if any((lookup_brand_by_name(c.get("brand")) or None) == brand for c in items):
                in_local = True
                break
    return brand.to_public(in_local_catalog=in_local)


def live_sources(c):
    """Look up the highest-ranked product. Related links never establish technical ratings."""
    tavily, llm = os.getenv("TAVILY_API_KEY"), os.getenv("OPENAI_API_KEY")
    if not (tavily or llm):
        return []
    query = f'{c["brand"]} {c["name"]} {c["sku"]} official product technical datasheet'
    try:
        if tavily:
            response = httpx.post("https://api.tavily.com/search", headers={"Authorization": "Bearer " + tavily},
                                  json={"query": query, "max_results": 3}, timeout=LIVE_SOURCE_TIMEOUT)
            rows = response.raise_for_status().json()["results"]
        else:
            response = httpx.post("https://api.openai.com/v1/responses", headers={"Authorization": "Bearer " + llm},
                json={"model": os.getenv("AURORA_SEARCH_MODEL", "gpt-4.1-mini"), "tools": [{"type":"web_search"}],
                      "input": query, "store": False}, timeout=LIVE_SOURCE_TIMEOUT)
            rows = [a for out in response.raise_for_status().json()["output"] for block in out.get("content", [])
                    for a in block.get("annotations", []) if a.get("type") == "url_citation"]
        return [{"title": str(r.get("title") or r["url"])[:300], "url": r["url"], "kind": "联网目录"}
                for r in rows if isinstance(r, dict) and isinstance(r.get("url"), str)
                and urlsplit(r["url"]).scheme in ("http", "https") and urlsplit(r["url"]).hostname][:3]
    except (httpx.HTTPError, ValueError, TypeError, KeyError):
        return []


def _norm_material_m2(pa: dict) -> float:
    amount = pa["anchorM2"]
    if pa["scope"] == "with_subframe":
        return max(amount * .55, amount - pa.get("subframeOffsetM2", 25))
    if pa["scope"] == "installed":
        return max(0, amount - pa.get("includedInstallM2", pa.get("installAddonM2", 45)))
    return amount


_LOOKS = {
    "木纹": r"木纹|木皮|木饰面|实木|强化木|竹地板|实竹|竹木|白橡|胡桃|刨花板|eurodekor|\bwood\b",
    "石材与水泥": r"大理石|岩板|瓷砖|陶瓷|地砖|水磨石|微水泥|石英石|stone|tile",
    "弹性与织物": r"pvc|亚麻|地毯|橡胶|carpet",
    "吸声板": r"吸音|吸声|矿棉|岩棉|木丝|穿孔|acoustic",
    "平整涂饰": r"涂料|乳胶漆|石膏板|硅酸钙|paint",
    "金属": r"铝|金属|metal",
}


def _looks(c):
    desc = " ".join(str(c.get(k) or "") for k in ("materialType", "name", "familyName"))
    return {key for key, pat in _LOOKS.items() if re.search(pat, desc, re.I)}


def _grains(c):
    return {f["grain"] for f in c.get("finishes") or [] if f.get("grain") not in (None, "", "unknown")}


def _performance(c, field):
    if any(cf.get("field") == field for cf in c.get("evidenceConflicts") or []):
        return None
    if field == "fireClass":
        if c.get("fireEvidence") in ("unknown", "unverified", "category_baseline") or re.search(
                r"ASTM\s*E\s*84|UL\s*723", str(c.get("fireStandard") or ""), re.I):
            return None
        return {"A": 2, "B1": 1}.get(c.get(field))
    if field == "slipGrade":
        if c.get("slipEvidence") in ("unknown", "unverified", "category_baseline"):
            return None
        return {f"R{i}": i for i in range(9, 13)}.get(c.get(field))
    try:
        return float(c[field])
    except (ValueError, TypeError, KeyError):
        return None


def _safety(target, candidate):
    checks, notes = [], []
    for field, label in (("fireClass", "防火等级"), ("slipGrade", "防滑等级"), ("nrc", "吸声性能")):
        needed = _performance(target, field)
        if needed is None:
            continue
        actual = _performance(candidate, field)
        state = "verify" if actual is None else "downgrade" if actual < needed else "kept"
        checks.append(state)
        if state != "kept":
            notes.append(label + ("待核" if state == "verify" else "低于目标"))
    if not checks:
        return "verify", "目标性能待核"
    return ("downgrade" if "downgrade" in checks else "verify" if notes else "kept",
            "、".join(notes) or "已知性能相当或更高")


def find_substitutes(target_card: dict, candidates: Iterable[dict], *, max_ratio: float = .80, limit: int = 6,
                     db_path: Path | None = None, workspace: str = "poc") -> dict:
    def resolved(card):
        copy = dict(card)
        if db_path is not None or not copy.get("priceAnchor"):
            attach_price_anchor(copy, db_path=db_path, workspace=workspace)
        return copy

    target = resolved(target_card)
    pa = target["priceAnchor"]
    price = _norm_material_m2(pa)
    surface = target.get("domain") or target.get("surface")
    looks, grains = _looks(target), _grains(target)
    strict, relaxed = [], []
    seen = {target.get("id")}
    for card in candidates:
        if card.get("id") in seen or (card.get("domain") or card.get("surface")) != surface:
            continue
        seen.add(card.get("id"))
        cand = resolved(card)
        other = cand["priceAnchor"]
        common = looks & _looks(cand)
        if not common and not grains & _grains(cand):
            continue
        comparable = _norm_material_m2(other)
        if not 0 < comparable < price or comparable > max(.95, max_ratio) * price:
            continue
        saving = price - comparable
        parity, note = _safety(target, cand)
        similar = "、".join(sorted(common)) or "饰面纹理"
        same_scope = pa["scope"] == other["scope"]
        strict_match = comparable <= max_ratio * price
        scope_names = {"material_only": "主材", "with_subframe": "含龙骨", "installed": "含安装"}
        cand["substituteMeta"] = dict(savingPerM2=round(saving, 1), savingPct=round(saving / price * 100, 1),
            scopeComparable=same_scope, scopeNote=None if same_scope else
            f"已按主材口径折算对比（{scope_names[pa['scope']]}与{scope_names[other['scope']]}）",
            safetyParity=parity, tradeoffNote=("" if strict_match else "同档备选 · ") +
            f"{similar}质感相近（{cand.get('materialType') or cand['name']}），主材约省 ¥{saving:.0f}/m²；{note}")
        key = (not bool(common), {"kept": 0, "verify": 1, "downgrade": 2}[parity], -saving, cand["id"])
        (strict if strict_match else relaxed).append((key, cand))
    chosen = strict if len(strict) >= 2 else strict + relaxed
    return dict(target=target, targetNormM2=round(price, 1), items=[c for _, c in sorted(chosen)[:limit]])

