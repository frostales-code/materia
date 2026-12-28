"""HTTP contracts for joint purchasing and immutable meeting deliverables."""
import csv
import hashlib
import io
import json

import pytest
from fastapi.testclient import TestClient

from server import poc, price_ledger
from server.app import create_app
from server.report_snapshots import canonical
from test_poc import seed
from test_poc_studies import create_payload, seed_case


def two_rooms(store):
    seed(store)
    study = poc.create_study(store)
    board, changes = study["source"], study["changes"]
    zones = board["zones"] = board["zones"][:2]
    board["finishes"] = [f for f in board["finishes"] if f["id"] in {z["finish_id"] for z in zones}]
    for zone, name in zip(zones, ("书房", "客厅")):
        zone.update(name=name, waste_rate="0")
    for q in board["quotes"]:
        if q["material_id"] in ("poc-tile-01", "poc-tile-02"):
            q["unit_price"] = "100" if q["material_id"] == "poc-tile-01" else "80"
    changes.update(assignments={z["id"]: "poc-tile-01" for z in zones},
                   measurements={z["id"]: dict(quantity=q, confirmed=True, note="样例净面积")
                                 for z, q in zip(zones, ("0.7", "1.6"))}, selected_zone=zones[0]["id"])
    changes["spatial_config"].update(walls={}, ceilings={}, splices={})
    changes["spatial_config"]["labor"]["enabled"] = False
    return store.write("demo", "poc_studies", study)


@pytest.fixture
def case(tmp_path):
    app = create_app(tmp_path)
    study = two_rooms(app.state.store)
    return TestClient(app), app.state.store, dict(expected_revision=1, canvas=False, zone_id=study["changes"]["selected_zone"],
        surface="floor", candidate_ids=["poc-tile-02"], region_key="national", cost_lens="material_only",
        anchor_fill_enabled=False, include_internal_review=True)


def post(client, req, path="/api/poc"):
    result = client.post(path + "/reports", json=req)
    assert result.status_code == 200, result.text
    return result.json()


def test_shared_cartons_and_durable_replay(case, tmp_path, monkeypatch):
    client, store, req = case
    report = post(client, req)
    assert report["candidateCount"] == 2
    base, alt = report["candidates"]
    assert (base["zonePurchase"]["packCount"], base["zonePurchase"]["amount"], base["projectOutcome"]["total"]) == ("1", "144.00", "288.00")
    z, p = alt["zonePurchase"], alt["projectOutcome"]
    assert (z["packCount"], z["purchaseQuantity"], z["amount"], z["deltaVsCurrent"]) == ("1", "1.44", "115.20", "-28.80")
    assert p == dict(total="403.20", knownSubtotal="403.20", missingCount=0, deltaVsCurrent="115.20")
    assert [r["name"] for r in alt["sharedSkuRooms"]] == ["客厅"]
    assert "多 ¥144.00" in alt["sharedSkuNote"]
    assert report["contentSha256"] == hashlib.sha256(canonical({k: v for k, v in report.items() if k != "contentSha256"}).encode()).hexdigest()
    path = "/api/poc/reports/" + report["reportId"]
    before = client.get(path + "/export.csv").content
    assert before.startswith(b"\xef\xbb\xbf")
    rows = list(csv.DictReader(io.StringIO(before.decode("utf-8-sig"))))
    for entry, row in zip(report["candidates"], rows, strict=True):
        for field in ("reportId", "studyRevision", "regionLabel", "regionFactor", "costLens", "anchorFillEnabled", "createdAt"):
            assert row[field] == str(report[field])
        for col, group, key in [("本区箱数", "zonePurchase", "packCount"), ("本区金额", "zonePurchase", "amount"),
                               ("本区差额", "zonePurchase", "deltaVsCurrent"), ("全屋总计", "projectOutcome", "total"),
                               ("全屋实际增减", "projectOutcome", "deltaVsCurrent")]:
            assert row[col] == entry[group][key]
        assert json.loads(row["证据分级与出处"]) == entry["card"]["evidence"]
    edited = client.patch("/api/poc/materials/poc-tile-02", json={"expected_revision": 1, "unit_price": 160})
    assert edited.status_code == 200, edited.text
    changes = client.get("/api/poc").json()["study"]["changes"]
    changes["measurements"][req["zone_id"]].update(quantity="3.2", note="复测")
    changed = client.patch("/api/poc", json=dict(changes=changes, expected_revision=2))
    assert changed.status_code == 200, changed.text
    cal = price_ledger.load_calibration()
    monkeypatch.setattr(price_ledger, "load_calibration", lambda: {**cal, "regions": [dict(id="national", label="新校准", factor=2)]})
    later = post(client, {**req, "expected_revision": 3})
    assert later["candidates"][1]["projectOutcome"]["total"] == "979.20"
    assert later["regionFactor"] == 2
    fresh = TestClient(create_app(tmp_path))
    assert fresh.get(path).json() == report
    assert fresh.get(path + "/export.csv").content == before
    assert [x["reportId"] for x in fresh.get("/api/poc/reports").json()["reports"]] == [later["reportId"], report["reportId"]]
    assert not store.get("demo", "poc_studies", report["studyId"]).get("snapshots")


def test_unknown_future_boundary_revision_and_limits(case):
    client, store, req = case
    report = post(client, req)
    study = store.get("demo", "poc_studies", report["studyId"])
    q = next(q for q in study["source"]["quotes"] if q["material_id"] == "poc-tile-02")
    q.update(quoted_on="2026-11-01", unit_price="99999")
    study["source"]["cost_boundary"] = "landed"
    study["source"]["quotes"][0]["freight"] = None
    study["changes"]["spatial_config"]["labor"]["enabled"] = True
    store.write("demo", "poc_studies", study, study["id"], 1)
    assert client.post("/api/poc/reports", json=req).status_code == 409
    req.update(expected_revision=2, cost_lens="installed_ref")
    r = post(client, req)
    assert r["costLens"] == "material_only"
    current, alt = r["candidates"]
    assert current["zonePurchase"]["amount"] is None and current["card"]["quoteEligibility"]["incompleteBoundary"]
    assert alt["card"]["unitPrice"] is alt["zonePurchase"]["amount"] is alt["projectOutcome"]["total"] is None
    assert alt["projectOutcome"]["deltaVsCurrent"] is None and alt["projectOutcome"]["missingCount"] >= 1
    assert "报价日期晚于估算截点" in alt["card"]["quoteEligibility"]["issues"]
    for key in ("bad", "%2E%2E%5Cmaterials.sqlite3", "rpt-20261203-0000000000000000"):
        assert client.get("/api/poc/reports/" + key).status_code == 404
    for ids in ([], ["poc-tile-01"], ["unknown"], ["poc-tile-02"] * 2, [f"poc-tile-0{i}" for i in range(2, 6)]):
        assert client.post("/api/poc/reports", json={**req, "candidate_ids": ids}).status_code == 422


def test_confirmed_study_net_area_and_scope(tmp_path):
    app = create_app(tmp_path)
    store, client = app.state.store, TestClient(app)
    board, _ = seed_case(store)
    board["materials"][0]["pack_size"] = None
    board = store.write("local", "workbenches", board, board["id"], board["revision"])
    payload = create_payload(board)
    studies = [client.post("/api/poc/studies", json=payload).json()["study"] for _ in range(2)]
    path = "/api/poc/studies/" + studies[0]["id"]
    req = dict(expected_revision=1, zone_id="zone-a", candidate_ids=[], report_mode="single_spec", surface="floor", canvas=True,
               region_key="prd_gz_sz", cost_lens="material_only", anchor_fill_enabled=True)
    report = post(client, req, path)
    row = report["candidates"][0]["zonePurchase"]
    assert row["packCount"] is None and row["packUnit"] == "m²(净量)"
    assert row["purchaseQuantity"] == row["requiredQuantity"] and row["includesAnchor"]
    assert report["workspace"] == "local" and report["canvasMode"] and report["regionFactor"] == 1.02
    assert client.get(path + "/reports/" + report["reportId"]).json() == report
    assert client.get("/api/poc/studies/" + studies[1]["id"] + "/reports/" + report["reportId"]).status_code == 404


def test_joining_an_existing_group_after_replacement(case):
    client, store, req = case
    saved = client.get("/api/poc").json()["study"]
    changes = saved["changes"]
    other = next(z for z in changes["assignments"] if z != req["zone_id"])
    changes["assignments"][other] = "poc-tile-02"
    result = client.patch("/api/poc", json=dict(expected_revision=1, changes=changes))
    assert result.status_code == 200, result.text
    a, b = post(client, {**req, "expected_revision": 2})["candidates"]
    assert not a["sharedSkuRooms"]
    assert b["sharedSkuRooms"] == [dict(id=other, name="客厅")]
    assert "换材后与客厅" in b["sharedSkuNote"]
    assert a["projectOutcome"]["total"] == "374.40"
    assert b["projectOutcome"]["total"] == "230.40"
    assert b["projectOutcome"]["deltaVsCurrent"] == "-144.00"


@pytest.mark.parametrize("surface", ["wall", "ceiling"])
def test_surface_anchor_and_evidence_sharing(case, surface):
    client, store, req = case
    study = client.get("/api/poc").json()["study"]
    cfg = study["changes"]["spatial_config"]
    cfg["labor"]["enabled"] = True
    spec = next(s for s in study["spatial_catalog"][surface] if s.get("packSizeM2") or s.get("panelsPerPack"))
    setting = dict(study["spatial_catalog"]["defaults"][surface], enabled=True, materialId=spec["id"])
    if surface == "ceiling":
        setting["moduleSize"] = spec["moduleSizes"][0]
    cfg[surface + "s"] = {z: dict(setting) for z in study["changes"]["assignments"]}
    spec["unitPrice"] = None
    archive = "/api/poc/materials/team-pdf/0123456789abcdef/original.pdf"
    study["pool_materials"] = {spec["id"]: dict(id=spec["id"], name=spec["name"], domain=surface, sku="TEST",
        sourceKind="team_private", unitPrice=None, priceQuotes=[], sources=[dict(title="厂商核验页",
        url="https://example.org/spec", verified=True)], brochureUrl=archive, matchGaps=["现场复核"],
        pdfEvidence=dict(page=3, fieldCitations={"sku": dict(page=2, snippet="TEST original") }))}
    store.write("demo", "poc_studies", study, study["id"], 1)
    req.update(expected_revision=2, surface=surface, candidate_ids=[], report_mode="single_spec", anchor_fill_enabled=True,
               cost_lens="installed_ref", include_internal_review=False)
    r = post(client, req)
    card = r["candidates"][0]["card"]
    assert r["costLens"] == "material_only" and r["laborConfig"]["enabled"]
    assert r["candidates"][0]["zonePurchase"]["includesAnchor"]
    assert set(e["level"] for e in card["evidence"]) == {"private_archive", "public_cited", "internal_review_only"}
    assert any(e["url"] == archive + "#page=2" and e["snippet"] == "TEST original" for e in card["evidence"])
    body = client.get("/api/poc/reports/" + r["reportId"] + "/export.csv").content.decode("utf-8-sig")
    assert "TEST original" in body and archive not in body and "现场复核" not in body
    full = post(client, {**req, "include_private_links": True, "include_internal_review": True})
    body = client.get("/api/poc/reports/" + full["reportId"] + "/export.csv").content.decode("utf-8-sig")
    assert archive + "#page=2" in body and "现场复核" in body
