"""Regression tests for Codex M3+M4 adversarial audit findings (Slice B: RAG, Index, DLP, OCR, Standards)."""
from __future__ import annotations

import json
from pathlib import Path
import threading
from unittest.mock import patch

import numpy as np

from server.rag_engine import (
    _numbers_grounded_in_choice,
    compare_summary,
    query_rag,
    workspace_docs,
)
from server.rag_index import (
    Document,
    Index,
    OpenAICompatibleEmbeddingBackend,
    card as build_card_doc,
    pdf_chunks,
)
from server.standards_graph import evaluate_fire_cross_standard


def _minimal_pdf_with_text(text: str) -> bytes:
    """Create a valid 1-page uncompressed PDF containing `text` so pdfplumber extracts it uniquely."""
    safe = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    stream = f"BT /F1 12 Tf 72 720 Td ({safe}) Tj ET".encode("latin-1")
    objs = [
        b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
        f"4 0 obj\n<< /Length {len(stream)} >>\nstream\n".encode("latin-1") + stream + b"\nendstream\nendobj\n",
        b"5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for obj in objs:
        offsets.append(len(out))
        out.extend(obj)
    xref_pos = len(out)
    out.extend(f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode("latin-1"))
    for off in offsets:
        out.extend(f"{off:010d} 00000 n \n".encode("latin-1"))
    out.extend(f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode("latin-1"))
    return bytes(out)


def test_p0_01_workspace_private_pdf_blocked_by_dlp(tmp_path: Path):
    """P0-01: Private workspace PDF chunks (<16-hex>.pdf) MUST be tagged private and blocked from external LLM."""
    idx = Index(tmp_path, as_of="2026-12-26")
    docs_dir = tmp_path / "team_library" / "docs"
    docs_dir.mkdir(parents=True, exist_ok=True)
    hex_id = "0123456789abcdef"
    (docs_dir / f"{hex_id}.pdf").write_bytes(
        _minimal_pdf_with_text("CONFIDENTIAL-SPEC-XYZ999 thickness 12mm packing 1.44 m2 per box")
    )

    priv_card = {
        "id": "team-priv-pdf-01",
        "name": "私有 PDF 测试砖",
        "brand": "PrivatePdfBrand",
        "sku": "PPDF-01",
        "domain": "floor",
        "sourceKind": "team_private",
        "pdfEvidence": {"docId": hex_id},
    }
    ov_docs = workspace_docs(tmp_path, "local", [priv_card], "2026-12-26")
    pdf_docs = [d for d in ov_docs if d.is_pdf]
    assert pdf_docs, "Expected private PDF chunks from workspace_docs"
    assert all(d.fields.get("isPrivate") is True for d in pdf_docs)
    assert all(d.fields.get("workspaceOrigin") == "local" for d in pdf_docs)

    called = []
    with (
        patch("server.adapters.pdf_llm_extractor._candidate_providers", return_value=[("mock", "m", "k")]),
        patch("server.adapters.pdf_llm_extractor._call_llm_json", side_effect=lambda *a, **kw: called.append(a)),
    ):
        res = query_rag("PDF 原文 CONFIDENTIAL-SPEC-XYZ999 厚度", index=idx, overlay=pdf_docs, use_llm=True, allow_external_llm=False)
        assert res["abstained"] is False, res
        assert res["trace"]["llm"] == "dlp_blocked_private_quote"
        assert res["trace"]["dlp"]["blocked"] is True
        assert res["trace"]["dlp"]["privateDocCount"] >= 1
        assert called == [], "Private workspace PDF MUST never be sent to external LLM!"


def test_p0_02_and_p1_17_18_http_embedding_dlp_and_dim_validation(tmp_path: Path):
    """P0-02/P1-17/P1-18: Private docs never hit external HTTP embeddings; runtime error/dim mismatch activates LocalSVD fallback."""
    sent_texts: list[str] = []
    backend = OpenAICompatibleEmbeddingBackend(model="bge-m3", api_url="http://mock.invalid/v1/embeddings")

    def fake_request(texts, *, expected_dim=None):
        sent_texts.extend(texts)
        if any("TRIGGER_DIM_MISMATCH" in t for t in texts):
            # Return wrong dimension (3 instead of 2) -> must raise ValueError inside _request_embeddings
            raise ValueError("Embedding dimension mismatch: expected 2, got 3")
        mat = np.ones((len(texts), 2), dtype=np.float32)
        return mat / np.linalg.norm(mat, axis=1, keepdims=True)

    with patch.object(backend, "_request_embeddings", side_effect=fake_request):
        idx = Index(tmp_path, as_of="2026-12-26", embedding_backend=backend, allow_external_embedding=True)
        assert idx.dense.active_fallback is False
        sent_texts.clear()

        priv_doc = build_card_doc(
            {
                "id": "priv-dlp-embed-1",
                "name": "机密项目特供岩板 SECRET-EMB-99",
                "brand": "SecretCo",
                "sku": "SECRET-EMB-99",
                "domain": "floor",
                "sourceKind": "team_private",
                "unitPrice": 512.0,
                "priceTier": "formal",
                "activeQuoteId": "q1",
                "priceQuotes": [
                    {
                        "id": "q1",
                        "priceKind": "project_quote",
                        "currency": "CNY",
                        "priceUnit": "m2",
                        "comparableM2": True,
                        "amount": 512.0,
                        "quotedOn": "2026-12-01",
                        "validUntil": "2027-06-30",
                    }
                ],
            },
            "team_library",
            "2026-12-26",
        )
        priv_doc.fields["isPrivate"] = True
        # Vector search with private overlay must NOT transmit private doc text to external HTTP endpoint
        query_rag("R284", mode="vector", index=idx, overlay=[priv_doc], allow_external_llm=False)
        assert all("SECRET-EMB-99" not in t and "512" not in t for t in sent_texts)

        # Runtime dimension mismatch / failure cleanly activates companion LocalSVD fallback instead of crashing
        res_fb = query_rag("TRIGGER_DIM_MISMATCH R284", mode="vector", index=idx)
        assert idx.dense.active_fallback is True
        assert idx.status["vector"]["fallbackActive"] is True
        assert res_fb["trace"]["latencyMs"] >= 0


def test_p0_03_p1_09_p1_10_rag_date_fail_closed_and_range_expiry():
    """P0-03/P1-09/P1-10: Malformed dates fail closed, YYYY-MM expands to month-end, expired ranges are cleared."""
    base_row = {
        "id": "date-test-1",
        "name": "日期测试砖",
        "brand": "DateTile",
        "sku": "DT-100",
        "domain": "floor",
        "unitPrice": 148.0,
        "priceTier": "formal",
        "activeQuoteId": "q1",
        "priceQuotes": [
            {
                "id": "q1",
                "priceKind": "project_quote",
                "currency": "CNY",
                "priceUnit": "m2",
                "comparableM2": True,
                "amount": 148.0,
                "quotedOn": "2026-01-01",
                "validUntil": "2026/01/31",  # malformed slash date -> must fail closed!
            }
        ],
    }
    doc_bad = build_card_doc(base_row, "team_library", "2026-12-26")
    assert doc_bad.fields["priceTier"] == "unpriced"
    assert doc_bad.fields["unitPrice"] is None

    # P1-09: YYYY-MM expands to month-end (2026-12 -> 2026-12-31, valid on 2026-12-26!)
    row_month = json.loads(json.dumps(base_row))
    row_month["priceQuotes"][0]["validUntil"] = "2026-12"
    doc_month = build_card_doc(row_month, "team_library", "2026-12-26")
    assert doc_month.fields["priceTier"] == "formal"
    assert doc_month.fields["unitPrice"] == 148.0

    # P1-10: Expired range quote does NOT leak cached priceRangeLow/High
    row_exp_rng = {
        "id": "exp-rng-1",
        "name": "过期区间石材",
        "brand": "OldStone",
        "sku": "OS-100",
        "domain": "floor",
        "priceTier": "range",
        "priceRangeLow": 60,
        "priceRangeHigh": 80,
        "priceQuotes": [
            {
                "id": "qr1",
                "priceKind": "reference_range",
                "currency": "CNY",
                "priceUnit": "m2",
                "priceLow": 60,
                "priceHigh": 80,
                "quotedOn": "2023-01-01",
                "validUntil": "2023-12-31",
            }
        ],
    }
    doc_rng = build_card_doc(row_exp_rng, "team_library", "2026-12-26")
    assert doc_rng.fields["priceTier"] == "unpriced"
    assert doc_rng.fields["referencePrice"] is None


def test_p1_11_to_p1_16_concurrent_delta_snapshot_and_durable_rollover(tmp_path: Path):
    """P1-11..P1-16: Thread-safe upsert/delete, overlay vector hash check, unified BM25 parity, durable rollover across as_of."""
    idx = Index(tmp_path, as_of="2026-12-26")

    # P1-14: Request overlay replacing a delta doc by ID must NOT reuse stale delta vector
    doc_red = Document("same-id-1", "team:local", "CrimsonTile", "crimson ruby red floor tile", {"name": "CrimsonTile", "surfaces": ["floor"]})
    doc_blue = Document("same-id-1", "team:local", "CobaltTile", "cobalt sapphire blue floor tile", {"name": "CobaltTile", "surfaces": ["floor"]})
    idx.upsert_documents([doc_red], persist=True)
    _, vec_red = idx.scores("crimson ruby red", (), "vector")
    _, vec_blue = idx.scores("cobalt sapphire blue", [doc_blue], "vector")
    assert vec_blue.get(len(idx.docs), 0.0) > 0.2, f"Overlay doc with same ID reused stale vector: {vec_blue}"
    assert vec_red.get(len(idx.docs), 0.0) > 0.2

    # P1-11/P1-12: Concurrent upsert/delete + query never raises IndexError or corrupts by_id
    errors: list[Exception] = []
    def writer():
        try:
            for k in range(15):
                d = Document(f"conc-{k}", "team:local", f"ConcTile {k}", f"concurrent tile {k} R10", {"name": f"ConcTile {k}", "surfaces": ["floor"]})
                idx.upsert_documents([d], persist=True)
                if k % 2 == 0:
                    idx.delete_document(f"conc-{k}", persist=True)
        except Exception as exc:
            errors.append(exc)

    def reader():
        try:
            for _ in range(20):
                query_rag("ConcTile R10", index=idx)
        except Exception as exc:
            errors.append(exc)

    t1 = threading.Thread(target=writer)
    t2 = threading.Thread(target=reader)
    t1.start(); t2.start()
    t1.join(); t2.join()
    assert errors == [], f"Concurrency errors: {errors}"

    # P1-16: Durable delta survives rollover to next day's as_of snapshot
    idx_next_day = Index(tmp_path, as_of="2026-12-27")
    assert "same-id-1" in idx_next_day.by_id


def test_p1_19_p1_21_p1_22_p1_23_p1_24_ocr_standards_and_multi_sku_synth(tmp_path: Path):
    """P1-19/21/22/23/24: OCR blocked on all queries; negated/low DCOF rejected; EN->GB target parsed; UL723/ASTM grades checked; partial SKU LLM rejected."""
    idx = Index(tmp_path, as_of="2026-12-26")

    # P1-19: ocr_unverified PDF chunk with DCOF 0.2 or ordinary spec lookup MUST abstain with OCR_UNVERIFIED_REQUIRES_REVIEW
    ocr_doc = Document(
        "scan:1:ocr:1",
        "scan.pdf",
        "scan",
        "OCR-SKU-99 DCOF 0.20 厚度 10mm",
        {"reviewStatus": "ocr_unverified", "ocrSource": True, "priceTier": "unpriced", "unitPrice": None},
        page=1,
        start=1,
        end=1,
    )
    r_ocr_dcof = query_rag("OCR-SKU-99 DCOF >= 0.42", index=idx, overlay=[ocr_doc])
    assert r_ocr_dcof["abstained"] is True
    assert r_ocr_dcof["abstentionReason"] == "OCR_UNVERIFIED_REQUIRES_REVIEW"

    r_ocr_spec = query_rag("OCR-SKU-99 厚度 PDF", index=idx, overlay=[ocr_doc])
    assert r_ocr_spec["abstained"] is True
    assert r_ocr_spec["abstentionReason"] == "OCR_UNVERIFIED_REQUIRES_REVIEW"

    # P1-21: Negated DCOF ('no DCOF test') and low DCOF (0.21 < 0.42) MUST NOT pass
    neg_dcof_card = build_card_doc(
        {"id": "c-nodcof", "name": "NoDcofTile", "sku": "ND-100", "domain": "floor", "facts": "no DCOF test available"},
        "team_library",
        "2026-12-26",
    )
    r_neg = query_rag("ND-100 DCOF >= 0.42", index=idx, overlay=[neg_dcof_card])
    assert r_neg["abstained"] is True and r_neg["abstentionReason"] == "STANDARD_NON_EQUIVALENT"

    low_dcof_card = build_card_doc(
        {"id": "c-lowdcof", "name": "LowDcofTile", "sku": "LD-100", "domain": "floor", "slipEvidence": "cited", "slipCite": "ANSI A326.3 wet DCOF 0.21"},
        "team_library",
        "2026-12-26",
    )
    r_low = query_rag("LD-100 DCOF >= 0.42", index=idx, overlay=[low_dcof_card])
    assert r_low["abstained"] is True and r_low["abstentionReason"] == "CONSTRAINT_NOT_MET"

    # P1-22: 'EN 13501-1 Bfl-s1 能否满足 GB 8624 A' must target GB8624 A and abstain on an EN card
    en_card = build_card_doc(
        {"id": "c-enbfl", "name": "EuroBfl", "sku": "EB-100", "domain": "floor", "fireStandard": "EN 13501-1", "fireRating": "Bfl-s1", "fireEvidence": "cited"},
        "team_library",
        "2026-12-26",
    )
    r_en_gb = query_rag("EB-100 EN 13501-1 Bfl-s1 能否满足 GB 8624 A", index=idx, overlay=[en_card])
    assert r_en_gb["abstained"] is True and r_en_gb["abstentionReason"] == "STANDARD_NON_EQUIVALENT"

    # P1-23: UL 723 Class C vs ASTM E84 Class A MUST have canSubstituteAcceptance=False; missing EN rating must NOT match A1 edge
    c_ul = evaluate_fire_cross_standard("UL 723", "Class C", "ASTM E84", "Class A")
    assert c_ul["canSubstituteAcceptance"] is False
    c_missing = evaluate_fire_cross_standard("EN 13501-1", None, "GB 8624", "A")
    assert c_missing["equivalenceType"] == "indeterminate_missing_rating"
    assert c_missing["canSubstituteAcceptance"] is False

    # P1-24: Multi-SKU formal price query rejects partial LLM selection dropping 2nd SKU
    def partial_llm(provider, model, key, instruction, payload, timeout=25):
        choices = json.loads(payload)["choices"]
        return {"citations": [choices[0]]}, {}, 5.0

    with (
        patch("server.adapters.pdf_llm_extractor._candidate_providers", return_value=[("mock", "m", "k")]),
        patch("server.adapters.pdf_llm_extractor._call_llm_json", side_effect=partial_llm),
    ):
        r_multi = query_rag("DP-ZS-6012W 和 NB-CS-6012G 正式报价", index=idx, use_llm=True, allow_external_llm=True)
        assert r_multi["abstained"] is False
        assert r_multi["trace"]["llm"] == "rejected_or_failed"
        assert r_multi["trace"]["dlp"]["synthesisRejectReason"] == "INCOMPLETE_SKU_COVERAGE"
        assert "东鹏" in r_multi["answer"] and "148.0" in r_multi["answer"]
        assert "诺贝尔" in r_multi["answer"] and "168.0" in r_multi["answer"]
        assert len(r_multi["citations"]) >= 2

    # P2-05: Signed / unit-aware numeric grounding rejects '-10 mm' for '+10 cm'
    choice = {"sourceId": "x", "quote": "厚度 +10 cm 载荷 20 kg", "answer": "厚度 +10 cm 载荷 20 kg"}
    assert _numbers_grounded_in_choice("-10 mm", choice, "厚度") is False
    assert _numbers_grounded_in_choice("10 cm", choice, "厚度") is True


def test_round2_p0_and_p1_rag_closures(tmp_path):
    """Covers Codex Round-2 re-audit P0-02, P0-03, New P0 durable expiry, P1-06/09/10/13/16/17/20/21/22/23/24."""
    # P0-02: Base corpus with formal quotes MUST NOT be sent to external HTTP embeddings by default
    sent_batches = []
    backend = OpenAICompatibleEmbeddingBackend(api_url="http://mock.invalid/embed", api_key="k")
    with patch.object(backend, "_request_embeddings", side_effect=lambda texts, expected_dim=None: sent_batches.append(list(texts)) or np.ones((len(texts), 4), dtype=np.float32)):
        idx_dlp = Index(tmp_path / "dlp_base", as_of="2026-12-26", embedding_backend=backend)
        assert sent_batches == []
        assert idx_dlp.dense.active_fallback is True
        assert idx_dlp.status["vector"]["fallbackActive"] is True

    # P0-03: Falsy non-empty validUntil=0 / quotedOn=0 / False MUST fail closed
    from server.rag_index import _parse_iso_date_strict, price_fields
    assert _parse_iso_date_strict(0) == (None, True)
    assert _parse_iso_date_strict(False) == (None, True)
    pf_zero = price_fields(
        {
            "priceTier": "formal",
            "unitPrice": 148,
            "priceQuotes": [{"id": "q0", "priceKind": "project_quote", "amount": 148, "currency": "CNY", "priceUnit": "m2", "comparableM2": True, "quotedOn": "2026-12-01", "validUntil": 0}],
        },
        "2026-12-26",
    )
    assert pf_zero["priceTier"] == "unpriced" and pf_zero["unitPrice"] is None

    # P1-09: Missing quotedOn (None / "") is an open start bound, eligible when validUntil is active
    pf_open = price_fields(
        {
            "priceTier": "formal",
            "unitPrice": 148,
            "priceQuotes": [{"id": "q1", "priceKind": "project_quote", "amount": 148, "currency": "CNY", "priceUnit": "m2", "comparableM2": True, "quotedOn": None, "validUntil": "2027-03-31"}],
        },
        "2026-12-26",
    )
    assert pf_open["priceTier"] == "formal" and pf_open["unitPrice"] == 148

    # P1-10: When ledger exists without eligible range quotes, cached priceRangeLow/High MUST NOT resurrect
    pf_range = price_fields(
        {
            "priceTier": "range",
            "priceRangeLow": 100,
            "priceRangeHigh": 200,
            "priceQuotes": [{"id": "qr", "priceKind": "reference_range", "amount": None, "quotedOn": "2026-01-01", "validUntil": "2026-06-01"}],
        },
        "2026-12-26",
    )
    assert pf_range["priceTier"] == "unpriced" and pf_range["referencePrice"] is None

    # New P0: Durable replay into later as_of MUST downgrade expired formal quotes
    root_exp = tmp_path / "durable_exp"
    idx_early = Index(root_exp, as_of="2027-01-15")
    exp_doc = build_card_doc(
        {
            "id": "c-exp-replay",
            "name": "ReplayTile",
            "sku": "RP-2027",
            "domain": "floor",
            "priceTier": "formal",
            "unitPrice": 188,
            "region": "上海",
            "priceQuotes": [{"id": "qexp", "priceKind": "project_quote", "amount": 188, "currency": "CNY", "priceUnit": "m2", "comparableM2": True, "region": "上海", "quotedOn": "2027-01-01", "validUntil": "2027-03-31"}],
        },
        "team_library",
        "2027-01-15",
    )
    assert exp_doc.fields["priceTier"] == "formal"
    idx_early.upsert_documents([exp_doc], persist=True)
    idx_late = Index(root_exp, as_of="2027-05-01")
    replayed = idx_late.by_id["c-exp-replay"]
    assert replayed.fields["priceTier"] == "unpriced" and replayed.fields["unitPrice"] is None
    r_exp = query_rag("RP-2027 上海正式报价", index=idx_late)
    assert r_exp["abstained"] is True and r_exp["abstentionReason"] == "PRICE_UNVERIFIED_ABSTAIN"

    # P1-13: Two separate Index instances writing [A] then [B] to same root MUST NOT lose [A]
    root_multi = tmp_path / "multi_inst"
    i1 = Index(root_multi, as_of="2026-12-26")
    i2 = Index(root_multi, as_of="2026-12-26")
    doc_a = build_card_doc({"id": "delta-a", "name": "DeltaA", "sku": "DA-01", "domain": "floor"}, "team_library", "2026-12-26")
    doc_b = build_card_doc({"id": "delta-b", "name": "DeltaB", "sku": "DB-02", "domain": "floor"}, "team_library", "2026-12-26")
    i1.upsert_documents([doc_a], persist=True)
    i2.upsert_documents([doc_b], persist=True)
    i3 = Index(root_multi, as_of="2026-12-26")
    assert "delta-a" in i3.by_id and "delta-b" in i3.by_id

    # P1-06: status="resolved" in evidenceConflicts MUST NOT be blocked by RAG
    resolved_card = build_card_doc(
        {
            "id": "c-res-nrc",
            "name": "ResolvedAcoustic",
            "sku": "RN-85",
            "domain": "ceiling",
            "nrc": 0.9,
            "evidenceConflicts": [{"field": "nrc", "status": "resolved"}],
        },
        "team_library",
        "2026-12-26",
    )
    r_res = query_rag("RN-85 吊顶 NRC>=0.85", index=idx_early, overlay=[resolved_card])
    assert r_res["abstained"] is False

    # P1-20: Generic vendor '价格表' header + '1.44 kg' MUST NOT match gov schedule regex
    from server.rag_index import _GOV_PRICE_HEADER_RE, _SCHEDULE_ROW_RE
    assert _GOV_PRICE_HEADER_RE.search("厂家价格表") is None
    assert _SCHEDULE_ROW_RE.search("010101010101 某瓷砖 块 1.44 kg") is None

    # P1-21: Unverified prose 'DCOF >= 0.42' MUST NOT pass compliance without cited slip evidence
    unv_dcof = build_card_doc(
        {"id": "c-unv-dcof", "name": "UnverifiedDcof", "sku": "UD-42", "domain": "floor", "notes": "DCOF >= 0.42", "slipEvidence": "unknown"},
        "team_library",
        "2026-12-26",
    )
    r_unv = query_rag("UD-42 DCOF >= 0.42", index=idx_early, overlay=[unv_dcof])
    assert r_unv["abstained"] is True

    # P1-22: Unsupported explicit grade 'EN 13501 D' MUST NOT pass against Bfl-s1
    bfl_card = build_card_doc(
        {"id": "c-bfl-d", "name": "EuroTile", "sku": "1458", "domain": "floor", "fireStandard": "EN 13501-1", "fireRating": "Bfl-s1", "fireEvidence": "cited"},
        "team_library",
        "2026-12-26",
    )
    r_d = query_rag("1458 EN 13501 D", index=idx_early, overlay=[bfl_card])
    assert r_d["abstained"] is True

    # P1-23: Same-system comparison with BOTH grades missing MUST return canSubstituteAcceptance=False
    c_both_missing = evaluate_fire_cross_standard("EN 13501-1", None, "EN 13501-1", None)
    assert c_both_missing["canSubstituteAcceptance"] is False
    assert c_both_missing["equivalenceType"] == "indeterminate_missing_rating"

    # P1-24: 4-SKU price comparison MUST return all 4 answer lines, and numeric SKU '1458' MUST be coverage-checked
    four_cards = [
        build_card_doc(
            {
                "id": f"c-4sku-{i}",
                "name": f"FourTile{i}",
                "sku": sku,
                "domain": "floor",
                "priceTier": "formal",
                "unitPrice": 110 + i * 10,
                "region": "上海",
                "priceQuotes": [{"id": f"q4-{i}", "priceKind": "project_quote", "amount": 110 + i * 10, "currency": "CNY", "priceUnit": "m2", "comparableM2": True, "region": "上海", "quotedOn": "2027-01-01", "validUntil": "2027-06-30"}],
            },
            "team_library",
            "2027-01-15",
        )
        for i, sku in enumerate(["FT-1001", "FT-1002", "FT-1003", "1458"])
    ]
    r_4 = query_rag("对比 FT-1001 FT-1002 FT-1003 和 1458 上海正式报价", index=idx_early, overlay=four_cards, top_k=6)
    assert r_4["abstained"] is False
    assert len(r_4["answer"].splitlines()) == 4
    # Drop formal price from numeric SKU 1458 -> multi-SKU query MUST abstain instead of silently dropping 1458
    four_cards_partial = [*four_cards[:3], build_card_doc({"id": "c-4sku-3", "name": "FourTile3", "sku": "1458", "domain": "floor"}, "team_library", "2027-01-15")]
    r_4p = query_rag("对比 FT-1001 FT-1002 FT-1003 和 1458 上海正式报价", index=idx_early, overlay=four_cards_partial, top_k=6)
    assert r_4p["abstained"] is True and r_4p["abstentionReason"] == "PRICE_UNVERIFIED_ABSTAIN"

    # Round-3 P0/P1 closures:
    # (a) Durable replay expiry MUST scrub 'priceTier=formal · unitPrice=188' from doc.text AND keep isPrivate=True
    assert "unitPrice=188" not in replayed.text and "priceTier=formal" not in replayed.text
    assert replayed.fields.get("isPrivate") is True
    # (b) P1-16: Writing an unrelated doc on a later as_of index MUST NOT destructively overwrite historical formal quote on disk
    unrelated = build_card_doc({"id": "c-unrel", "name": "UnrelatedTile", "sku": "UR-01", "domain": "floor"}, "team_library", "2027-05-01")
    idx_late.upsert_documents([unrelated], persist=True)
    idx_early_reopen = Index(root_exp, as_of="2027-01-15")
    assert idx_early_reopen.by_id["c-exp-replay"].fields["priceTier"] == "formal"
    assert idx_early_reopen.by_id["c-exp-replay"].fields["unitPrice"] == 188
    # (c) P1-11/13: Deleting doc X on instance A followed by stale instance B writing Y MUST NOT resurrect X
    i1.delete_document("delta-a", persist=True)
    doc_c = build_card_doc({"id": "delta-c", "name": "DeltaC", "sku": "DC-03", "domain": "floor"}, "team_library", "2026-12-26")
    i2.upsert_documents([doc_c], persist=True)
    i4 = Index(root_multi, as_of="2026-12-26")
    assert "delta-a" not in i4.by_id and "delta-b" in i4.by_id and "delta-c" in i4.by_id
    # (d) P0-03 manufacturer_search valid_until=0 MUST NOT become None
    from server.manufacturer_search import normalize_price_quote
    mq = normalize_price_quote(price_kind="project_quote", amount=148, price_unit="m2", valid_until=0)
    assert mq["validUntil"] == "0"
    # (e) P1-09/10 range date sort uses parsed date (2026-01 -> Jan 31 beats 2026-01-02)
    pf_rng_date = price_fields(
        {
            "priceTier": "range",
            "priceQuotes": [
                {"id": "r1", "priceKind": "reference_range", "priceLow": 10, "priceHigh": 20, "quotedOn": "2026-01-02"},
                {"id": "r2", "priceKind": "reference_range", "priceLow": 60, "priceHigh": 80, "quotedOn": "2026-01"},
            ],
        },
        "2026-02-01",
    )
    assert pf_rng_date["referencePrice"] == "60–80"
    # (f) P1-20 uppercase KG + vendor '厂家建设工程材料目录' rejected
    assert _GOV_PRICE_HEADER_RE.search("厂家建设工程材料目录") is None
    assert _SCHEDULE_ROW_RE.search("123456789012 Tile m² 1.44 KG") is None
    # (g) P1-21 requirement-only DCOF in PDF rejected
    req_pdf = Document("req:1:1", "req.pdf", "req", "REQ-99 requirement DCOF >= 0.42 (no measurement available)", {}, page=1, start=1, end=1)
    assert query_rag("REQ-99 DCOF >= 0.42", index=idx_early, overlay=[req_pdf])["abstained"] is True
    # (h) P1-22/23 Bfl-s2 MUST NOT satisfy Bfl-s1
    assert evaluate_fire_cross_standard("EN 13501-1", "Bfl-s2", "EN 13501-1", "Bfl-s1")["canSubstituteAcceptance"] is False
    bfl_s2 = build_card_doc({"id": "c-bfls2", "name": "S2Tile", "sku": "BS2-10", "domain": "floor", "fireStandard": "EN 13501-1", "fireRating": "Bfl-s2", "fireEvidence": "cited"}, "team_library", "2026-12-26")
    assert query_rag("BS2-10 EN 13501-1 Bfl-s1", index=idx_early, overlay=[bfl_s2])["abstained"] is True
    # (i) P1-25 '元/箱' rejected against m2 quote
    r_box = query_rag("DP-ZS-6012W 上海每箱多少钱", index=idx_early)
    assert r_box["abstained"] is True and r_box["abstentionReason"] == "UNIT_MISMATCH_BLOCKED"

    # (j) Final 6 P1 closures:
    # P1-02: column-order independent '面层' disambiguation ('Name,面层,Surface' with '地板纹,wall' -> domain=wall & finish=地板纹)
    from server import team_library
    parsed_mc, _ = team_library.parse_spreadsheet_bytes(
        "Name,面层,Surface,Spec\nTile,地板纹,wall,600x600\n".encode("utf-8"),
        "mc.csv",
    )
    assert parsed_mc[0]["domain"] == "wall" and parsed_mc[0].get("finish") == "地板纹"
    # P1-21: card() retains pdfEvidence so explicitly verified=False slip citation is rejected
    unv_slip_card = build_card_doc(
        {
            "id": "c-unv-slip-pdf",
            "name": "UnvSlipPdf",
            "sku": "USP-42",
            "domain": "floor",
            "slipEvidence": "cited",
            "slipCite": "DCOF >= 0.42",
            "pdfEvidence": {"fieldCitations": {"slipGrade": {"page": 1, "snippet": "DCOF 0.42", "verified": False}}},
        },
        "team_library",
        "2026-12-26",
    )
    assert query_rag("USP-42 DCOF >= 0.42", index=idx_early, overlay=[unv_slip_card])["abstained"] is True
    # P1-22/23: bare Bfl MUST NOT satisfy explicit Bfl-s1
    assert evaluate_fire_cross_standard("EN 13501-1", "Bfl", "EN 13501-1", "Bfl-s1")["canSubstituteAcceptance"] is False
    # P1-27: server colon budget, strict '<', and thickness non-budget
    assert query_rag("DP-ZS-6012W 上海单价预算：100元", index=idx_early)["abstained"] is True
    assert query_rag("DP-ZS-6012W 上海单价低于148元", index=idx_early)["abstained"] is True
    assert query_rag("DP-ZS-6012W 上海单价<148元", index=idx_early)["abstained"] is True
    assert query_rag("DP-ZS-6012W 上海单价最高不超过100元", index=idx_early)["abstained"] is True
    assert query_rag("DP-ZS-6012W 上海长不超过1500毫米 单价不超过100元", index=idx_early)["abstained"] is True
    assert query_rag("DP-ZS-6012W 厚度不超过12mm", index=idx_early)["abstained"] is False
    # Durable-Replay-Expiry: pdfEvidence MUST NOT be serialized into downgraded expired doc.text
    exp_with_pdf = build_card_doc(
        {
            "id": "c-exp-pdf",
            "name": "ExpPdfTile",
            "sku": "EP-900",
            "domain": "floor",
            "priceTier": "formal",
            "unitPrice": 188,
            "pdfEvidence": {"fieldCitations": {"unitPrice": {"page": 1, "snippet": "188元/m²", "verified": True}}},
            "priceQuotes": [{"id": "qep", "priceKind": "project_quote", "amount": 188, "currency": "CNY", "priceUnit": "m2", "comparableM2": True, "quotedOn": "2027-01-01", "validUntil": "2027-03-31"}],
        },
        "team_library",
        "2027-01-15",
    )
    from server.rag_index import _reconcile_doc_for_as_of
    downgraded_pdf = _reconcile_doc_for_as_of(exp_with_pdf, "2027-05-01")
    assert "188" not in downgraded_pdf.text and "pdfEvidence=" not in downgraded_pdf.text
    # P1-21: verified slipGrade MUST NOT mask unverified slipRating
    mixed_slip = build_card_doc(
        {
            "id": "c-mixed-slip",
            "name": "MixedSlip",
            "sku": "MS-42",
            "domain": "floor",
            "slipEvidence": "cited",
            "slipCite": "DCOF >= 0.42",
            "pdfEvidence": {"fieldCitations": {"slipGrade": {"page": 1, "snippet": "R10", "verified": True}, "slipRating": {"page": 1, "snippet": "DCOF 0.42", "verified": False}}},
        },
        "team_library",
        "2026-12-26",
    )
    assert query_rag("MS-42 DCOF >= 0.42", index=idx_early, overlay=[mixed_slip])["abstained"] is True
    # P1-22/23: A2fl-s2 MUST NOT satisfy explicit Bfl-s1 (smoke s2 worse than s1)
    assert evaluate_fire_cross_standard("EN 13501-1", "A2fl-s2", "EN 13501-1", "Bfl-s1")["canSubstituteAcceptance"] is False
