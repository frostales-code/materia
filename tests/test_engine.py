"""Synthetic arithmetic regression; not real project or market-price validation."""
from copy import deepcopy
from decimal import Decimal
import pytest
from server.engine import estimate_project, compare_project


def material(**changes):
    base = dict(id="m", revision=1, name="SYNTHETIC tile", category="tile", unit="m2", pack_size="1.44", pack_unit="pack", coverage_rate=None, coverage_basis=None, coat_count=None)
    return dict(base, **changes)


def quote(**changes):
    base = dict(id="q", revision=1, material_id="m", material_revision=1, supplier_id="s", unit_price="100", price_unit="m2", price_kind="project_quote", quoted_on="2026-09-01", valid_until="2026-10-31", currency="CNY", region="synthetic-region", moq="0", tiers=[], tax_mode="included", tax_rate=None, freight="0", scope="material", status="approved")
    return dict(base, **changes)


def line(**changes):
    base = dict(id="l", material_id="m", quote_id="q", quote_revision=1, quantity="20", unit="m2", waste_rate="0.08", merge_group="", batch="", delivery_batch="", purchase_override=None)
    return dict(base, **changes)


def project(lines=None, **changes):
    base = dict(id="p", revision=1, as_of="2026-09-30", region="synthetic-region", estimate_mode="project_quote", cost_boundary="material", lines=lines if lines is not None else [line()])
    return dict(base, **changes)


def test_e01_paint_per_coat_and_independent_primer_topcoat():
    primer = material(id="primer", category="paint", unit="L", pack_size="5", coverage_rate="10", coverage_basis="per_coat", coat_count=1)
    topcoat = material(id="topcoat", category="paint", unit="L", pack_size="5", coverage_rate="12", coverage_basis="per_coat", coat_count=2)
    quotes = [quote(id="qp", material_id="primer", price_unit="pack", unit_price="100"), quote(id="qt", material_id="topcoat", price_unit="pack", unit_price="200")]
    lines = [line(id="lp", material_id="primer", quote_id="qp", quantity="54", waste_rate="0.10"), line(id="lt", material_id="topcoat", quote_id="qt", quantity="54", waste_rate="0.10")]
    result = estimate_project(project(lines), [primer, topcoat], quotes)
    assert result["total"] == "600.00"
    assert Decimal(result["groups"][0]["required_quantity"]) == Decimal("5.94")
    assert Decimal(result["groups"][1]["required_quantity"]) == Decimal("9.9")
    assert [g["pack_count"] for g in result["groups"]] == ["2", "2"]


def test_e02_complete_system_not_multiplied_twice():
    m = material(category="paint", unit="L", pack_size="5", coverage_rate="6", coverage_basis="complete_system", coat_count=2)
    result = estimate_project(project([line(quantity="54", waste_rate="0.10")]), [m], [quote(price_unit="pack", unit_price="200")])
    assert Decimal(result["groups"][0]["required_quantity"]) == Decimal("9.9")
    assert result["total"] == "400.00"


def test_e03_merge_once_and_allocations_conserve():
    p = project([line(id="a", quantity="11", merge_group="shared"), line(id="b", quantity="9", merge_group="shared")])
    result = estimate_project(p, [material()], [quote()])
    assert len(result["groups"]) == 1
    group = result["groups"][0]
    assert group["pack_count"] == "15"
    assert result["total"] == "2160.00"
    assert [a["amount"] for a in group["allocations"]] == ["1188.00", "972.00"]
    assert sum(Decimal(l["amount"]) for l in result["lines"]) == Decimal(result["total"])
    p["lines"][1]["batch"] = "different"
    separated = estimate_project(p, [material()], [quote()])
    assert separated["total"] == "2304.00"
    assert len(separated["groups"]) == 2


def test_e04_board_theoretical_lower_bound_requires_manual_count():
    m = material(category="board", pack_size="2.9768", pack_unit="piece")
    q = quote(price_unit="pack", unit_price="100")
    p = project([line(quantity="2.24", waste_rate="0")])
    result = estimate_project(p, [m], [q])
    assert result["groups"][0]["theoretical_minimum"] == "1"
    assert result["groups"][0]["purchase_quantity"] is None
    assert result["total"] is None
    p["lines"][0]["purchase_override"] = "2"
    manual = estimate_project(p, [m], [q])
    assert manual["total"] == "200.00"
    assert manual["groups"][0]["pack_count"] == "2"


def test_e05_installed_system_tax_freight_no_double_installation():
    p = project([line(quantity="100", waste_rate="0")], cost_boundary="installed")
    q = quote(unit_price="120", scope="installed", tax_mode="excluded", tax_rate="0.10", freight="500")
    result = estimate_project(p, [material(pack_size=None)], [q])
    assert result["total"] == "13750.00"
    assert result["groups"][0]["breakdown"] == {"material_or_system": "12000.00", "freight": "500.00", "tax": "1250.00"}
    q["freight"] = None
    partial = estimate_project(p, [material(pack_size=None)], [q])
    assert partial["total"] is None and partial["known_subtotal"] == "13200.00"
    assert partial["status"] == "partial"


def test_e06_tier_selected_after_pack_rounding():
    result = estimate_project(project([line(quantity="34.5")]), [material()], [quote(unit_price="110", tiers=[dict(min_quantity="36", unit_price="100")])])
    group = result["groups"][0]
    assert Decimal(group["required_quantity"]) == Decimal("37.26")
    assert group["pack_count"] == "26"
    assert Decimal(group["purchase_quantity"]) == Decimal("37.44")
    assert result["total"] == "3744.00"


def test_e07_expired_quote_only_explicit_reference_mode():
    q = quote(valid_until="2026-09-15", last_fetched_at="2026-09-30")
    result = estimate_project(project(), [material()], [q])
    assert result["status"] == "blocked" and result["total"] is None
    reference = estimate_project(project(estimate_mode="reference"), [material()], [q])
    assert reference["status"] == "complete"
    assert "采用过期报价作为历史参考" in reference["warnings"]


@pytest.mark.parametrize("value", ["-1", "NaN", "Infinity", "-Infinity", "bogus", True, "1e10000"])
def test_invalid_numbers_fail_safely(value):
    with pytest.raises(ValueError):
        estimate_project(project([line(quantity=value)]), [material()], [quote()])


def test_version_review_units_and_region_gate_cost():
    for changed in [quote(revision=2), quote(status="pending"), quote(price_unit="L"), quote(region="elsewhere"), quote(price_kind="reference"), quote(valid_until=None)]:
        result = estimate_project(project(), [material()], [changed])
        assert result["status"] == "blocked"
        assert result["total"] is None


def test_unknown_tax_not_zero_and_shipping_once_per_order():
    p = project([line(id="a", quantity="10", waste_rate="0"), line(id="b", quantity="10", waste_rate="0")], cost_boundary="landed")
    q = quote(freight="50", tax_mode="unknown")
    result = estimate_project(p, [material(pack_size=None)], [q])
    assert result["known_subtotal"] == "2050.00"
    assert result["total"] is None
    assert sum(Decimal(g["breakdown"]["freight"]) for g in result["groups"]) == Decimal("50")
    assert all(g["breakdown"]["tax"] is None for g in result["groups"])
    q["tax_mode"] = "included"
    assert estimate_project(p, [material(pack_size=None)], [q])["total"] == "2050.00"


def test_pack_moq_and_tier_basis_pack_count():
    q = quote(price_unit="pack", unit_price="20", moq="20.5", tiers=[dict(min_quantity="21", unit_price="10")])
    result = estimate_project(project([line(quantity="1", waste_rate="0")]), [material()], [q])
    assert result["groups"][0]["pack_count"] == "21"
    assert result["total"] == "210.00"


def test_compare_only_same_material_and_eligible_conditions():
    quotes = [quote(), quote(id="wrong-region", region="other"), quote(id="wrong-spec", material_id="different"), quote(id="old", valid_until="2026-09-15")]
    comparison = compare_project(project(), [material()], quotes)
    candidates = comparison["lines"][0]["candidates"]
    assert len(candidates) == 3
    assert {c["quote_id"]: c["eligible"] for c in candidates} == {"q": True, "wrong-region": False, "old": False}
    assert all(c["reasons"] for c in candidates if not c["eligible"])


def test_many_tiny_allocations_are_nonnegative_and_conserve():
    lines = [line(id=str(i), quantity="1", waste_rate="0", merge_group="all") for i in range(200)]
    result = estimate_project(project(lines), [material(pack_size=None)], [quote(unit_price="0.00003")])
    parts = [Decimal(item["amount"]) for item in result["groups"][0]["allocations"]]
    assert min(parts) >= 0
    assert sum(parts) == Decimal(result["total"]) == Decimal("0.01")


def test_zero_quantity_does_not_trigger_moq_shipping_or_unknown_fees():
    result = estimate_project(project([line(quantity="0")], cost_boundary="installed"), [material()], [quote(moq="100", freight="500", tax_mode="unknown")])
    assert result["total"] == "0.00" and result["status"] == "complete"
    assert result["groups"][0]["purchase_quantity"] == "0.00"


def test_paint_mixed_input_units_do_not_merge_or_mix_allocation_basis():
    m = material(category="paint", unit="L", pack_size="5", coverage_rate="10", coverage_basis="per_coat", coat_count=1)
    p = project([line(id="area", unit="m2", quantity="10", waste_rate="0", merge_group="paint"), line(id="liters", unit="L", quantity="10", waste_rate="0", merge_group="paint")])
    result = estimate_project(p, [m], [quote(price_unit="pack")])
    assert len(result["groups"]) == 2
    assert [g["net_unit"] for g in result["groups"]] == ["m2", "L"]
    assert result["total"] == "300.00"


def test_board_piece_units_manual_count_without_inferred_sheet_area():
    m = material(category="board", unit="piece", pack_size=None, spec="1200x2400")
    p = project([line(quantity="2", unit="piece", waste_rate="0", purchase_override="3")])
    result = estimate_project(p, [m], [quote(price_unit="piece", unit_price="25")])
    assert result["total"] == "75.00"
    assert result["groups"][0]["purchase_quantity"] == "3"
    assert result["groups"][0]["theoretical_minimum_unit"] == "piece"


def test_reference_compare_does_not_call_expired_reference_current_eligible():
    result = compare_project(project(estimate_mode="reference"), [material()], [quote(valid_until="2026-09-15")])
    candidate = result["lines"][0]["candidates"][0]
    assert not candidate["eligible"]
    assert candidate["estimate"]["total"] is not None  # Historical estimate still explicitly available.


def test_extreme_product_fails_with_value_error_instead_of_decimal_crash():
    with pytest.raises(ValueError):
        estimate_project(project([line(quantity="1e100", waste_rate="0")]), [material(pack_size=None)], [quote(unit_price="1e100")])


@pytest.mark.parametrize("mode", ["project_quote", "reference"])
@pytest.mark.parametrize("bound_revision", [None, 2])
def test_quote_requires_matching_material_spec_revision_in_all_modes(mode, bound_revision):
    p = project(estimate_mode=mode)
    q = quote(material_revision=bound_revision)
    result = estimate_project(p, [material(revision=1)], [q])
    assert result["status"] == "blocked" and result["total"] is None
    assert result["groups"][0]["amount"] is None
    assert any("材料规格版本" in item["reason"] for item in result["missing"])
    comparison = compare_project(p, [material(revision=1)], [q])
    candidate = comparison["lines"][0]["candidates"][0]
    assert not candidate["eligible"]
    assert any("材料规格版本" in reason for reason in candidate["reasons"])


def test_current_pack_quote_cannot_price_old_frozen_material_spec():
    # Synthetic revision 1 holds 1.44 m²/pack; revision 2 holds 100 m²/pack.
    # A new v2 quote must never buy seven old-spec packs at the new pack price.
    p = project([line(quantity="10", waste_rate="0")])
    old_material = material(revision=1, pack_size="1.44")
    current_quote = quote(material_revision=2, price_unit="pack", unit_price="500")
    result = estimate_project(p, [old_material], [current_quote])
    assert result["status"] == "blocked" and result["total"] is None
    rebound = estimate_project(p, [material(revision=2, pack_size="100")], [current_quote])
    assert rebound["total"] == "500.00"


def test_unversioned_standalone_inputs_keep_compatibility():
    m, q = material(), quote()
    del m["revision"]
    del q["material_revision"]
    assert estimate_project(project(), [m], [q])["total"] == "2160.00"


@pytest.mark.parametrize("revision", [True, 0, -1, "1", "NaN"])
def test_quote_material_revision_must_be_positive_integer(revision):
    with pytest.raises(ValueError):
        estimate_project(project(), [material()], [quote(material_revision=revision)])
