"""M4 MIC-232 [RAG-2] tests: series-coherence reranking (Q03/Q04/Q23) & private-quote DLP synthesis gate."""
from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from server import team_library
from server.app import create_app
from server.rag_engine import query_rag
from server.rag_index import Index, card as build_card_doc


def test_series_coherence_rerank_eliminates_q03_q04_q23_secondary_drift(tmp_path: Path):
    """MIC-232: Top-K reranker eliminates off-series and cross-surface secondary drift on Q03/Q04/Q23."""
    idx = Index(tmp_path, as_of="2026-12-18")

    # Q03: Dekton Family II wall -> must keep only Family II wall, no Family I/III/IV or floor drift
    q03 = query_rag("德赛斯陶瓷大板 Family II 的墙面资料", surface="wall", index=idx)
    assert q03["abstained"] is False
    assert [r["id"] for r in q03["trace"]["ranking"]] == ["pdf-wall-fd5b5d7d511e"]
    assert q03["trace"]["rerank"]["seriesCoherenceApplied"] is True

    # Q04: Florim Floortech SOFT -> must keep only SOFT finish, pruning Matte & Slate-Hammered drift
    q04 = query_rag("佛罗琳的 Floortech 柔光 SOFT 面", surface="floor", index=idx)
    assert q04["abstained"] is False
    assert [r["id"] for r in q04["trace"]["ranking"]] == ["pdfllm-floor-dee6614dca5d-01"]
    assert q04["trace"]["rerank"]["prunedDriftCount"] >= 2

    # Q23: Floortech ISO-10545-4 breaking strength PDF -> all ranked chunks belong to florim_floortech manual
    q23 = query_rag("Floortech 的 ISO-10545-4 breaking strength 平均值在哪页", index=idx)
    assert q23["abstained"] is False
    ranked_ids = [r["id"] for r in q23["trace"]["ranking"]]
    assert ranked_ids and all(i.startswith("florim_floortech:") for i in ranked_ids)
    assert any(i.startswith("florim_floortech:2:") for i in ranked_ids)


def test_dlp_blocks_external_llm_on_private_quotes_by_default(tmp_path: Path):
    """MIC-232: team private cards & formal quotes block external LLM synthesis unless allow_external_llm=True."""
    idx = Index(tmp_path, as_of="2026-12-18")
    priv_doc = build_card_doc(
        {
            "id": "team-dlp-floor-01",
            "name": "私有保密工程岩板 DLP-900",
            "brand": "PrivateStone",
            "sku": "DLP-900X",
            "domain": "floor",
            "sourceKind": "team_private",
            "spec": "900×1800×9mm",
            "packSizeM2": 3.24,
            "packUnit": "箱",
            "activeQuoteId": "q-dlp-1",
            "unitPrice": 318.5,
            "priceTier": "formal",
            "priceQuotes": [
                {
                    "id": "q-dlp-1",
                    "priceKind": "project_quote",
                    "currency": "CNY",
                    "priceUnit": "m2",
                    "comparableM2": True,
                    "amount": 318.5,
                    "region": "上海",
                    "quotedOn": "2026-12-01",
                    "validUntil": "2027-06-30",
                    "sourceLabel": "保密协议正式报价",
                }
            ],
        },
        "team_library",
        "2026-12-18",
    )

    llm_calls = []

    def fake_call_llm(provider, model, key, instruction, payload, timeout=25):
        llm_calls.append(payload)
        raise AssertionError("External LLM must NOT be called when DLP blocks private quotes!")

    with (
        patch("server.adapters.pdf_llm_extractor._candidate_providers", return_value=[("mock", "mock-1", "k")]),
        patch("server.adapters.pdf_llm_extractor._call_llm_json", side_effect=fake_call_llm),
    ):
        res_blocked = query_rag(
            "DLP-900X 正式报价",
            index=idx,
            overlay=[priv_doc],
            use_llm=True,
            allow_external_llm=False,
        )
        assert res_blocked["abstained"] is False
        assert res_blocked["trace"]["llm"] == "dlp_blocked_private_quote"
        assert res_blocked["trace"]["dlp"]["blocked"] is True
        assert res_blocked["trace"]["dlp"]["reason"] == "PRIVATE_QUOTE_DLP_BLOCKED"
        assert res_blocked["trace"]["dlp"]["privateDocCount"] >= 1
        assert llm_calls == [], "External LLM must never receive private quote payloads by default"
        assert "318.5" in res_blocked["answer"]


def test_citation_locked_synthesis_rejects_ungrounded_numbers_and_falls_back(tmp_path: Path):
    """MIC-232: even with allow_external_llm=True, any invented/altered number is rejected and falls back cleanly."""
    idx = Index(tmp_path, as_of="2026-12-18")
    baseline = query_rag("R284 箱规", index=idx, use_llm=False)
    assert baseline["abstained"] is False

    # 1) LLM alters a number (e.g. fabricates ¥188/m2 or 99.9m2) -> MUST reject with rejected_ungrounded_number
    def fake_hallucinating_llm(provider, model, key, instruction, payload, timeout=25):
        import json as _json
        choices = _json.loads(payload)["choices"]
        tampered = dict(choices[0], answer=choices[0]["answer"] + " 优惠价 188.88 元/m²")
        return {"citations": [tampered]}, {}, 10.0

    with (
        patch("server.adapters.pdf_llm_extractor._candidate_providers", return_value=[("mock", "mock-1", "k")]),
        patch("server.adapters.pdf_llm_extractor._call_llm_json", side_effect=fake_hallucinating_llm),
    ):
        res_rej = query_rag("R284 箱规", index=idx, use_llm=True, allow_external_llm=True)
        assert res_rej["trace"]["llm"] == "rejected_or_failed"
        assert res_rej["trace"]["dlp"]["synthesisRejectReason"] == "UNGROUNDED_NUMBER"
        assert res_rej["answer"] == baseline["answer"]
        assert "188.88" not in res_rej["answer"]

    # 2) LLM copies exact verified choice verbatim -> accepted cleanly
    def fake_valid_llm(provider, model, key, instruction, payload, timeout=25):
        import json as _json
        choices = _json.loads(payload)["choices"]
        return {"citations": [choices[0]]}, {}, 10.0

    with (
        patch("server.adapters.pdf_llm_extractor._candidate_providers", return_value=[("mock", "mock-1", "k")]),
        patch("server.adapters.pdf_llm_extractor._call_llm_json", side_effect=fake_valid_llm),
    ):
        res_ok = query_rag("R284 箱规", index=idx, use_llm=True, allow_external_llm=True)
        assert res_ok["trace"]["llm"] == "mock"
        assert res_ok["answer"] == baseline["answer"]


def test_rag_query_route_enforces_default_dlp_gate(tmp_path: Path):
    """MIC-232: POST /api/poc/materials/rag/query defaults allow_external_llm=False and blocks DLP leak."""
    root = tmp_path / "dlp_route"
    client = TestClient(create_app(root))
    team_library.save_team_materials(
        root,
        "local",
        [
            {
                "id": "team-route-dlp-1",
                "sourceKind": "team_private",
                "domain": "floor",
                "name": "路由保密砖 RDL-88",
                "brand": "SecretTile",
                "sku": "RDL-88",
                "spec": "600×600 mm",
                "unitPrice": 240.0,
                "priceTier": "formal",
                "activeQuoteId": "q-rdl",
                "priceQuotes": [
                    {
                        "id": "q-rdl",
                        "priceKind": "project_quote",
                        "currency": "CNY",
                        "priceUnit": "m2",
                        "comparableM2": True,
                        "amount": 240.0,
                        "region": "上海",
                        "quotedOn": "2026-12-01",
                        "validUntil": "2027-06-30",
                    }
                ],
            }
        ],
    )
    resp = client.post(
        "/api/poc/materials/rag/query?workspace=local",
        json={"query": "RDL-88 正式报价", "use_llm": True},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["abstained"] is False
    assert body["trace"]["llm"] == "dlp_blocked_private_quote"
    assert body["trace"]["dlp"]["blocked"] is True
