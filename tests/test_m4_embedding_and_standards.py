"""M4 MIC-231 [RAG-1] tests: pluggable EmbeddingBackend (with offline fallback) & building standards knowledge graph."""
from __future__ import annotations

from pathlib import Path

from server.rag_engine import query_rag
from server.rag_index import (
    BilingualConceptSVD,
    Index,
    LocalSVD,
    OpenAICompatibleEmbeddingBackend,
    create_embedding_backend,
)
from server.standards_graph import (
    evaluate_fire_cross_standard,
    evaluate_slip_cross_standard,
    load_standards_graph,
)


def test_embedding_backend_factory_and_offline_fallback(tmp_path: Path):
    """MIC-231: pluggable EmbeddingBackend supports char-tfidf-svd, bilingual-concept-svd, and HTTP offline fallback."""
    assert isinstance(create_embedding_backend("char-tfidf-svd"), LocalSVD)
    assert isinstance(create_embedding_backend("bilingual-concept-svd"), BilingualConceptSVD)

    # Unconfigured HTTP backend (`bge-m3` / `text-embedding-3-small`) gracefully falls back to LocalSVD offline
    http_bge = create_embedding_backend("bge-m3")
    assert isinstance(http_bge, OpenAICompatibleEmbeddingBackend)
    assert http_bge.model == "bge-m3"

    idx = Index(tmp_path, as_of="2026-12-18", embedding_backend=http_bge)
    vec_meta = idx.status["vector"]
    assert vec_meta["backend"] == "http:bge-m3"
    assert vec_meta["fallbackActive"] is True
    assert vec_meta["effectiveBackend"] == "char-tfidf-svd"
    assert vec_meta["dimensions"] == 96

    # Reload from disk preserves fallback & retrieval cleanly
    idx_reload = Index(tmp_path, as_of="2026-12-18", embedding_backend=create_embedding_backend("bge-m3"))
    assert idx_reload.hit is True
    res = query_rag("R284 箱规", index=idx_reload)
    assert res["abstained"] is False and res["citations"]


def test_bilingual_concept_svd_isolates_cache_key_and_retrieves_cross_lingual(tmp_path: Path):
    """MIC-231: bilingual-concept-svd uses an isolated disk cache key and aligns cross-lingual queries."""
    idx_base = Index(tmp_path, as_of="2026-12-18", embedding_backend="char-tfidf-svd")
    idx_bi = Index(tmp_path, as_of="2026-12-18", embedding_backend="bilingual-concept-svd")
    assert idx_base.key != idx_bi.key
    assert idx_bi.status["vector"]["backend"] == "bilingual-concept-svd"

    res = query_rag("matte porcelain floor tile R10", mode="vector", index=idx_bi)
    assert res["citations"], "Expected vector retrieval hits for cross-lingual English porcelain query"


def test_standards_graph_fire_and_slip_distinguish_screening_vs_acceptance():
    """MIC-231: standards graph never claims cross-jurisdiction acceptance equivalence."""
    graph = load_standards_graph()
    assert graph["schemaVersion"] == "materia-standards-graph-v1"

    # EN 13501-1 A1fl -> GB 8624 A: screening reference only, requires domestic reinspection
    en_to_gb = evaluate_fire_cross_standard("EN 13501-1", "A1fl", "GB 8624", "A")
    assert en_to_gb["sameSystem"] is False
    assert en_to_gb["canSubstituteAcceptance"] is False
    assert en_to_gb["equivalenceType"] == "screening_reference_only"
    assert en_to_gb["requiresLocalReinspection"] is True
    assert "GB 8624" in en_to_gb["domesticAction"]

    # ASTM E84 Class A -> GB 8624 A & EN 13501 A1: strictly non-equivalent
    astm_to_gb = evaluate_fire_cross_standard("ASTM E84", "Class A", "GB 8624", "A")
    assert astm_to_gb["canSubstituteAcceptance"] is False
    assert astm_to_gb["equivalenceType"] == "non_equivalent_acceptance"
    assert astm_to_gb["requiresLocalReinspection"] is True

    astm_to_en = evaluate_fire_cross_standard("ASTM E84", "Class A", "EN 13501-1", "A1")
    assert astm_to_en["canSubstituteAcceptance"] is False
    assert astm_to_en["equivalenceType"] == "non_equivalent_acceptance"

    # Same system passes equivalence check
    same = evaluate_fire_cross_standard("GB 8624-2012", "A", "GB 8624", "A")
    assert same["sameSystem"] is True and same["canSubstituteAcceptance"] is True

    # Slip DIN 51130 R10/R11 -> DCOF / PTV: screening reference only, never acceptance substitute
    slip_dcof = evaluate_slip_cross_standard("R10", "DCOF", 0.42)
    assert slip_dcof["canSubstituteAcceptance"] is False
    assert slip_dcof["equivalenceType"] == "screening_reference_only"
    assert slip_dcof["requiresLocalReinspection"] is True
    assert "0.42" in slip_dcof["screeningNote"]

    slip_ptv = evaluate_slip_cross_standard("R11", "PTV", 36)
    assert slip_ptv["canSubstituteAcceptance"] is False
    assert slip_ptv["equivalenceType"] == "screening_reference_only"
    assert "36" in slip_ptv["screeningNote"]


def test_rag_engine_cross_standard_abstention_with_graph_trace(tmp_path: Path):
    """MIC-231: query_rag triggers STANDARD_NON_EQUIVALENT and attaches structured standardComparison trace."""
    from server.rag_index import card as build_card_doc

    idx = Index(tmp_path, as_of="2026-12-18")

    # 1) Fire cross-standard: Rockfon Sonar (ASTM E84 Class A) asked for GB 8624 A级 -> non_equivalent_acceptance
    r_fire_astm_gb = query_rag("Sonar GB 8624 A级", index=idx)
    assert r_fire_astm_gb["abstained"] is True
    assert r_fire_astm_gb["abstentionReason"] == "STANDARD_NON_EQUIVALENT"
    comp1 = r_fire_astm_gb["trace"]["standardComparison"]
    assert comp1 is not None
    assert comp1["sourceStandard"] == "ASTME84"
    assert comp1["targetStandard"] == "GB8624"
    assert comp1["canSubstituteAcceptance"] is False
    assert comp1["requiresLocalReinspection"] is True
    assert comp1["equivalenceType"] == "non_equivalent_acceptance"
    assert "送检" in r_fire_astm_gb["answer"]

    # 2) Fire cross-standard: EN 13501-1 A1fl card asked for GB 8624 A级 -> screening_reference_only (still abstains!)
    en_card = build_card_doc(
        {
            "id": "priv-en-a1fl-01",
            "name": "EuroStone EN-A1FL 哑光通体砖",
            "brand": "EuroStone",
            "sku": "ES-A1FL-600",
            "domain": "floor",
            "fireRating": "A1fl",
            "fireStandard": "EN 13501-1",
            "fireEvidence": "cited",
            "spec": "600×600×10mm",
        },
        "team_library",
        "2026-12-18",
    )
    r_fire_en_gb = query_rag("ES-A1FL-600 GB 8624 A级", index=idx, overlay=[en_card])
    assert r_fire_en_gb["abstained"] is True
    assert r_fire_en_gb["abstentionReason"] == "STANDARD_NON_EQUIVALENT"
    comp_en = r_fire_en_gb["trace"]["standardComparison"]
    assert comp_en["sourceStandard"] == "EN13501"
    assert comp_en["targetStandard"] == "GB8624"
    assert comp_en["equivalenceType"] == "screening_reference_only"
    assert comp_en["canSubstituteAcceptance"] is False
    assert comp_en["requiresLocalReinspection"] is True

    # 3) Fire cross-standard: Tavola ASTM E84 asked for EN 13501 A1
    r_fire_astm = query_rag("Tavola ASTM E84 能否满足 EN 13501 A1", index=idx)
    assert r_fire_astm["abstained"] is True
    assert r_fire_astm["abstentionReason"] == "STANDARD_NON_EQUIVALENT"
    comp2 = r_fire_astm["trace"]["standardComparison"]
    assert comp2["equivalenceType"] == "non_equivalent_acceptance"
    assert comp2["canSubstituteAcceptance"] is False

    # 4) Slip cross-standard: R284 (DIN 51130 R10) asked for ANSI A326.3 DCOF >= 0.42 & BS 7976 PTV >= 36
    r_dcof = query_rag("R284 地面 DCOF >= 0.42 验收", index=idx)
    assert r_dcof["abstained"] is True
    assert r_dcof["abstentionReason"] == "STANDARD_NON_EQUIVALENT"
    comp3 = r_dcof["trace"]["standardComparison"]
    assert comp3["domain"] == "slip"
    assert comp3["targetStandard"] == "DCOF"
    assert comp3["canSubstituteAcceptance"] is False
    assert comp3["equivalenceType"] == "screening_reference_only"

    r_ptv = query_rag("R284 地面 BS 7976 PTV 36", index=idx)
    assert r_ptv["abstained"] is True
    assert r_ptv["abstentionReason"] == "STANDARD_NON_EQUIVALENT"
    assert r_ptv["trace"]["standardComparison"]["targetStandard"] == "PTV"
