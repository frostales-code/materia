"""30-SKU Manufacturer Search & Verbatim Evidence Benchmark Harness.

Usage:
  .\\.venv\\Scripts\\python.exe scripts\\benchmark_manufacturer_search.py --mode offline
  .\\.venv\\Scripts\\python.exe scripts\\benchmark_manufacturer_search.py --mode live --limit 5
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
import tempfile
from time import perf_counter

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

# Isolate data dir BEFORE importing server modules
os.environ.setdefault("MATERIAL_ALPHA_DATA_DIR", str(Path(tempfile.gettempdir()) / "aurora-bench-isolated"))

from server.manufacturer_registry import build_field_queries, parse_brief
from server.manufacturer_search import (
    _extract_verbatim_facts,
    provider_status,
    search_manufacturer_live,
)
from server.team_library import _parse_price_record


def run_counter_examples(bench: dict) -> tuple[int, int, list[str]]:
    passed = 0
    total = 0
    failures: list[str] = []
    for ce in bench.get("counterExamples") or []:
        total += 1
        expect = ce["expect"]
        ok = True
        detail = ""
        if "text" in ce:
            facts = _extract_verbatim_facts(ce["text"])
            if "packSizeM2" in expect and facts.get("packSizeM2") != expect["packSizeM2"]:
                ok = False
                detail = f"packSizeM2={facts.get('packSizeM2')} != {expect['packSizeM2']}"
            if "packPiecesPerBox" in expect and facts.get("packPiecesPerBox") != expect["packPiecesPerBox"]:
                ok = False
                detail = f"packPiecesPerBox={facts.get('packPiecesPerBox')} != {expect['packPiecesPerBox']}"
            if "packSizeDerived" in expect and bool(facts.get("packSizeDerived")) != expect["packSizeDerived"]:
                ok = False
                detail = f"packSizeDerived={facts.get('packSizeDerived')} != {expect['packSizeDerived']}"
            if "nrc" in expect and facts.get("nrc") != expect["nrc"]:
                ok = False
                detail = f"nrc={facts.get('nrc')} != {expect['nrc']}"
            if expect.get("hasNrcConflict"):
                has_cf = any(c.get("field") == "nrc" for c in facts.get("evidenceConflicts") or [])
                if not has_cf:
                    ok = False
                    detail = "missing NRC conflict record"
            if "fireRating" in expect and facts.get("fireRating") != expect["fireRating"]:
                ok = False
                detail = f"fireRating={facts.get('fireRating')} != {expect['fireRating']}"
            if "coverageContains" in expect and expect["coverageContains"] not in str(facts.get("coverage") or ""):
                ok = False
                detail = f"coverage={facts.get('coverage')} missing {expect['coverageContains']}"
        elif "priceCell" in ce:
            up, pq, _ = _parse_price_record(ce["priceCell"], source_label=ce["id"])
            if up != expect.get("unitPrice"):
                ok = False
                detail = f"unitPrice={up} != {expect.get('unitPrice')}"
            if not pq or pq.get("comparableM2") != expect.get("comparableM2"):
                ok = False
                detail = f"comparableM2={pq.get('comparableM2') if pq else None}"
            if pq and pq.get("priceUnit") != expect.get("priceUnit"):
                ok = False
                detail = f"priceUnit={pq.get('priceUnit')} != {expect.get('priceUnit')}"
        if ok:
            passed += 1
        else:
            failures.append(f"[FAIL] {ce['id']}: {detail}")
    return passed, total, failures


def run_offline_sku_checks(bench: dict) -> dict:
    skus = bench.get("skus") or []
    brand_hits = 0
    download_hub_hits = 0
    standard_query_hits = 0
    mismatches: list[str] = []
    for item in skus:
        parsed = parse_brief(item["query"])
        if parsed.brand and parsed.brand.id == item["expectedBrandId"]:
            brand_hits += 1
            if parsed.brand.download_urls:
                download_hub_hits += 1
        else:
            mismatches.append(f"{item['id']}: got {parsed.brand.id if parsed.brand else None}, expected {item['expectedBrandId']}")
        fqs = build_field_queries(parsed.brand, item["query"], item["surface"], item.get("keyFields") or ())
        if any(q["purpose"] in ("fire_report", "std_report") for q in fqs):
            standard_query_hits += 1
    return {
        "skuCount": len(skus),
        "brandEntityAccuracy": f"{brand_hits}/{len(skus)}",
        "downloadCenterCoverage": f"{download_hub_hits}/{len(skus)}",
        "standardQueryCoverage": f"{standard_query_hits}/{len(skus)}",
        "mismatches": mismatches,
    }


def run_live_sku_sample(bench: dict, limit: int) -> list[dict]:
    cache_dir = Path(tempfile.gettempdir()) / "aurora-bench-live-cache"
    results: list[dict] = []
    for item in (bench.get("skus") or [])[:limit]:
        t0 = perf_counter()
        res = search_manufacturer_live(item["query"], item["surface"], cache_dir, limit=3, refresh=True)
        elapsed_ms = round((perf_counter() - t0) * 1000)
        cards = res.get("items") or []
        top = cards[0] if cards else {}
        results.append({
            "id": item["id"],
            "query": item["query"],
            "provider": res.get("provider"),
            "elapsedMs": elapsed_ms,
            "returned": len(cards),
            "verifiedUrls": res.get("verifiedUrlCount", 0),
            "droppedUrls": res.get("droppedUrlCount", 0),
            "hasPack": top.get("packSizeM2") is not None,
            "hasFireCited": top.get("fireEvidence") == "cited",
            "hasBrochure": bool(top.get("brochureUrl")),
            "error": res.get("error"),
        })
    return results


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=("offline", "live"), default="offline")
    parser.add_argument("--limit", type=int, default=5, help="Number of SKUs to query in live mode")
    args = parser.parse_args()

    bench_path = ROOT / "resources" / "benchmark-30-sku-v1.json"
    bench = json.loads(bench_path.read_text(encoding="utf-8"))

    ce_pass, ce_total, ce_fail = run_counter_examples(bench)
    offline = run_offline_sku_checks(bench)
    report: dict = {
        "providers": provider_status(),
        "counterExamples": {"passed": ce_pass, "total": ce_total, "failures": ce_fail},
        "offlineSkuRegistry": offline,
    }
    if args.mode == "live":
        report["liveSample"] = run_live_sku_sample(bench, max(1, min(args.limit, 30)))

    print(json.dumps(report, ensure_ascii=False, indent=2))
    if ce_pass != ce_total or offline["mismatches"]:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
