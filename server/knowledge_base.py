"""Unified open & PDF/official-verified architectural material knowledge base (4-node EN 15804 EPD + bSDD + Official PDFs + CN Official Direct)."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from datetime import date
import hashlib
import json
import math
import os
from pathlib import Path
import re
from threading import Lock
from typing import Any

import httpx

ROOT = Path(__file__).resolve().parent.parent
RESOURCES = ROOT / "resources"
OPEN_KB_PATH = RESOURCES / "open-knowledge-oekobaudat-v1.json"
PDF_KB_PATH = RESOURCES / "verified-pdf-knowledge-v1.json"
DOMESTIC_KB_PATH = RESOURCES / "domestic-official-knowledge-v1.json"
GOV_INFO_KB_PATH = RESOURCES / "gov-info-prices-gz-v1.json"
FREE_TEXTURES_PATH = RESOURCES / "free-pbr-textures-v1.json"

PENDING = "待补充"
OEKOBAUDAT_API = "https://oekobaudat.de/OEKOBAU.DAT/resource/processes"
OEKOBAUDAT_VIEWER = "https://oekobaudat.de/OEKOBAU.DAT/datasetdetail/process.xhtml"
BSDD_API = "https://api.bsdd.buildingsmart.org/api"

# 4 zero-auth EN 15804 soda4LCA / ILCD+EPD open nodes (50,000+ free datasets, identical JSON REST protocol)
EPD_NODES: dict[str, dict[str, str]] = {
    "oekobaudat": {
        "id": "oekobaudat",
        "label": "ÖKOBAUDAT 德国联邦 EPD",
        "short": "OBD",
        "api": "https://oekobaudat.de/OEKOBAU.DAT/resource/processes",
        "viewer": "https://oekobaudat.de/OEKOBAU.DAT/datasetdetail/process.xhtml",
    },
    "environdec": {
        "id": "environdec",
        "label": "Environdec 国际 EPD",
        "short": "ENV",
        "api": "https://data.environdec.com/resource/processes",
        "viewer": "https://data.environdec.com/datasetdetail/process.xhtml",
    },
    "ibu": {
        "id": "ibu",
        "label": "IBU 德国建材 EPD",
        "short": "IBU",
        "api": "https://ibudata.lca-data.com/resource/processes",
        "viewer": "https://ibudata.lca-data.com/datasetdetail/process.xhtml",
    },
    "epdnorway": {
        "id": "epdnorway",
        "label": "EPD Norway 北欧 EPD",
        "short": "NOR",
        "api": "https://epdnorway.lca-data.com/resource/processes",
        "viewer": "https://epdnorway.lca-data.com/datasetdetail/process.xhtml",
    },
}

# Verified buildingSMART Data Dictionary (IFC 4.3) canonical property URIs
BSDD_PROPERTIES: dict[str, dict[str, str]] = {
    "fireRating": {
        "name": "FireRating",
        "uri": "https://identifier.buildingsmart.org/uri/buildingsmart/ifc/4.3/prop/FireRating",
        "dictionary": "IFC 4.3",
    },
    "acousticRating": {
        "name": "AcousticRating",
        "uri": "https://identifier.buildingsmart.org/uri/buildingsmart/ifc/4.3/prop/AcousticRating",
        "dictionary": "IFC 4.3",
    },
    "combustible": {
        "name": "Combustible",
        "uri": "https://identifier.buildingsmart.org/uri/buildingsmart/ifc/4.3/prop/Combustible",
        "dictionary": "IFC 4.3",
    },
    "surfaceSpreadOfFlame": {
        "name": "SurfaceSpreadOfFlame",
        "uri": "https://identifier.buildingsmart.org/uri/buildingsmart/ifc/4.3/prop/SurfaceSpreadOfFlame",
        "dictionary": "IFC 4.3",
    },
    "thermalTransmittance": {
        "name": "ThermalTransmittance",
        "uri": "https://identifier.buildingsmart.org/uri/buildingsmart/ifc/4.3/prop/ThermalTransmittance",
        "dictionary": "IFC 4.3",
    },
}

_CACHE_LOCK = Lock()
_FILE_CACHE: dict[str, tuple[tuple[int, int], list[dict[str, Any]]]] = {}


def _load_json_items(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    st = path.stat()
    sig = (st.st_mtime_ns, st.st_size)
    key = str(path)
    with _CACHE_LOCK:
        hit = _FILE_CACHE.get(key)
        if hit and hit[0] == sig:
            return hit[1]
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        items = raw.get("items", []) if isinstance(raw, dict) else raw
        clean = [item for item in items if isinstance(item, dict) and item.get("id") and item.get("domain")]
    except (OSError, ValueError):
        clean = []
    with _CACHE_LOCK:
        _FILE_CACHE[key] = (sig, clean)
    return clean


def load_pdf_knowledge(surface: str | None = None) -> list[dict[str, Any]]:
    items = _load_json_items(PDF_KB_PATH)
    if surface is None:
        return [deepcopy(i) for i in items]
    return [deepcopy(i) for i in items if i.get("domain") == surface]


def load_domestic_knowledge(surface: str | None = None) -> list[dict[str, Any]]:
    items = _load_json_items(DOMESTIC_KB_PATH)
    if surface is None:
        return [deepcopy(i) for i in items]
    return [deepcopy(i) for i in items if i.get("domain") == surface]


def load_open_knowledge(surface: str | None = None) -> list[dict[str, Any]]:
    items = _load_json_items(OPEN_KB_PATH)
    if surface is None:
        return [deepcopy(i) for i in items]
    return [deepcopy(i) for i in items if i.get("domain") == surface]


def _load_generic_list(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    st = path.stat()
    sig = (st.st_mtime_ns, st.st_size)
    key = f"raw:{path}"
    with _CACHE_LOCK:
        hit = _FILE_CACHE.get(key)
        if hit and hit[0] == sig:
            return hit[1]
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        items = raw.get("items", []) if isinstance(raw, dict) else raw
        clean = [item for item in items if isinstance(item, dict) and item.get("id")]
    except (OSError, ValueError):
        clean = []
    with _CACHE_LOCK:
        _FILE_CACHE[key] = (sig, clean)
    return clean


def load_gov_info_prices(surface: str | None = None, q: str = "") -> list[dict[str, Any]]:
    items = _load_generic_list(GOV_INFO_KB_PATH)
    needle = (q or "").strip().casefold()
    out: list[dict[str, Any]] = []
    for item in items:
        if surface and item.get("surface") != surface:
            continue
        if needle:
            hay = f"{item.get('name', '')} {item.get('spec', '')} {item.get('code', '')} {item.get('region', '')}".casefold()
            if needle not in hay:
                continue
        out.append(deepcopy(item))
    return out


def load_free_textures(surface: str | None = None, q: str = "") -> list[dict[str, Any]]:
    items = _load_generic_list(FREE_TEXTURES_PATH)
    needle = (q or "").strip().casefold()
    out: list[dict[str, Any]] = []
    for item in items:
        if surface and item.get("surface") != surface:
            continue
        if needle:
            tags_txt = " ".join(str(t) for t in item.get("tags") or [])
            hay = f"{item.get('name', '')} {item.get('categoryZh', '')} {item.get('assetId', '')} {tags_txt}".casefold()
            if needle not in hay:
                continue
        out.append(deepcopy(item))
    return out


def knowledge_base_stats() -> dict[str, Any]:
    pdf_items = _load_json_items(PDF_KB_PATH)
    domestic_items = _load_json_items(DOMESTIC_KB_PATH)
    open_items = _load_json_items(OPEN_KB_PATH)
    gov_items = _load_generic_list(GOV_INFO_KB_PATH)
    tex_items = _load_generic_list(FREE_TEXTURES_PATH)

    def summarize(items: list[dict[str, Any]]) -> dict[str, Any]:
        by_surface = {"floor": 0, "wall": 0, "ceiling": 0}
        by_node: dict[str, int] = {}
        brands: set[str] = set()
        cited_fire = 0
        cited_slip = 0
        with_brochure = 0
        with_epd = 0
        with_price_quote = 0
        for item in items:
            d = item.get("domain")
            if d in by_surface:
                by_surface[d] += 1
            if item.get("brand"):
                brands.add(str(item["brand"]))
            if item.get("fireEvidence") == "cited":
                cited_fire += 1
            if item.get("slipEvidence") == "cited":
                cited_slip += 1
            if item.get("brochureUrl"):
                with_brochure += 1
            if item.get("epdGwpA1A3") is not None:
                with_epd += 1
            if item.get("priceQuotes"):
                with_price_quote += 1
            node = item.get("epdNode")
            if node:
                by_node[str(node)] = by_node.get(str(node), 0) + 1
        out = {
            "total": len(items),
            "bySurface": by_surface,
            "brandCount": len(brands),
            "citedFireCount": cited_fire,
            "citedSlipCount": cited_slip,
            "withBrochureCount": with_brochure,
            "withEpdCount": with_epd,
            "withPriceQuoteCount": with_price_quote,
        }
        if by_node:
            out["byNode"] = by_node
        return out

    open_summary = summarize(open_items)
    if OPEN_KB_PATH.is_file():
        try:
            open_raw = json.loads(OPEN_KB_PATH.read_text(encoding="utf-8"))
            if isinstance(open_raw, dict) and isinstance(open_raw.get("nodeDiagnostics"), dict):
                open_summary["nodeDiagnostics"] = open_raw["nodeDiagnostics"]
        except (OSError, ValueError):
            pass
    return {
        "pdfKnowledge": summarize(pdf_items),
        "domesticOfficial": summarize(domestic_items),
        "openKnowledge": open_summary,
        "govInfoPrices": {
            "total": len(gov_items),
            "region": "广州",
            "issue": gov_items[0].get("quotedOn") if gov_items else None,
        },
        "freeTextures": {
            "total": len(tex_items),
            "provider": "ambientCG CC0",
        },
        "epdNodes": {k: {"id": v["id"], "label": v["label"]} for k, v in EPD_NODES.items()},
        "bsddProperties": BSDD_PROPERTIES,
    }


def _pick_lang(entries: Any, preferred: tuple[str, ...] = ("en", "de")) -> str:
    if isinstance(entries, str):
        return entries.strip()
    if not isinstance(entries, list):
        return ""
    for lang in preferred:
        for item in entries:
            if isinstance(item, dict) and item.get("lang") == lang and item.get("value"):
                return str(item["value"]).strip()
    for item in entries:
        if isinstance(item, dict) and item.get("value"):
            return str(item["value"]).strip()
    return ""


def _parse_oekobaudat_detail(
    detail: dict[str, Any],
    *,
    uuid: str,
    surface: str,
    category_zh: str,
    swatch_hex: str,
    grain: str,
    owner_fallback: str = "",
    node_id: str = "oekobaudat",
) -> dict[str, Any] | None:
    """Convert an extended ILCD+EPD (EN 15804) process JSON from any of the 4 open nodes into an Aurora material card."""
    node_cfg = EPD_NODES.get(node_id) or EPD_NODES["oekobaudat"]
    node_label = node_cfg["label"]
    node_short = node_cfg["short"]
    viewer_base = node_cfg["viewer"]

    pi = detail.get("processInformation") or {}
    dsi = pi.get("dataSetInformation") or {}
    name_obj = dsi.get("name") or {}
    base_name = _pick_lang(name_obj.get("baseName"))
    if not base_name or len(base_name) < 3:
        return None

    admin = detail.get("administrativeInformation") or {}
    pub = admin.get("publicationAndOwnership") or {}
    owner_desc = _pick_lang(((pub.get("referenceToOwnershipOfDataSet") or {}).get("shortDescription")))
    brand = owner_fallback or owner_desc or node_label
    # Clean generic agency names into honest generic label
    if re.search(r"bundesministerium|bbsr|thinkstep|sphera|pe international", brand, re.I):
        brand = "ÖKOBAUDAT 欧洲通用基准"

    # Extract declared quantity + unit, grammage (kg/m²), and thickness (mm) from reference flow exchange
    exchanges = (detail.get("exchanges") or {}).get("exchange") or []
    # Strictly require an explicit referenceFlow=True exchange; never fabricate declared quantity from a non-reference exchange!
    ref_ex = next((e for e in exchanges if isinstance(e, dict) and e.get("referenceFlow")), {})
    ref_unit = ""
    declared_qty: float | None = None
    thickness_str = PENDING
    grammage_str = ""
    if isinstance(ref_ex, dict):
        for qk in ("resultingAmount", "meanAmount"):
            qv = ref_ex.get(qk)
            if qv is not None:
                try:
                    qf = float(qv)
                    if math.isfinite(qf) and qf > 0:
                        declared_qty = qf
                        break
                except (ValueError, TypeError):
                    pass
        for fp in ref_ex.get("flowProperties") or []:
            if isinstance(fp, dict) and fp.get("referenceFlowProperty"):
                ref_unit = str(fp.get("referenceUnit") or "").strip()
        for mp in ref_ex.get("materialProperties") or []:
            if not isinstance(mp, dict):
                continue
            mname = str(mp.get("name") or "").casefold()
            mval = str(mp.get("value") or "").strip()
            munit = str(mp.get("unit") or "").strip()
            try:
                num = float(mval)
            except ValueError:
                continue
            if "thickness" in mname and num > 0:
                mm = num * 1000.0 if munit.lower() == "m" else num
                if 0.05 <= mm <= 300:
                    thickness_str = f"{mm:.1f}".rstrip("0").rstrip(".") + " mm"
            elif "grammage" in mname and num > 0:
                grammage_str = f"{num:.1f}".rstrip("0").rstrip(".") + " kg/m²"

    # Extract A1-A3 GWP and divide BEFORE rounding so small declared quantities (e.g. 0.00049 / 0.001 -> 0.49) never underflow to 0.0!
    raw_exact_gwp: float | None = None
    raw_gwp_a1_a3: float | None = None
    gwp_a1_a3: float | None = None
    for lr in (detail.get("LCIAResults") or {}).get("LCIAResult") or []:
        if not isinstance(lr, dict):
            continue
        desc = _pick_lang((lr.get("referenceToLCIAMethodDataSet") or {}).get("shortDescription"))
        if "gwp-total" in desc.casefold() or "global warming potential total" in desc.casefold():
            modules: dict[str, float] = {}
            for entry in (lr.get("other") or {}).get("anies") or []:
                if not isinstance(entry, dict):
                    continue
                mod = re.sub(r"\s+", "", str(entry.get("module") or "").upper())
                if mod in ("A1-A3", "A1", "A2", "A3"):
                    try:
                        val = float(entry["value"])
                        if math.isfinite(val):
                            modules[mod] = val
                    except (ValueError, KeyError, TypeError):
                        pass
            if "A1-A3" in modules:
                raw_exact_gwp = modules["A1-A3"]
                break
            if all(k in modules for k in ("A1", "A2", "A3")):
                raw_exact_gwp = modules["A1"] + modules["A2"] + modules["A3"]
                break
    if raw_exact_gwp is not None:
        raw_gwp_a1_a3 = round(raw_exact_gwp, 6)
        if declared_qty is not None:
            per_unit = raw_exact_gwp / declared_qty
            gwp_a1_a3 = round(per_unit, 4) if (declared_qty != 1.0 or abs(per_unit) < 0.1) else round(per_unit, 2)

    classific = ""
    cl_list = ((dsi.get("classificationInformation") or {}).get("classification") or [])
    if cl_list and isinstance(cl_list[0], dict):
        classes = cl_list[0].get("class") or []
        classific = " / ".join(str(c.get("value") or "") for c in classes if isinstance(c, dict) and c.get("value"))

    viewer_url = f"{viewer_base}?uuid={uuid}" + ("&lang=en" if node_id == "oekobaudat" else "")
    checked_at = date.today().isoformat()
    unit_label = "m²" if ref_unit.lower() in ("qm", "m2", "m^2", "m²") else (ref_unit or "声明单位")

    qty_str = (
        f"{int(declared_qty)}" if declared_qty.is_integer() else f"{declared_qty:g}"
    ) if declared_qty is not None else "未标明"
    note_parts = [f"{node_label} · EN 15804"]
    if gwp_a1_a3 is not None:
        if declared_qty is not None and declared_qty != 1.0:
            note_parts.append(f"隐含碳 A1-A3: {gwp_a1_a3} kg CO₂e/{unit_label}（原声明 {raw_gwp_a1_a3:g} / {qty_str} {unit_label}）")
        else:
            note_parts.append(f"隐含碳 A1-A3: {gwp_a1_a3} kg CO₂e/{unit_label}")
    elif raw_gwp_a1_a3 is not None:
        note_parts.append(f"原声明 A1-A3: {raw_gwp_a1_a3:g} kg CO₂e（缺声明量，未折算单价单位碳排）")
    if grammage_str:
        note_parts.append(f"面密度 {grammage_str}")
    if classific:
        note_parts.append(classific[:80])
    notes = " · ".join(note_parts)

    mid = f"epd-{surface}-{hashlib.sha1(f'{node_id}|{surface}|{uuid}'.encode('utf-8')).hexdigest()[:12]}"
    spec_parts = []
    if thickness_str != PENDING:
        spec_parts.append(f"厚 {thickness_str}")
    if grammage_str:
        spec_parts.append(grammage_str)
    spec_parts.append(f"EN 15804 声明单位 {qty_str} {unit_label}")
    spec_str = " · ".join(spec_parts)

    display_name = f"{category_zh} · {base_name}" if not re.search(r"[\u4e00-\u9fff]", base_name) else base_name
    display_name = display_name[:120]

    provenance = {
        field: {"state": "pending", "basis": PENDING}
        for field in (
            "color", "domain", "spec", "thickness", "packSizeM2", "coverage",
            "fireRating", "slipGrade", "nrc", "unitPrice", "sourceUrl",
        )
    }
    basis = f"{node_label} 官方库"
    provenance["domain"] = {"state": "researched", "basis": basis}
    provenance["spec"] = {"state": "researched", "basis": basis}
    provenance["sourceUrl"] = {"state": "researched", "basis": viewer_url}
    if thickness_str != PENDING:
        provenance["thickness"] = {"state": "researched", "basis": basis}

    return {
        "id": mid,
        "material_id": mid,
        "applyToken": mid,
        "domain": surface,
        "name": display_name,
        "sourceKind": "open_epd",
        "brand": brand[:80],
        "sku": f"{node_short}-{uuid[:8].upper()}",
        "materialType": category_zh,
        "materialComposition": classific[:120] or f"EN 15804 {category_zh}",
        "spec": spec_str,
        "thickness": thickness_str,
        "packSizeM2": None,
        "packUnit": PENDING,
        "unitPrice": None,
        "priceRangeNote": None,
        "priceSourceUrl": None,
        "priceBasis": "待补价",
        "color": swatch_hex,
        "finishes": [
            {
                "id": "fin-1",
                "label": f"{category_zh}基准面",
                "code": uuid[:6].upper(),
                "color": swatch_hex,
                "grain": grain,
                "slipGrade": "unknown",
                "feelNote": f"EPD 基准 · {grammage_str or unit_label}",
            }
        ],
        "brochureUrl": None,
        "brochureTitle": None,
        "sources": [
            {
                "title": f"{node_label} · {base_name[:90]}",
                "url": viewer_url,
                "date": checked_at,
                "kind": "开放 EPD 库",
                "verified": True,
                "isPdf": False,
            }
        ],
        "fireClass": "unknown",
        "slipGrade": "unknown",
        "fireEvidence": "unknown",
        "slipEvidence": "unknown",
        "fireRating": PENDING,
        "fireStandard": None,
        "fireCite": None,
        "fireCiteUrl": None,
        "slipRating": PENDING,
        "slipCite": None,
        "nrc": None,
        "coverage": None,
        "sourceUrl": viewer_url,
        "wearAndJoint": notes,
        "notes": notes,
        "recommendedDetailId": "",
        "epdNode": node_id,
        "epdUuid": uuid,
        "epdGwpA1A3": gwp_a1_a3,
        "epdRawGwpA1A3": raw_gwp_a1_a3,
        "epdDeclaredQty": declared_qty,
        "epdUnit": unit_label,
        "grammage": grammage_str or None,
        "bsddUris": {
            "fireRating": BSDD_PROPERTIES["fireRating"]["uri"],
            "acousticRating": BSDD_PROPERTIES["acousticRating"]["uri"],
        },
        "provenance": provenance,
    }


_LIVE_EPD_SKIP_RE = re.compile(
    r"adhesive|mortar|cement|screed|level+ing|primer|grout|sealant|bitumen|membrane|profile|substructure|stud|screw|fastener"
    r"|stair|glulam|beam|column|precast\s*concrete|concrete\s*element|ready-?mix|aggregate|window|door|curtain\s*wall"
    r"|roof\s*tile|paving\s*block|kerb|pipe|cable|duct|baltoflake|anti-?corros|marine\s*coat|offshore",
    re.I,
)


def _query_single_epd_node(
    node_id: str,
    query: str,
    surface: str,
    *,
    take: int,
    timeout: float,
) -> list[dict[str, Any]]:
    from time import monotonic

    cfg = EPD_NODES.get(node_id)
    if not cfg:
        return []
    api_url = cfg["api"]
    budget = max(0.05, float(timeout))
    deadline = monotonic() + budget
    out: list[dict[str, Any]] = []
    params: dict[str, Any] = {"search": "true", "name": query, "format": "json", "pageSize": max(take * 2, 6)}
    if node_id == "oekobaudat":
        params["lang"] = "en"
    try:
        with httpx.Client(timeout=min(budget, 6.0), follow_redirects=True) as cli:
            res = cli.get(api_url, params=params)
            res.raise_for_status()
            body = res.json()
            rows = body.get("data") if isinstance(body, dict) else None
            if not isinstance(rows, list):
                return []
            for row in rows:
                if len(out) >= take or monotonic() >= deadline:
                    break
                if not isinstance(row, dict):
                    continue
                uuid = row.get("uuid")
                if not isinstance(uuid, str) or not uuid:
                    continue
                raw_name = str(row.get("name") or "")
                if _LIVE_EPD_SKIP_RE.search(raw_name):
                    continue
                det_params = {"format": "json", "view": "extended"}
                if node_id == "oekobaudat":
                    det_params["lang"] = "en"
                try:
                    rem = deadline - monotonic()
                    if rem <= 0.05:
                        break
                    det = cli.get(f"{api_url}/{uuid}", params=det_params, timeout=min(rem, 5.0)).raise_for_status().json()
                except Exception:
                    continue
                if not isinstance(det, dict):
                    continue
                card = _parse_oekobaudat_detail(
                    det,
                    uuid=uuid,
                    surface=surface,
                    category_zh="国际 EPD 面材",
                    swatch_hex="#A8A6A0",
                    grain="matte",
                    owner_fallback=str(row.get("owner") or ""),
                    node_id=node_id,
                )
                if card and card.get("epdUnit") == "m²" and not _LIVE_EPD_SKIP_RE.search(f"{raw_name} {card.get('materialComposition', '')}"):
                    out.append(card)
    except Exception:
        return []
    return out


_EPD_FINISH_TERMS = {
    "parquet": ("实木地板", "木地板"),
    "laminate floor": ("强化地板",),
    "ceramic tile": ("瓷砖", "地砖", "通体砖", "岩板"),
    "wall tile": ("墙砖",),
    "linoleum": ("亚麻油", "亚麻地板"),
    "carpet tile": ("地毯", "方块毯"),
    "rubber floor": ("橡胶",),
    "terrazzo": ("水磨石",),
    "gypsum plasterboard": ("石膏板",),
    "dispersion paint": ("乳胶漆", "内墙漆", "涂料"),
    "silicate paint": ("硅酸盐",),
    "mineral ceiling": ("矿棉板", "矿棉"),
    "acoustic ceiling": ("吸声", "吸音"),
    "wood wool": ("木丝板",),
    "HPL": ("耐火板", "防火板", "HPL"),
    "clay plaster": ("黏土", "微水泥", "艺术漆"),
    "cork": ("软木",),
    "vinyl floor": ("PVC", "弹性地材", "卷材"),
}
_EPD_ALIASES = sorted(
    ((alias.casefold(), term) for term, aliases in _EPD_FINISH_TERMS.items() for alias in aliases),
    key=lambda item: -len(item[0]),
)


def translate_epd_query(q: str) -> tuple[str, bool]:
    query = q.strip()
    folded = query.casefold()
    for alias, term in _EPD_ALIASES:
        if folded == alias or (not alias.isascii() and alias in folded):
            return term, term != query
    return query, False


def search_oekobaudat_live(
    query: str,
    surface: str,
    *,
    limit: int = 6,
    timeout: float = 12.0,
    nodes: tuple[str, ...] = ("environdec", "ibu", "oekobaudat", "epdnorway"),
) -> list[dict[str, Any]]:
    """Federated live zero-auth search across 4 EN 15804 EPD nodes with strict non-blocking deadline & per-node isolation."""
    from concurrent.futures import wait as cf_wait
    from time import monotonic

    q, _ = translate_epd_query(query)
    if not q:
        return []
    active_nodes = [n for n in nodes if n in EPD_NODES] or ["oekobaudat"]
    per_node = max(2, math.ceil(limit / len(active_nodes)) + 1)
    budget = max(0.05, float(timeout))
    deadline = monotonic() + budget
    by_node: list[list[dict[str, Any]]] = []
    # Do NOT use `with ThreadPoolExecutor`: its __exit__ calls shutdown(wait=True) and blocks on slow nodes!
    pool = ThreadPoolExecutor(max_workers=len(active_nodes))
    try:
        futs = [pool.submit(_query_single_epd_node, nid, q, surface, take=per_node, timeout=budget) for nid in active_nodes]
        rem = max(0.01, deadline - monotonic())
        done, pending = cf_wait(futs, timeout=rem)
        for fut in pending:
            fut.cancel()
        for fut in futs:
            if fut in done:
                try:
                    by_node.append(fut.result(timeout=0))
                except Exception:
                    by_node.append([])
            else:
                by_node.append([])
    finally:
        pool.shutdown(wait=False, cancel_futures=True)

    # Round-robin merge across nodes so results showcase diverse verified manufacturers & benchmarks
    merged: list[dict[str, Any]] = []
    seen_uuids: set[str] = set()
    seen_sigs: set[str] = set()
    max_len = max((len(lst) for lst in by_node), default=0)
    for idx in range(max_len):
        for lst in by_node:
            if idx >= len(lst):
                continue
            card = lst[idx]
            uid = card.get("epdUuid") or card["id"]
            sig = f"{str(card.get('brand') or '').casefold()}|{str(card.get('name') or '').casefold()}"
            if uid in seen_uuids or sig in seen_sigs:
                continue
            seen_uuids.add(uid)
            seen_sigs.add(sig)
            merged.append(card)
            if len(merged) >= limit:
                return merged
    return merged


def fetch_bsdd_property(prop_key: str, *, timeout: float = 8.0) -> dict[str, Any] | None:
    """Fetch canonical IFC 4.3 property definition from public buildingSMART Data Dictionary API."""
    entry = BSDD_PROPERTIES.get(prop_key)
    if not entry:
        return None
    try:
        with httpx.Client(timeout=timeout, follow_redirects=True) as cli:
            r = cli.get(
                f"{BSDD_API}/Property/v4",
                params={"uri": entry["uri"]},
                headers={"Accept": "application/json"},
            )
            r.raise_for_status()
            data = r.json()
            return {
                "key": prop_key,
                "name": data.get("name") or entry["name"],
                "uri": entry["uri"],
                "definition": data.get("definition") or "",
                "dataType": data.get("dataType") or "",
            }
    except (httpx.HTTPError, ValueError):
        return None
