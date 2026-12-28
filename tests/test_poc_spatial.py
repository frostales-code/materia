"""M2 API round trips and exact Python/TypeScript estimate compatibility."""
import json
import shutil
import subprocess
from copy import deepcopy
from decimal import Decimal, ROUND_CEILING
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from test_poc import seed
from test_poc_studies import create_payload, seed_case
from server.app import create_app
from server.poc_spatial import price_tier

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(params=["legacy", "confirmed", "canvas"])
def study(request, tmp_path):
    app = create_app(tmp_path / "spatial")
    mode = request.param
    with TestClient(app) as client:
        if mode == "confirmed":
            board, _ = seed_case(app.state.store)
            opened = client.post("/api/poc/studies", json=create_payload(board))
            assert opened.status_code == 200, opened.text
            path = "/api/poc/studies/" + opened.json()["study"]["id"]
        else:
            seed(app.state.store)
            path = "/api/poc"
            opened = client.post(path)
        assert opened.status_code == 200, opened.text
        yield client, path, opened.json(), mode


def draft(opened, mode, *, unpriced=False, labor=True):
    changes = deepcopy(opened["study"]["changes"])
    zid = changes["selected_zone"]
    selected = changes["assignments"][zid]
    changes["spatial_config"] = {
        "walls": {zid: {"enabled": True, "materialId": "wall-paint-warm", "heightM": "3.2",
                        "openingDeductionM2": "1.18", "detailId": "dt-wl-02"}},
        "splices": {zid: {"enabled": True, "axis": "y", "ratio": 0.37,
                          "secondaryMaterialId": selected if mode == "confirmed" else "poc-tile-03", "detailId": "dt-fl-01"}},
        "ceilings": {zid: {"enabled": True, "materialId": "ceil-mineral", "moduleSize": "600×1200 mm",
                           "nrc": "0.72", "coveLengthM": "4.8000000000001",
                           "coveDetailId": "dt-cl-03" if unpriced else "dt-cl-01"}},
        "labor": {"enabled": labor, "rates": {"floor": "34.125", "wall": "21.07", "ceiling": "26.75", "detail": "10.19"}},
    }
    if mode == "canvas":
        changes["canvas"] = {"calibration": None, "zones": [
            {**{key: z[key] for key in ("id", "name", "drawing_id", "drawing_revision", "points")}, "page": z.get("page") or 1}
            for z in opened["replacement"]["board"]["zones"]
        ]}
    return {"expected_revision": opened["study"]["revision"], "changes": changes}


def check_js(response):
    node = shutil.which("node")
    if not node:
        pytest.skip("Node.js is needed for the TypeScript parity check")
    run = subprocess.run([node, "--experimental-strip-types", "--input-type=module", "-e", """
        import { calculateSpatial } from './client/src/spatialCost.ts';
        let raw = '';
        process.stdin.setEncoding('utf8');
        for await (const part of process.stdin) raw += part;
        const data = JSON.parse(raw);
        console.log(JSON.stringify(calculateSpatial(data.study.changes, data.replacement.board.zones, data.spatial_inputs)));
    """], cwd=ROOT, input=json.dumps(response), capture_output=True, text=True, encoding="utf-8", timeout=15)
    assert run.returncode == 0, run.stderr
    actual, expected = json.loads(run.stdout), response["spatial"]
    assert actual == expected
    discrepancy = Decimal(actual["knownSubtotal"]) - Decimal(expected["knownSubtotal"])
    assert str(discrepancy) == "0.00"


def test_spatial_round_trip_and_all_layer_parity(study):
    client, path, opened, mode = study
    payload = draft(opened, mode)
    preview = client.post(path + "/preview", json=payload)
    assert preview.status_code == 200, preview.text
    preview = preview.json()
    cfg = payload["changes"]["spatial_config"]
    zid = payload["changes"]["selected_zone"]
    assert preview["study"]["changes"]["spatial_config"] == cfg
    assert preview["study"]["changes"]["measurements"][zid] == opened["study"]["changes"]["measurements"][zid]
    result = preview["spatial"]
    assert {r["surface"] for r in result["rows"]} == {"floor", "wall", "ceiling", "detail"}
    assert {r["layer"] for r in result["rows"]} == {"material", "linear", "labor"}
    ceiling = next(r for r in result["rows"] if r["surface"] == "ceiling" and r["layer"] == "material")
    demand = Decimal(payload["changes"]["measurements"][zid]["quantity"]) * Decimal("1.08")
    sheet_count = (demand / Decimal(".72")).to_integral_value(rounding=ROUND_CEILING)
    assert Decimal(ceiling["requiredQuantity"]) == demand
    assert Decimal(ceiling["sheetCount"]) == sheet_count
    assert Decimal(ceiling["packCount"]) == (sheet_count / 8).to_integral_value(rounding=ROUND_CEILING)
    cove = next(r for r in result["rows"] if r["id"] == "dt-cl-01")
    assert (cove["netQuantity"], cove["packCount"], cove["purchaseQuantity"], cove["amount"]) == (
        "4.8000000000001", "3", "7.2", "345.60")
    assert sum(Decimal(layer["knownSubtotal"]) for layer in result["layers"].values()) == Decimal(result["knownSubtotal"])
    check_js(preview)

    saved = client.patch(path, json=payload)
    assert saved.status_code == 200, saved.text
    query = "?canvas=true" if mode == "canvas" else ""
    loaded = client.get(path + query).json()
    assert saved.json()["study"]["changes"] == loaded["study"]["changes"]
    assert saved.json()["spatial"] == loaded["spatial"] == result
    assert client.patch(path, json=payload).status_code == 409
    csv = client.get(f'{path}/export?spatial=true&canvas={str(mode == "canvas").lower()}&expected_revision={loaded["study"]["revision"]}')
    assert csv.status_code == 200, csv.text
    assert "人工辅料" in csv.text and "600×1200 mm" in csv.text and "手动录入价" in csv.text
    check_js(loaded)


def test_spatial_unpriced_rows_and_labor_switch(study):
    client, path, opened, mode = study
    payload = draft(opened, mode, unpriced=True, labor=False)
    cfg = payload["changes"]["spatial_config"]
    zid = payload["changes"]["selected_zone"]
    cfg["ceilings"][zid].update(materialId="ceil-grid", nrc=None, coveLengthM=None)
    if mode != "confirmed":
        cfg["splices"][zid]["secondaryMaterialId"] = "poc-tile-06"
    off_response = client.post(path + "/preview", json=payload)
    assert off_response.status_code == 200, off_response.text
    off_response = off_response.json()
    cfg["labor"]["enabled"] = True
    on_response = client.post(path + "/preview", json=payload)
    assert on_response.status_code == 200, on_response.text
    on_response = on_response.json()
    off, on = off_response["spatial"], on_response["spatial"]
    assert off["total"] is on["total"] is off["budgetGap"] is None
    assert off["unpricedCount"] >= 3
    assert off["unpricedCount"] == on["unpricedCount"]
    unknown = [row for row in off["rows"] if row["status"] == "unpriced"]
    assert all(row["amount"] is None and row["unitPrice"] is None and row["knownAmount"] is None for row in unknown)
    assert next(row for row in unknown if row["id"] == "dt-cl-03")["packCount"] is not None
    assert Decimal(on["knownSubtotal"]) - Decimal(off["knownSubtotal"]) == Decimal(on["layers"]["labor"]["total"])
    assert not [row for row in off["rows"] if row["layer"] == "labor"]
    assert len([row for row in on["rows"] if row["layer"] == "labor"]) == 4
    check_js(off_response)
    check_js(on_response)


def test_reject_incompatible_module_and_unselected_splice_material(tmp_path):
    app = create_app(tmp_path)
    seed(app.state.store)
    with TestClient(app) as client:
        opened = client.post("/api/poc").json()
        revision = opened["study"]["revision"]
        payload = draft(opened, "legacy")
        cfg = payload["changes"]["spatial_config"]
        zid = payload["changes"]["selected_zone"]
        cfg["ceilings"][zid]["moduleSize"] = "1200×2400 mm 整板"
        assert client.patch("/api/poc", json=payload).status_code == 422
        cfg["ceilings"][zid]["moduleSize"] = "600×600 mm"
        cfg["splices"][zid]["secondaryMaterialId"] = "bad"
        assert client.patch("/api/poc", json=payload).status_code == 422
        assert client.get("/api/poc").json()["study"]["revision"] == revision


@pytest.mark.parametrize(("quote", "tier"), [
    ({"price_kind": "project_quote"}, "formal"),
    ({"price_kind": "public_reference"}, "public"),
    ({"price_kind": "public_reference", "synthetic": True}, "trial"),
    ({"price_kind": "reference"}, "trial"),
])
def test_price_provenance_tiers(quote, tier):
    assert price_tier(quote) == tier


@pytest.mark.parametrize("axis,ratio,primary,secondary", [
    ("y", .5, "7", "5"), ("y", .2, "4", "8"), ("x", .5, "6", "6"),
])
def test_concave_splice_intervals_and_quantities(tmp_path, axis, ratio, primary, secondary):
    app = create_app(tmp_path)
    seed(app.state.store)
    with TestClient(app) as client:
        opened = client.post("/api/poc").json()
        payload = draft(opened, "canvas")
        changes = payload["changes"]
        zid = changes["selected_zone"]
        zone = next(z for z in changes["canvas"]["zones"] if z["id"] == zid)
        # Two 1 m arms separated by a 2 m void. At y=1 the sill is exterior.
        zone["points"] = [[0, 0], [4, 0], [4, 5], [3, 5], [3, 1], [1, 1], [1, 5], [0, 5], [0, 0]]
        changes["canvas"]["calibration"] = {
            "drawing_id": zone["drawing_id"], "page": zone["page"],
            "points": [[0, 0], [1, 0]], "length_m": "1",
        }
        changes["spatial_config"]["splices"][zid].update(axis=axis, ratio=ratio)
        response = client.patch("/api/poc", json=payload)
        assert response.status_code == 200, response.text
        result = response.json()
        room = result["spatial"]["rooms"][zid]
        assert room["seam"] == ("2" if axis == "y" else "1")
        assert room["floor"] == "12"
        assert abs(Decimal(room["floorPrimary"]) - Decimal(primary)) < Decimal("0.000001")
        assert abs(Decimal(room["floorSecondary"]) - Decimal(secondary)) < Decimal("0.000001")
        check_js(result)
