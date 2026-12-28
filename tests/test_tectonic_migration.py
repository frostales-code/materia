"""Verify TectonicLoop router migration inside Aurora (material-alpha-poc)."""

from __future__ import annotations

import os
import tempfile
from pathlib import Path

from fastapi.testclient import TestClient


def _make_client(tmp_path: Path) -> TestClient:
    os.environ["MATERIAL_ALPHA_DATA_DIR"] = str(tmp_path)
    from server.app import create_app

    return TestClient(create_app(tmp_path))


def test_tectonic_catalog_and_cases_endpoints(tmp_path: Path) -> None:
    client = _make_client(tmp_path)

    cat_res = client.get("/api/tectonic/catalog")
    assert cat_res.status_code == 200
    cat = cat_res.json()
    assert len(cat.get("assemblies", [])) == 30
    assert len(cat.get("lint_rules", [])) == 8

    cases_res = client.get("/api/tectonic/cases")
    assert cases_res.status_code == 200
    cases = cases_res.json()
    assert len(cases.get("cases", [])) == 3


def test_tectonic_calc_ve_zero_llm_decimal_and_unknown_price_guard(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    cases = client.get("/api/tectonic/cases").json()
    first_zones = cases["cases"][0]["tiers"][0]["zones"]

    payload = [
        {
            "zone_id": z["zone_id"],
            "zone_label": z["zone_label"],
            "visual_binding": z["visual_binding"],
            "engineering_state": z["engineering_state"],
        }
        for z in first_zones
    ]
    res = client.post("/api/tectonic/calc-ve", json=payload)
    assert res.status_code == 200
    body = res.json()
    assert body["zones_count"] == len(payload)
    assert body["blocking_alerts_count"] >= 1
    assert body["summary"]["cost_status"] in {"CALCULATED", "PARTIAL_MISSING_PRICES"}

    # Nullify one zone unit price to confirm honest UNKNOWN_PRICE_MISSING (never zero-fill)
    payload_missing = [dict(item) for item in payload]
    payload_missing[0] = {
        **payload_missing[0],
        "engineering_state": {
            **payload_missing[0]["engineering_state"],
            "unit_cost_cny_sqm": None,
            "lump_sum_cny": None,
        },
    }
    res_missing = client.post("/api/tectonic/calc-ve", json=payload_missing)
    assert res_missing.status_code == 200
    missing_body = res_missing.json()
    assert missing_body["summary"]["has_missing_prices"] is True
    assert any(
        b["status"] == "UNKNOWN_PRICE_MISSING"
        for b in missing_body["cost_breakdowns"]
    )


def test_tectonic_project_seams_homography(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    res = client.post(
        "/api/tectonic/project-seams",
        json={
            "image_quad": [
                {"x": 110, "y": 110},
                {"x": 690, "y": 115},
                {"x": 705, "y": 515},
                {"x": 95, "y": 515},
            ],
            "facade_width_mm": 7200,
            "facade_height_mm": 3600,
            "panel_width_mm": 1200,
            "panel_height_mm": 2400,
            "openings_mm": [],
        },
    )
    assert res.status_code == 200
    body = res.json()
    assert len(body["seam_segments"]) >= 5
    assert body["vertical_vanishing_deviation_deg"] <= 5.0
    assert "edge_stretch_ratio" in body
