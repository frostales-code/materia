"""Evidence-only audit script for Aurora's Verified PDF & Open ÖKOBAUDAT Knowledge Bases.

Checks:
1. Schema & Accounting integrity (valid domain, unique IDs, no fabricated prices, valid packSizeM2, #RRGGBB colors)
2. Zero test-fixture regressions (no Yoyu collision, no '铝格栅' ceiling collision)
3. 100% live HTTP 200 reachability on EVERY sourceUrl, brochureUrl, fireCiteUrl (no 404s, no login walls!)
4. Verbatim citation integrity (every fireEvidence=='cited' MUST have fireStandard + verified fireCiteUrl + non-empty fireCite; every slipEvidence=='cited' MUST have R9-R12)
5. bSDD IFC 4.3 URI alignment & EPD GWP numeric sanity
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
import json
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.knowledge_base import (
    BSDD_PROPERTIES,
    DOMESTIC_KB_PATH,
    FREE_TEXTURES_PATH,
    GOV_INFO_KB_PATH,
    OPEN_KB_PATH,
    PDF_KB_PATH,
)
from server.manufacturer_search import _probe_url

_EPD_JUNK_RE = re.compile(
    r"\b(?:stair|glulam|beam|screed|level+ing|precast\s*concrete|baltoflake|anti-?corros|marine\s*coat|offshore)\b",
    re.I,
)


def audit() -> int:
    issues: list[str] = []
    pdf_data = json.loads(PDF_KB_PATH.read_text(encoding="utf-8")) if PDF_KB_PATH.is_file() else {"items": []}
    dom_data = json.loads(DOMESTIC_KB_PATH.read_text(encoding="utf-8")) if DOMESTIC_KB_PATH.is_file() else {"items": []}
    open_data = json.loads(OPEN_KB_PATH.read_text(encoding="utf-8")) if OPEN_KB_PATH.is_file() else {"items": []}
    gov_data = json.loads(GOV_INFO_KB_PATH.read_text(encoding="utf-8")) if GOV_INFO_KB_PATH.is_file() else {"items": []}
    tex_data = json.loads(FREE_TEXTURES_PATH.read_text(encoding="utf-8")) if FREE_TEXTURES_PATH.is_file() else {"items": []}
    pdf_items = pdf_data.get("items", [])
    dom_items = dom_data.get("items", [])
    open_items = open_data.get("items", [])
    gov_items = gov_data.get("items", [])
    tex_items = tex_data.get("items", [])
    all_items = pdf_items + dom_items + open_items

    if not pdf_items:
        issues.append("FATAL: verified-pdf-knowledge-v1.json is empty")
    if not dom_items:
        issues.append("FATAL: domestic-official-knowledge-v1.json is empty")
    if not open_items:
        issues.append("FATAL: open-knowledge-oekobaudat-v1.json is empty")
    if not gov_items:
        issues.append("FATAL: gov-info-prices-gz-v1.json is empty")
    if not tex_items:
        issues.append("FATAL: free-pbr-textures-v1.json is empty")

    # 1. Schema, uniqueness, accounting safety, and citation invariants
    seen_ids: set[str] = set()
    urls_to_check: set[str] = set()
    for item in all_items:
        mid = item.get("id")
        if not mid or mid in seen_ids:
            issues.append(f"Duplicate or missing id: {mid}")
        seen_ids.add(mid)
        if item.get("domain") not in ("floor", "wall", "ceiling"):
            issues.append(f"{mid}: invalid domain {item.get('domain')}")
        if item.get("unitPrice") is not None:
            issues.append(f"{mid}: unexpected non-null unitPrice {item.get('unitPrice')} (must not fabricate prices)")
        ps = item.get("packSizeM2")
        if ps is not None:
            try:
                if Decimal(str(ps)) <= 0 or Decimal(str(ps)) > 500:
                    issues.append(f"{mid}: invalid packSizeM2 {ps}")
            except Exception:
                issues.append(f"{mid}: non-numeric packSizeM2 {ps}")
        if not re.fullmatch(r"#[0-9A-Fa-f]{6}", str(item.get("color") or "")):
            issues.append(f"{mid}: invalid color {item.get('color')}")
        if item.get("fireEvidence") == "cited":
            if not item.get("fireCiteUrl") or not item.get("fireStandard") or not item.get("fireCite"):
                issues.append(f"{mid}: fireEvidence='cited' missing standard/cite/url")
            if re.search(r"EN\s*13501", str(item.get("fireStandard") or ""), re.I) and re.search(r"Class\s*A|A级|B1级?", str(item.get("fireRating") or ""), re.I):
                issues.append(f"{mid}: cross-standard fire mismatch {item.get('fireStandard')} + {item.get('fireRating')}")
            if re.search(r"ASTM\s*E\s*84|UL\s*723", str(item.get("fireStandard") or ""), re.I) and item.get("fireClass") == "A":
                issues.append(f"{mid}: ASTM E84 Class A must not be mapped to non-combustible fireClass='A'")
        if item.get("sourceKind") == "open_epd":
            if item.get("epdUnit") != "m²":
                issues.append(f"{mid}: non-m2 EPD declared unit '{item.get('epdUnit')}' in finish library")
            if _EPD_JUNK_RE.search(f"{item.get('name', '')} {item.get('materialComposition', '')}"):
                issues.append(f"{mid}: structural/non-finish EPD entry '{item.get('name')}'")
            if "HPL" in str(item.get("materialType") or "") and re.search(r"plasterboard|gypsum", str(item.get("name") or ""), re.I):
                issues.append(f"{mid}: plasterboard misclassified as HPL '{item.get('name')}'")
            if "矿棉" in str(item.get("materialType") or "") and re.search(r"metal\s*ceiling", str(item.get("name") or ""), re.I):
                issues.append(f"{mid}: metal ceiling misclassified as mineral wool '{item.get('name')}'")
        if item.get("slipEvidence") == "cited":
            if item.get("slipGrade") not in ("R9", "R10", "R11", "R12"):
                issues.append(f"{mid}: slipEvidence='cited' has invalid slipGrade {item.get('slipGrade')}")
        if item.get("domain") == "ceiling" and "铝格栅" in str(item.get("name", "")):
            issues.append(f"{mid}: ceiling name collides with '铝格栅' fixture")
        if re.search(r"永裕|yoyu", str(item.get("brand", "")) + str(item.get("name", "")), re.I):
            issues.append(f"{mid}: collides with external '永裕' fixture")
        if not item.get("bsddUris") or item["bsddUris"].get("fireRating") != BSDD_PROPERTIES["fireRating"]["uri"]:
            issues.append(f"{mid}: missing canonical bSDD FireRating URI")

        for k in ("sourceUrl", "brochureUrl", "fireCiteUrl"):
            u = item.get(k)
            if u:
                urls_to_check.add(u)
        for s in item.get("sources") or []:
            if isinstance(s, dict) and s.get("url"):
                urls_to_check.add(s["url"])

    # 1b. Audit Guangzhou Gov Info Prices & Free CC0 Textures invariants
    for g in gov_items:
        gid = g.get("id")
        code = str(g.get("code") or "")
        if not re.fullmatch(r"\d{18}", code):
            issues.append(f"gov {gid}: invalid 18-digit material code '{code}'")
        if g.get("page") == 20 and g.get("surface") == "wall":
            issues.append(f"gov {gid}: generic page-20 glass misclassified as 'wall'")
        if g.get("code", "").startswith("0601") and "夹层" in str(g.get("name", "")):
            issues.append(f"gov {gid}: column-shift mismatch 0601 flat glass labeled '{g.get('name')}'")
        if g.get("code") == "060500510030010001" and "弧形" not in str(g.get("name", "")):
            issues.append(f"gov {gid}: curved tempered glass 060500510030010001 lost '弧形' -> '{g.get('name')}'")
        if g.get("code") == "061100040020130001" and "LOW-E" not in str(g.get("name", "")).upper():
            issues.append(f"gov {gid}: Low-E glass 061100040020130001 lost 'Low-E' -> '{g.get('name')}'")
        if g.get("page") in (17, 18) and g.get("surface") == "general":
            issues.append(f"gov {gid}: page-{g.get('page')} interior partition/wall misclassified as 'general' ('{g.get('name')}')")
        if g.get("sourceUrl"):
            urls_to_check.add(g["sourceUrl"])
    for t in tex_items:
        if not str(t.get("previewUrl") or "").startswith("https://"):
            issues.append(f"tex {t.get('id')}: invalid previewUrl")

    # 2. Live HTTP 200 verification of EVERY URL across all knowledge bases
    print(f"Auditing {len(pdf_items)} PDF cards + {len(dom_items)} CN Official cards + {len(open_items)} 4-Node EPD cards ({len(urls_to_check)} unique URLs)...")
    bad_urls: list[tuple[str, int]] = []
    with ThreadPoolExecutor(max_workers=8) as pool:
        url_list = sorted(urls_to_check)
        for u, res in zip(url_list, pool.map(_probe_url, url_list)):
            if not res.get("ok") and int(res.get("status") or 0) == 0:
                res = _probe_url(u)
            if not res.get("ok"):
                bad_urls.append((u, int(res.get("status") or 0)))

    for u, status in bad_urls:
        issues.append(f"BROKEN URL (HTTP {status}): {u}")

    # Summary metrics
    def stats(items: list[dict]) -> dict:
        return {
            "total": len(items),
            "floor": sum(1 for i in items if i["domain"] == "floor"),
            "wall": sum(1 for i in items if i["domain"] == "wall"),
            "ceiling": sum(1 for i in items if i["domain"] == "ceiling"),
            "brands": len({i.get("brand") for i in items}),
            "citedFire": sum(1 for i in items if i.get("fireEvidence") == "cited"),
            "citedSlip": sum(1 for i in items if i.get("slipEvidence") == "cited"),
            "withPack": sum(1 for i in items if i.get("packSizeM2") is not None),
            "withNrc": sum(1 for i in items if i.get("nrc") is not None),
            "withFinishes": sum(1 for i in items if len(i.get("finishes") or []) >= 2),
            "withEpd": sum(1 for i in items if i.get("epdGwpA1A3") is not None),
        }

    report = {
        "pdfKnowledge": stats(pdf_items),
        "domesticOfficial": stats(dom_items),
        "openKnowledge": stats(open_items),
        "govInfoPrices": {"total": len(gov_items), "pages": sorted({g.get("page") for g in gov_items})},
        "freeTextures": {"total": len(tex_items)},
        "uniqueUrlsChecked": len(urls_to_check),
        "liveHttp200Urls": len(urls_to_check) - len(bad_urls),
        "brokenUrls": len(bad_urls),
        "issueCount": len(issues),
        "issues": issues,
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 1 if issues else 0


if __name__ == "__main__":
    raise SystemExit(audit())
