"""Tests for MIC-227 / KB-1: cross-source SKU canonicalizer & physical-spec conflict arbitration."""
from __future__ import annotations

from itertools import permutations
import json
from pathlib import Path

from server.kb_canonicalizer import canonical_sku_key, normalize_brand, normalize_sku, normalize_spec_dimensions
from server.manufacturer_search import normalize_price_quote
from server.team_library import merge_team_cards


def _three_source_marazzi():
    pdf_card = {
        "id": "pdfllm-floor-4aff789353c8-00",
        "domain": "floor",
        "name": "Concept Bianco 60x60",
        "sourceKind": "team_private",
        "brand": "Marazzi Group",
        "sku": "R284",
        "spec": "60x60cm",
        "thickness": "9.5 mm",
        "packSizeM2": 1.08,
        "packUnit": "箱",
        "slipGrade": "R10",
        "fireRating": "待补充",
        "unitPrice": None,
        "priceTier": None,
        "priceBasis": "待询价",
        "priceQuotes": [],
        "brochureTitle": "marazzi_it_packing.pdf",
        "sourceUrl": "https://www.marazzi.it/pdf_generator/?id_website=4&id_collection=434",
        "sources": [{"title": "Marazzi PDF P.3", "url": "https://www.marazzi.it/pdf_generator/?id_website=4&id_collection=434", "kind": "公开 PDF 手册"}],
        "pdfEvidence": {
            "page": 3,
            "layoutKind": "llm_structured_pdf",
            "fieldCitations": {
                "thickness": {"page": 3, "snippet": "MM 9,5", "verified": True},
                "packSizeM2": {"page": 3, "snippet": "1,08", "verified": True},
                "slipGrade": {"page": 3, "snippet": "R10", "verified": True},
            },
        },
        "provenance": {},
    }
    csv_quote = normalize_price_quote(
        price_kind="project_quote",
        amount=188.0,
        price_unit="m2",
        currency="CNY",
        region="上海",
        quoted_on="2026-12-01",
        valid_until="2027-06-30",
        tax_mode="included",
        min_order_qty="25 m²",
        source_label="商家报价单 CSV",
    )
    csv_card = {
        "id": "team-floor-marazzi-r284",
        "domain": "floor",
        "name": "Marazzi Concept Bianco 哑光地砖",
        "sourceKind": "team_private",
        "brand": "MARAZZI",
        "sku": "r284",
        "spec": "600×600 mm",
        "thickness": "10 mm",  # Intentional physical conflict vs PDF P.3 (9.5 mm)
        "packSizeM2": 1.08,
        "packUnit": "箱",
        "slipGrade": "R10",
        "fireRating": "待补充",
        "unitPrice": 188.0,
        "priceTier": "formal",
        "priceBasis": "已核验报价",
        "priceQuotes": [csv_quote],
        "sources": [{"title": "上海经销商报价表", "url": None, "kind": "团队报价表"}],
        "provenance": {},
    }
    web_pub_quote = normalize_price_quote(
        price_kind="wholesale_reference",
        amount=162.0,
        price_unit="m2",
        currency="CNY",
        region="全国",
        quoted_on="2026-11-15",
        tax_mode="included",
        source_label="官网公开参考",
        source_url="https://www.marazzi.it/collections/concept/",
    )
    web_card = {
        "id": "web-floor-marazzi-r284",
        "domain": "floor",
        "name": "Concept Bianco",
        "sourceKind": "web_manufacturer",
        "brand": "Marazzi Ceramics",
        "sku": "R-284",
        "spec": "600x600mm",
        "thickness": "9.5mm",
        "packSizeM2": None,
        "packUnit": "待补充",
        "slipGrade": "R10",
        "fireRating": "A1fl",  # Only web provides fireRating -> should fill without conflict
        "unitPrice": 162.0,
        "priceTier": "public",
        "priceBasis": "公开参考",
        "priceQuotes": [web_pub_quote],
        "sourceUrl": "https://www.marazzi.it/collections/concept/",
        "sources": [{"title": "Marazzi Official Product Page", "url": "https://www.marazzi.it/collections/concept/", "kind": "品牌官网"}],
        "provenance": {},
    }
    return [pdf_card, csv_card, web_card]


def test_normalizers_handle_brand_suffixes_sku_separators_and_cm_mm_dims():
    assert normalize_brand("Marazzi Group") == normalize_brand("MARAZZI") == normalize_brand("Marazzi Ceramics") == "marazzi"
    assert normalize_brand("东鹏瓷砖有限公司") == normalize_brand("东鹏") == "东鹏"
    assert normalize_sku("R-284") == normalize_sku("r284") == "r284"
    assert normalize_sku("TEAM-123456") == ""
    assert normalize_spec_dimensions("60x60cm") == normalize_spec_dimensions("600×600 mm") == "600x600"
    assert normalize_spec_dimensions("1200*600mm") == normalize_spec_dimensions("600×1200 mm") == "600x1200"


def test_three_source_merge_preserves_citations_detects_conflicts_and_is_permutation_invariant():
    cards = _three_source_marazzi()
    baseline_merged = None

    for perm in permutations(cards):
        merged_list = merge_team_cards(list(perm))
        assert len(merged_list) == 1
        m = merged_list[0]

        # All 3 sources & PDF citations preserved
        assert len(m["sources"]) == 3
        assert m["pdfEvidence"]["page"] == 3
        assert m["pdfEvidence"]["fieldCitations"]["thickness"]["verified"] is True
        assert m["fireRating"] == "A1fl"  # filled from web source without conflict
        assert m["packSizeM2"] == 1.08

        # Physical thickness conflict (9.5 mm vs 10 mm) explicitly captured with page/source claims
        conflicts = m.get("evidenceConflicts") or []
        thick_cf = [c for c in conflicts if c["field"] == "thickness"]
        assert len(thick_cf) == 1
        assert set(thick_cf[0]["values"]) == {"9.5 mm", "10 mm"}
        pages = {cl["page"] for cl in thick_cf[0]["claims"]}
        assert 3 in pages
        assert m["provenance"]["thickness"]["state"] == "pending"

        # 4-tier price ledger strictly decoupled & row-order independent (2026-12-01 formal beats 2026-11-15 public)
        assert len(m["priceQuotes"]) == 2
        assert m["unitPrice"] == 188.0
        assert m["priceTier"] == "formal"
        assert m["moq"] == "25 m²"

        if baseline_merged is None:
            baseline_merged = m
        else:
            assert m["id"] == baseline_merged["id"]
            assert m["unitPrice"] == baseline_merged["unitPrice"]
            assert m["priceTier"] == baseline_merged["priceTier"]
            assert m["activeQuoteId"] == baseline_merged["activeQuoteId"]
            assert m["thickness"] == baseline_merged["thickness"]
            assert m["fireRating"] == baseline_merged["fireRating"]
            assert len(m["evidenceConflicts"]) == len(baseline_merged["evidenceConflicts"])


def test_different_dimensions_of_same_sku_never_falsely_merge():
    c60 = {"id": "m-60", "domain": "floor", "brand": "Marazzi", "sku": "R284", "spec": "600x600mm", "name": "A", "priceQuotes": []}
    c30 = {"id": "m-30", "domain": "floor", "brand": "Marazzi", "sku": "R284", "spec": "300x600mm", "name": "B", "priceQuotes": []}
    assert canonical_sku_key(c60) != canonical_sku_key(c30)
    assert len(merge_team_cards([c60, c30])) == 2


def test_42_real_phase1_skus_have_zero_false_merges():
    path = Path(__file__).resolve().parents[1] / "verification" / "phase1_samples" / "ingested_real_tile_stone_skus_v1.json"
    items = json.loads(path.read_text(encoding="utf-8"))["items"]
    assert len(items) == 42
    merged = merge_team_cards(items)
    assert len(merged) == 42
