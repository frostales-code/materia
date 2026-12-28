"""Generate the desensitized static Guest Demo bundle for zero-backend deployments (Phase 2).

Runs against an isolated temporary MATERIAL_ALPHA_DATA_DIR using the real Python
Decimal engine and the 42 verified Phase 1 real SKUs, then writes:
    client/public/data/guest_demo_bundle_v1.json
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
PHASE1_SKUS = ROOT / "verification" / "phase1_samples" / "ingested_real_tile_stone_skus_v1.json"
OUT_PATH = ROOT / "client" / "public" / "data" / "guest_demo_bundle_v1.json"

FORBIDDEN_LEAKS = ("C:\\Users", "C:/Users", "D:\\Codex", "D:/Codex", "/Users/", "127.0.0.1")

CURATED_IDS = {
    "formal": "team-floor-b318594d68",         # 东鹏 尊石卡拉拉白哑光通体砖 (¥148/m², 1.44 m²/箱, 已核验报价)
    "public": "team-floor-75fa24417e",         # 蒙娜丽莎 罗马大石代云灰瓷砖 (¥135/m², 2.25 m²/箱, 公开参考价)
    "range": "team-floor-22e8642a12",          # 威洋 爵士白天然大理石地砖 (¥320-480/m², 1.62 m²/箱, 仅参考区间)
    "inquiry": "pdfllm-floor-4aff789353c8-00", # Marazzi Concept Bianco 60x60 (1.08 m²/箱, 待询价, PDF P.3 引文)
}


def _strip_local_api_urls(obj):
    """Ensure static bundle contains no dead /api/poc/.../team/docs/*.pdf links."""
    if isinstance(obj, dict):
        cleaned = {}
        for k, v in obj.items():
            if isinstance(v, str) and v.startswith("/api/poc/materials/team/"):
                cleaned[k] = None
            else:
                cleaned[k] = _strip_local_api_urls(v)
        return cleaned
    if isinstance(obj, list):
        return [_strip_local_api_urls(x) for x in obj]
    return obj


def _build_static_rag_index(catalog_by_surface: dict[str, list[dict]], pool_materials: dict[str, dict]) -> dict:
    """Export compact static RAG slice synced from backend SYNONYMS, standards graph, and verified PDF citations (MIC-233)."""
    from server.rag_engine import SYNONYMS
    from server.rag_index import tokens as rag_tokens
    from server.standards_graph import load_standards_graph

    seen_cards: dict[str, dict] = {}
    for card in [*pool_materials.values(), *catalog_by_surface.get("floor", []), *catalog_by_surface.get("wall", []), *catalog_by_surface.get("ceiling", [])]:
        cid = str(card.get("id") or "")
        if cid and cid not in seen_cards:
            seen_cards[cid] = card

    card_ids = list(seen_cards.keys())
    inverted: dict[str, list[int]] = {}
    doc_lengths: list[int] = []
    pdf_citations: list[dict] = []
    seen_pdf_keys: set[tuple] = set()

    for idx, cid in enumerate(card_ids):
        c = seen_cards[cid]
        cites = (c.get("pdfEvidence") or {}).get("fieldCitations") or {}
        cite_snippets = []
        for field_name, cite in cites.items():
            if not isinstance(cite, dict):
                continue
            snippet = str(cite.get("snippet") or "").strip()
            page = cite.get("page")
            if snippet:
                cite_snippets.append(snippet)
                key = (cid, page, field_name, snippet[:80])
                if key not in seen_pdf_keys:
                    seen_pdf_keys.add(key)
                    pdf_citations.append({
                        "id": f"{cid}:p{page}:{field_name}",
                        "sourceId": cid,
                        "field": field_name,
                        "title": f"{c.get('brand') or ''} · {c.get('name') or ''}".strip(" ·"),
                        "sourceFile": cite.get("brochureTitle") or c.get("brochureTitle") or (c.get("sources") or [{}])[0].get("title") or "Phase 1 PDF Snapshot",
                        "page": page if isinstance(page, int) else (c.get("pdfEvidence") or {}).get("page"),
                        "quote": snippet,
                        "verified": cite.get("verified") is True,
                        "sku": c.get("sku"),
                        "domain": c.get("domain"),
                    })

        search_blob = " ".join(
            str(x) for x in (
                c.get("name"), c.get("brand"), c.get("sku"), c.get("spec"),
                c.get("materialType"), c.get("thickness"), c.get("fireStandard"),
                c.get("fireRating"), c.get("slipGrade"), c.get("slipRating"),
                c.get("priceBasis"), " ".join(cite_snippets[:4]),
            ) if x
        )
        toks = [t for t in rag_tokens(search_blob) if len(t) >= 2]
        doc_lengths.append(len(toks))
        for tok in set(toks):
            inverted.setdefault(tok, []).append(idx)

    # Keep inverted index compact: omit ultra-stop single tokens already excluded above
    avg_len = round(sum(doc_lengths) / max(1, len(doc_lengths)), 2)
    return {
        "schemaVersion": "materia-static-rag-slice-v1",
        "docIds": card_ids,
        "docCount": len(card_ids),
        "avgDocLen": avg_len,
        "synonyms": [list(group) for group in SYNONYMS],
        "standardsGraph": load_standards_graph(),
        "invertedIndex": inverted,
        "pdfCitations": pdf_citations,
    }


def build_bundle() -> dict:
    if not PHASE1_SKUS.is_file():
        raise FileNotFoundError(f"Missing Phase 1 SKU snapshot: {PHASE1_SKUS}")

    raw_phase1 = json.loads(PHASE1_SKUS.read_text(encoding="utf-8"))
    real_skus: list[dict] = raw_phase1["items"]
    assert len(real_skus) == 42, f"Expected 42 real SKUs, found {len(real_skus)}"

    with tempfile.TemporaryDirectory(prefix="materia_guest_bundle_") as tmp:
        os.environ["MATERIAL_ALPHA_DATA_DIR"] = tmp
        os.environ["AURORA_SKIP_URL_VERIFY"] = "1"
        os.environ["AURORA_STRICT_FREE"] = "1"
        if str(ROOT) not in sys.path:
            sys.path.insert(0, str(ROOT))

        from fastapi.testclient import TestClient
        from server import poc as poc_mod, team_library
        from server.app import create_app
        from tests.test_poc import seed

        app = create_app(Path(tmp))
        seed(app.state.store)
        cli = TestClient(app)

        # 1. Seed the 42 real Phase 1 SKUs into the demo workspace team library
        team_library.save_team_materials(app.state.store.root, "demo", real_skus)

        # 2. Initialize the 4-zone demo study and align evaluation date (as_of) to 2026-12-15 so 2026-12 real quotes are active
        created = cli.post("/api/poc?workspace=demo")
        assert created.status_code == 200, created.text
        study_data = created.json()
        raw_study = app.state.store.get("demo", poc_mod.COLLECTION, study_data["study"]["id"])
        raw_study["source"]["as_of"] = "2026-12-15"
        raw_study["source"]["region"] = "上海"
        saved_study = app.state.store.write("demo", poc_mod.COLLECTION, raw_study, raw_study["id"], expected_revision=raw_study["revision"])
        rev = saved_study["revision"]

        # 2.5. Run local discovery so the 42 team-library SKUs are remembered in the study candidate directory
        for surface in ("floor", "wall", "ceiling"):
            priming = cli.post(
                "/api/poc/materials/discover?workspace=demo",
                json={"brief": "", "surface": surface, "limit": 200, "local_only": True},
            )
            assert priming.status_code == 200, priming.text

        # 3. Commit the 4 curated real SKUs (spanning all 4 price tiers) into the study pool (API accepts max 3 per call)
        curated_ids = list(CURATED_IDS.values())
        for batch in (curated_ids[:2], curated_ids[2:]):
            committed = cli.post(
                "/api/poc/materials?workspace=demo",
                json={
                    "expected_revision": rev,
                    "canvas": False,
                    "materials": [{"material_id": cid} for cid in batch],
                    "compare": True,
                },
            )
            assert committed.status_code == 200, committed.text
            study_data = committed.json()
            rev = study_data["study"]["revision"]

        # 4. Assign the 4 curated real SKUs across the 4 zones to showcase live 4-tier price isolation
        changes = study_data["study"]["changes"]
        zones = study_data["study"]["source"]["zones"]
        tier_order = ["formal", "public", "range", "inquiry"]
        for z, tier_key in zip(zones, tier_order):
            changes["assignments"][z["id"]] = CURATED_IDS[tier_key]
        changes["selected_zone"] = zones[0]["id"]
        changes["budget"] = "45000"

        patched = cli.patch(
            "/api/poc?workspace=demo",
            json={
                "expected_revision": rev,
                "changes": changes,
            },
        )
        assert patched.status_code == 200, patched.text
        study_data = patched.json()
        rev = study_data["study"]["revision"]

        # 5. Freeze one immutable baseline comparison report for instant Inspectability & STALE_FROZEN demos
        frozen_res = cli.post(
            "/api/poc/reports?workspace=demo",
            json={
                "expected_revision": rev,
                "canvas": False,
                "zone_id": zones[0]["id"],
                "surface": "floor",
                "candidate_ids": [CURATED_IDS["public"], CURATED_IDS["range"], CURATED_IDS["inquiry"]],
                "region_key": "national",
                "cost_lens": "material_only",
                "anchor_fill_enabled": False,
                "include_private_links": False,
                "include_internal_review": False,
            },
        )
        assert frozen_res.status_code == 200, frozen_res.text
        frozen_report = frozen_res.json()

        reports_list = cli.get("/api/poc/reports?workspace=demo").json()
        state_payload = cli.get("/api/state?workspace=demo").json()
        calibration = cli.get("/api/poc/materials/price-calibration?workspace=demo").json()
        kb_stats = cli.get("/api/poc/materials/knowledge/stats?workspace=demo").json()

        catalog_by_surface = {}
        for surface in ("floor", "wall", "ceiling"):
            disc = cli.post(
                "/api/poc/materials/discover?workspace=demo",
                json={"brief": "", "surface": surface, "limit": 200, "local_only": True},
            )
            assert disc.status_code == 200, disc.text
            catalog_by_surface[surface] = disc.json()["items"]

        # Prune heavy audit logs from static state to keep download fast
        state_payload["audit"] = state_payload.get("audit", [])[:12]

        tier_counts = {"formal": 0, "public": 0, "range": 0, "inquiry": 0}
        for c in real_skus:
            t = c.get("priceTier")
            if t in ("formal", "public", "range"):
                tier_counts[t] += 1
            else:
                tier_counts["inquiry"] += 1

        rag_slice = _build_static_rag_index(
            catalog_by_surface,
            study_data.get("study", {}).get("pool_materials") or {},
        )

        bundle = {
            "schemaVersion": "materia-guest-demo-v1",
            "generatedFrom": "verification/phase1_samples/ingested_real_tile_stone_skus_v1.json",
            "realSkuCount": len(real_skus),
            "realSkuIds": [c["id"] for c in real_skus],
            "realSkuTierCounts": tier_counts,
            "studyResult": study_data,
            "state": state_payload,
            "priceCalibration": calibration,
            "knowledgeStats": kb_stats,
            "catalogBySurface": catalog_by_surface,
            "frozenReports": [frozen_report],
            "frozenSummaries": reports_list.get("reports", []),
            "ragIndex": rag_slice,
            "benchmarks": {
                "phase1": {
                    "recordedAt": "2026-12-14",
                    "totalRealSkus": 42,
                    "sourcesBreakdown": "品牌手册 PDF 16 + 广州官方信息价 PDF 14 + 标准商家 CSV 10 + 品牌官网公开页 2",
                    "citationVerified": "161/161 (100.0%)",
                    "pdfLatencyP50Ms": 6199.6,
                    "pdfLatencyP95Ms": 21101.0,
                    "totalTokens": 22703,
                    "totalCostCny": 0.1161,
                    "avgCostPerPdfCny": 0.0232,
                    "csvImportMs": 34.95,
                    "badCases": 0,
                },
                "rag": {
                    "recordedAt": "2026-12-21",
                    "mode": "M4 Hybrid (FTS5 BM25 + EmbeddingBackend + Series-Coherence Rerank + Standards Graph + DLP)",
                    "queries": 60,
                    "hitAt5": 1.0,
                    "precisionAt5": 0.98,
                    "claimCitationAlignment": 1.0,
                    "pdfAt5": 1.0,
                    "complianceAt5": 1.0,
                    "grounding": 1.0,
                    "falsePriceRate": 0.0,
                    "latencyP50Ms": 11.97,
                    "latencyP95Ms": 57.2,
                    "verifiedCitations": "100% (v1 90/90 + Holdout v2 60Q)",
                },
            },
        }

    bundle = _strip_local_api_urls(bundle)
    serialized = json.dumps(bundle, ensure_ascii=False, separators=(",", ":"))
    for leak in FORBIDDEN_LEAKS:
        if leak in serialized:
            raise AssertionError(f"Forbidden local/personal leak found in guest bundle: {leak}")
    if re.search(r"[A-Za-z]:\\", serialized):
        raise AssertionError("Windows drive path found in guest bundle")

    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text(serialized, encoding="utf-8")
    return bundle


if __name__ == "__main__":
    out = build_bundle()
    size_kb = OUT_PATH.stat().st_size / 1024
    print(
        f"Wrote {OUT_PATH.relative_to(ROOT)} ({size_kb:.1f} KiB) | "
        f"realSkus={out['realSkuCount']} | floor={len(out['catalogBySurface']['floor'])} "
        f"wall={len(out['catalogBySurface']['wall'])} ceiling={len(out['catalogBySurface']['ceiling'])} | "
        f"formalBlocked={out['studyResult']['spatial']['formalBlockedReasons']}"
    )
