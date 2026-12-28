"""Regression tests for MIC-228 / KB-2: unified private-overlay BM25 calibration and 60-query Holdout v2 gates."""
from __future__ import annotations

import json
from pathlib import Path

from server.rag_engine import query_rag
from server.rag_index import card as make_card_doc, get_index

ROOT = Path(__file__).resolve().parents[1]


def test_unified_overlay_bm25_matches_public_corpus_scale_without_idf_collapse(tmp_path):
    idx = get_index(tmp_path, as_of="2026-12-18")
    # Pick an existing real Phase 1 card in the public index and clone its exact text as a 1-doc private overlay
    pub_idx = next(i for i, d in enumerate(idx.docs) if d.id == "team-floor-b318594d68")
    pub_doc = idx.docs[pub_idx]
    from dataclasses import replace as _dc_replace
    cloned_overlay = _dc_replace(pub_doc, id="priv-clone-dongpeng-6012", source="team_private_overlay")

    bm, _ = idx.scores("东鹏 尊石卡拉拉白 600x1200 R10", [cloned_overlay], mode="bm25")
    pub_score = bm[pub_idx]
    ov_score = bm[len(idx.docs)]
    assert pub_score > 0 and ov_score > 0
    ratio = ov_score / pub_score
    # Unified corpus BM25 gives exact 1.000 parity for identical documents (P1-15)
    assert 0.99 <= ratio <= 1.01, f"Overlay BM25 scale drifted: ov={ov_score:.4f}, pub={pub_score:.4f}, ratio={ratio:.3f}"


def test_private_unique_overlay_card_ranks_first_in_hybrid_mode(tmp_path):
    idx = get_index(tmp_path, as_of="2026-12-18")
    priv = make_card_doc(
        {
            "id": "priv-floor-unique-888",
            "domain": "floor",
            "brand": "云石工坊",
            "sku": "YS-TRZ-909",
            "name": "云石工坊 极简灰无机水磨石",
            "spec": "800×800 mm",
            "thickness": "18 mm",
            "packSizeM2": 1.28,
            "packUnit": "箱",
            "fireStandard": "GB 8624",
            "fireRating": "A1",
            "slipGrade": "R11",
            "unitPrice": 265.0,
            "priceTier": "formal",
            "activeQuoteId": "pq-priv-01",
            "priceQuotes": [
                {
                    "id": "pq-priv-01",
                    "priceKind": "project_quote",
                    "amount": 265.0,
                    "currency": "CNY",
                    "priceUnit": "m2",
                    "comparableM2": True,
                    "quotedOn": "2026-12-01",
                    "validUntil": "2027-06-30",
                }
            ],
        },
        "team_private",
        "2026-12-18",
    )
    res = query_rag("云石工坊 YS-TRZ-909 R11 正式报价", surface="floor", top_k=5, mode="hybrid", index=idx, overlay=[priv])
    assert res["abstained"] is False
    assert res["candidates"][0]["id"] == "priv-floor-unique-888"
    assert res["candidates"][0]["priceTier"] == "formal"


def test_holdout_v2_dataset_has_60_disjoint_queries_and_meets_safety_gates():
    v1 = json.loads((ROOT / "resources/rag-eval-benchmark-v1.json").read_text(encoding="utf-8"))
    v2 = json.loads((ROOT / "resources/rag-eval-holdout-v2.json").read_text(encoding="utf-8"))
    assert len(v2["cases"]) == 60
    assert not ({c["query"] for c in v1["cases"]} & {c["query"] for c in v2["cases"]})

    report = json.loads((ROOT / "verification/m3_logs/MIC-228_holdout_v2_report.json").read_text(encoding="utf-8"))
    s = report["summary"]
    assert s["totalQueries"] == 60
    assert s["FalsePrice"] == 0
    assert s["Grounding"] >= 0.98
    assert s["Hit@5"] >= 0.95
    assert s["FalseAbstentionCost"] <= 0.05
    assert s["AbstentionFN"] == 0
