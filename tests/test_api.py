import csv
import io
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from server.app import create_app
from server.ingestion import fetch_public, validate_public_url


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path / "data")) as test_client:
        yield test_client


def post(client, path, body, workspace="local"):
    response = client.post(path, json=body, params={"workspace": workspace})
    assert response.status_code == 200, response.text
    return response.json()


def create_cost_entities(client):
    material = post(client, "/api/materials", {"name": "Tile", "category": "tile", "unit": "m2", "pack_size": "1.44"})
    supplier = post(client, "/api/suppliers", {"name": "Supplier", "region": "Shanghai"})
    quote = post(client, "/api/quotes", {"material_id": material["id"], "supplier_id": supplier["id"],
                 "unit_price": "100", "price_unit": "m2", "quoted_on": "2026-10-01", "valid_until": "2026-12-31",
                 "region": "Shanghai", "tax_mode": "included", "freight": "0", "price_kind": "project_quote"})
    return material, supplier, quote


def create_project(client, material, quote=None, **extra):
    data = {"name": "Project", "region": "Shanghai", "as_of": "2026-10-03", "estimate_mode": "project_quote",
            "lines": [{"id": "line-1", "name": "Floor", "material_id": material["id"], "quantity": "10",
                       "quote_id": quote["id"] if quote else None, "unit": "m2", "waste_rate": "0.08"}], **extra}
    return post(client, "/api/projects", data)


def test_workspaces_are_isolated_and_demo_is_synthetic(client):
    local = client.get("/api/state").json()
    assert all(local[k] == [] for k in ["materials", "suppliers", "sources", "quotes", "projects", "documents", "drawings"])
    demo = client.get("/api/state?workspace=demo").json()
    assert len(demo["materials"]) == 5 and len(demo["suppliers"]) == 2
    assert all(entity["synthetic"] for collection in ["materials", "quotes", "projects"] for entity in demo[collection])
    material = demo["materials"][0]
    assert client.get(f"/api/materials/{material['id']}").status_code == 404
    assert client.patch(f"/api/materials/{material['id']}", json={"name": "No", "expected_revision": 1}).status_code == 404
    supplier = post(client, "/api/suppliers", {"name": "Real local record"})
    assert supplier["id"] not in {s["id"] for s in client.get("/api/state?workspace=demo").json()["suppliers"]}
    assert client.get("/api/state?workspace=bad").status_code == 422


def test_restart_preserves_demo_and_local(tmp_path):
    root = tmp_path / "persisted"
    with TestClient(create_app(root)) as first:
        demo = first.get("/api/state?workspace=demo").json()
        material = demo["materials"][0]
        edited = first.patch(f"/api/materials/{material['id']}?workspace=demo", json={"name": "User edited demo", "expected_revision": 1})
        assert edited.status_code == 200
        post(first, "/api/suppliers", {"name": "Persist me"})
    with TestClient(create_app(root)) as second:
        reopened = second.get("/api/state?workspace=demo").json()
        assert len(reopened["materials"]) == 5
        assert reopened["materials"][0]["name"] == "User edited demo"
        assert second.get("/api/state").json()["suppliers"][0]["name"] == "Persist me"


def test_revision_conflicts_and_unknown_fields(client):
    supplier = post(client, "/api/suppliers", {"name": "Supplier"})
    path = "/api/suppliers/" + supplier["id"]
    assert client.patch(path, json={"name": "New"}).status_code == 422
    assert client.patch(path, json={"name": "New", "expected_revision": 1}).json()["revision"] == 2
    assert client.patch(path, json={"name": "Stale", "expected_revision": 1}).status_code == 409
    assert client.patch(path, json={"unexpected": "bad", "expected_revision": 2}).status_code == 422
    assert client.delete(path).status_code == 405


def test_quote_review_and_frozen_version(client):
    material, supplier, quote = create_cost_entities(client)
    approved = post(client, f"/api/quotes/{quote['id']}/review", {"decision": "approved", "note": "Original evidence checked", "expected_revision": 1})
    project = create_project(client, material, approved)
    assert project["lines"][0]["quote_revision"] == 2
    first = post(client, f"/api/projects/{project['id']}/estimate", {})
    assert first["status"] == "complete", first
    assert first["total"] == "1152.00"
    patched = client.patch(f"/api/quotes/{quote['id']}", json={"unit_price": "999", "expected_revision": 2})
    assert patched.status_code == 200 and patched.json()["status"] == "pending"
    frozen = post(client, f"/api/projects/{project['id']}/estimate", {})
    assert frozen["total"] == first["total"]
    assert frozen["snapshot"]["quotes"][0]["revision"] == 2
    versions = client.get(f"/api/quotes/{quote['id']}/versions").json()
    assert [v["revision"] for v in versions] == [1, 2, 3]
    assert versions[1]["status"] == "approved" and versions[1]["unit_price"] == "100"
    assert client.post(f"/api/quotes/{quote['id']}/review", json={"decision": "approved", "expected_revision": 2}).status_code == 409
    assert len(client.get(f"/api/projects/{project['id']}/estimates").json()) == 2
    comparison = post(client, f"/api/projects/{project['id']}/compare", {})
    assert comparison["snapshot"]["project"]["revision"] == project["revision"]
    assert len(client.get(f"/api/projects/{project['id']}/comparisons").json()) == 1
    assert client.get(f"/api/projects/{project['id']}/estimates?workspace=demo").status_code == 404


def test_cross_workspace_references_are_rejected(client):
    demo = client.get("/api/state?workspace=demo").json()
    quote = demo["quotes"][0]
    assert client.post("/api/quotes", json={"material_id": quote["material_id"], "supplier_id": quote["supplier_id"],
        "unit_price": "1", "price_unit": "m2", "quoted_on": "2026-10-01"}).status_code == 404


@pytest.mark.parametrize("value", ["NaN", "Infinity", "-1", "1e20"])
def test_bad_prices_are_rejected(client, value):
    material, supplier, _ = create_cost_entities(client)
    assert client.post("/api/quotes", json={"material_id": material["id"], "supplier_id": supplier["id"],
        "unit_price": value, "price_unit": "m2", "quoted_on": "2026-10-01"}).status_code == 422


def test_csv_partial_import_retains_original_hash_and_line_numbers(client):
    material, supplier, _ = create_cost_entities(client)
    raw = ("material_name,supplier_name,unit_price,price_unit,quoted_on,valid_until\n"
           "Tile,Supplier,80,m2,2026-10-01,2026-12-31\n"
           "Tile,Supplier,nope,m2,2026-10-01,2026-12-31\n"
           "Unknown,Supplier,80,m2,2026-10-01,2026-12-31\n").encode()
    response = client.post("/api/quotes/import", files={"file": ("quotes.csv", raw, "text/csv")})
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["imported_count"] == 1
    assert [issue["row"] for issue in result["issues"]] == [3, 4]
    assert result["imported"][0]["quote"]["status"] == "pending"
    assert "第 2 行" in result["imported"][0]["quote"]["locator"]
    document = result["document"]
    from hashlib import sha256
    assert document["sha256"] == sha256(raw).hexdigest()
    assert client.get(f"/api/documents/{document['id']}/file").content == raw
    assert client.get(f"/api/documents/{document['id']}/file?workspace=demo").status_code == 404


@pytest.mark.parametrize("filename,data", [("empty.csv", b""), ("bad.csv", b"bad,header\na,b"),
                                             ("binary.csv", b"\xff\xfe\x00"), ("not.csv", b"unit_price,unit_price,quoted_on\n1,2,2026-10-01"),
                                             ("file.xlsx", b"pretend")])
def test_csv_errors(client, filename, data):
    response = client.post("/api/quotes/import", files={"file": (filename, data, "text/csv")})
    assert response.status_code == 422


def test_file_errors_and_evidence_download(client):
    assert client.post("/api/documents/upload", files={"file": ("bad.pdf", b"not PDF", "application/pdf")}).status_code == 422
    assert client.post("/api/documents/upload", files={"file": ("code.exe", b"binary", "application/octet-stream")}).status_code == 422
    response = client.post("/api/documents/upload", files={"file": ("../../evidence.txt", b"line one\nline two", "text/plain")})
    assert response.status_code == 200
    document = response.json()
    assert document["filename"] == "evidence.txt" and document["text"] == "line one\nline two"


def test_export_protects_csv_formulas(client):
    material, _, quote = create_cost_entities(client)
    project = create_project(client, material, quote)
    lines = project["lines"]
    lines[0]["name"] = "=HYPERLINK(\"https://example.com\")"
    lines[0]["notes"] = "  @SUM(1)"
    project = client.patch(f"/api/projects/{project['id']}", json={"expected_revision": 1, "lines": lines}).json()
    response = client.get(f"/api/projects/{project['id']}/export?format=csv")
    exported = list(csv.DictReader(io.StringIO(response.content.decode("utf-8-sig"))))
    assert exported[0]["name"].startswith("'=") and exported[0]["notes"].startswith("'  @")
    result = client.get(f"/api/projects/{project['id']}/export?format=json").json()
    assert result["workspace"] == "local" and result["synthetic"] is False
    assert client.get(f"/api/projects/{project['id']}/export?workspace=demo").status_code == 404


def test_local_source_check_never_refreshes_quote_dates(client):
    material, supplier, quote = create_cost_entities(client)
    source = post(client, "/api/sources", {"name": "Manual", "kind": "manual"})
    checked = post(client, f"/api/sources/{source['id']}/check", {"expected_revision": 1})
    assert checked["last_checked_at"] is None and checked["check_status"] == "due"
    assert client.get(f"/api/quotes/{quote['id']}").json()["quoted_on"] == "2026-10-01"
    queue = client.get("/api/state").json()["review_queue"]
    assert any(item["id"] == source["id"] for item in queue)


@pytest.mark.parametrize("url", ["file:///etc/passwd", "http://localhost/x", "http://127.0.0.1/x",
                                "http://169.254.169.254/latest", "http://10.0.0.1", "http://[::1]",
                                "https://example.com:444", "https://user:pass@example.com"])
def test_fetch_rejects_nonpublic_addresses(url):
    with pytest.raises(ValueError):
        validate_public_url(url)


def test_fetch_rejects_private_dns_and_redirect(monkeypatch):
    import server.ingestion as ingestion
    monkeypatch.setattr(ingestion.socket, "getaddrinfo", lambda *a, **k: [(2, 1, 6, "", ("192.168.1.1", 80))])
    with pytest.raises(ValueError, match="非公共"):
        validate_public_url("http://public.example.com")
    addresses = {"public.example.com": "93.184.216.34", "private.example.com": "10.0.0.1"}
    monkeypatch.setattr(ingestion.socket, "getaddrinfo", lambda host, *a, **k: [(2, 1, 6, "", (addresses[host], 80))])
    class Redirect:
        status = 302
        def getheader(self, name):
            return "http://private.example.com/secret" if name == "Location" else None
    class FakeConnection:
        def __init__(self, *a, **k):
            pass
        def request(self, *a, **k):
            pass
        def getresponse(self):
            return Redirect()
        def close(self):
            pass
    monkeypatch.setattr(ingestion.http.client, "HTTPConnection", FakeConnection)
    with pytest.raises(ValueError, match="非公共"):
        fetch_public("http://public.example.com", True)


def test_link_only_never_saves_body_and_fetch_is_rate_limited(client, monkeypatch):
    import importlib
    app_module = importlib.import_module("server.app")
    seen = []
    def fake_fetch(url, save_body):
        seen.append(save_body)
        return {"url": url, "http_status": 200, "content_type": "text/html", "sha256": None,
                "body": None, "mode": "link_only"}
    monkeypatch.setattr(app_module, "fetch_public", fake_fetch)
    source = post(client, "/api/sources", {"name": "Public", "url": "https://example.com", "rights": "link_only"})
    result = post(client, f"/api/sources/{source['id']}/fetch", {"expected_revision": 1})
    assert seen == [False] and result["document"] is None
    assert client.get("/api/state").json()["documents"] == []
    assert client.post(f"/api/sources/{source['id']}/fetch", json={"expected_revision": 2}).status_code == 429


def test_private_copy_becomes_pending_evidence_without_quote_refresh(client, monkeypatch):
    import importlib
    app_module = importlib.import_module("server.app")
    body = b"<html>unreviewed source</html>"
    from hashlib import sha256
    monkeypatch.setattr(app_module, "fetch_public", lambda url, save: {
        "url": url, "http_status": 200, "content_type": "text/html", "sha256": sha256(body).hexdigest(),
        "body": body, "mode": "private_copy"})
    material, supplier, quote = create_cost_entities(client)
    source = post(client, "/api/sources", {"name": "Public copy", "url": "https://example.com", "rights": "private_copy"})
    result = post(client, f"/api/sources/{source['id']}/fetch", {"expected_revision": 1})
    assert result["document"]["review_status"] == "pending"
    assert result["source"]["new_content_status"] == "pending"
    assert client.get(f"/api/quotes/{quote['id']}").json() == quote


def test_drawing_upload_confirm_and_preview(client):
    material, supplier, quote = create_cost_entities(client)
    project = create_project(client, material)
    fixture = Path(__file__).parent / "fixtures" / "synthetic-vectors.pdf"
    response = client.post(f"/api/projects/{project['id']}/drawings", files={"file": (fixture.name, fixture.read_bytes(), "application/pdf")})
    assert response.status_code == 200, response.text
    drawing = response.json()
    assert drawing["scale_confirmed"] is False
    preview = client.get(f"/api/drawings/{drawing['id']}/preview")
    assert preview.status_code == 200 and preview.content.startswith(b"\x89PNG")
    assert client.get(f"/api/drawings/{drawing['id']}/preview?workspace=demo").status_code == 404
    regions = [{"id": "manual-1", "name": "Manual region", "points": [[0,0], [10,0], [10,10], [0,10], [0,0]], "confirmed": True}]
    path = f"/api/drawings/{drawing['id']}"
    assert client.patch(path, json={"expected_revision": 1, "regions": regions}).status_code == 422
    confirmed = client.patch(path, json={"expected_revision": 1, "scale_factor": "0.1", "scale_confirmed": True, "regions": regions})
    assert confirmed.status_code == 200 and confirmed.json()["regions"][0]["area"] == "1.00"
    assert client.patch(path, json={"expected_revision": 1, "scale_factor": "0.2"}).status_code == 409
    dwg = client.post(f"/api/projects/{project['id']}/drawings", files={"file": ("original.dwg", b"AC1027 placeholder", "application/octet-stream")})
    assert dwg.status_code == 422 and "document" in dwg.json()


def test_material_pack_change_does_not_change_frozen_project(client):
    material, supplier, quote = create_cost_entities(client)
    approved = post(client, f"/api/quotes/{quote['id']}/review", {"decision": "approved", "expected_revision": 1})
    project = create_project(client, material, approved)
    original = post(client, f"/api/projects/{project['id']}/estimate", {})
    assert project["lines"][0]["material_revision"] == 1
    changed = client.patch(f"/api/materials/{material['id']}", json={"pack_size": "100", "expected_revision": 1})
    assert changed.status_code == 200
    frozen = post(client, f"/api/projects/{project['id']}/estimate", {})
    assert frozen["total"] == original["total"]
    assert frozen["snapshot"]["materials"][0]["pack_size"] == "1.44"
    lines = project["lines"]
    lines[0]["material_revision"] = None
    rebound = client.patch(f"/api/projects/{project['id']}", json={"expected_revision": 1, "lines": lines}).json()
    assert rebound["lines"][0]["material_revision"] == 2
    result = post(client, f"/api/projects/{project['id']}/estimate", {})
    assert result["status"] == "blocked" and result["total"] is None


def test_drawing_geometry_invalidates_bound_quantity_and_preserves_snapshot(client):
    material, supplier, quote = create_cost_entities(client)
    approved = post(client, f"/api/quotes/{quote['id']}/review", {"decision": "approved", "expected_revision": 1})
    project = create_project(client, material, approved)
    fixture = Path(__file__).parent / "fixtures" / "synthetic-vectors.pdf"
    uploaded = client.post(f"/api/projects/{project['id']}/drawings", files={"file": (fixture.name, fixture.read_bytes(), "application/pdf")}).json()
    regions = [{"id": "manual-1", "name": "Space", "points": [[0,0], [10,0], [10,10], [0,10], [0,0]], "confirmed": True}]
    path = f"/api/drawings/{uploaded['id']}"
    drawing = client.patch(path, json={"expected_revision": 1, "scale_factor": "0.1", "scale_confirmed": True, "regions": regions}).json()
    lines = project["lines"]
    lines[0].update({"drawing_id": drawing["id"], "region_id": "manual-1", "drawing_revision": None, "quantity": "1"})
    bound = client.patch(f"/api/projects/{project['id']}", json={"expected_revision": 1, "lines": lines}).json()
    assert bound["lines"][0]["drawing_revision"] == 2
    old = post(client, f"/api/projects/{project['id']}/estimate", {})
    assert old["total"] is not None
    # Rename-only edit keeps confirmed quantities.
    regions[0]["name"] = "Renamed"
    named = client.patch(path, json={"expected_revision": 2, "regions": regions}).json()
    kept = client.get(f"/api/projects/{project['id']}").json()
    assert kept["lines"][0]["quantity"] == "1" and kept["lines"][0]["drawing_revision"] == 3
    scaled = client.patch(path, json={"expected_revision": 3, "scale_factor": "0.2"})
    assert scaled.status_code == 200
    invalidated = client.get(f"/api/projects/{project['id']}").json()
    assert invalidated["revision"] > kept["revision"] and invalidated["lines"][0]["quantity"] is None
    assert "重新确认" in invalidated["lines"][0]["notes"]
    new = post(client, f"/api/projects/{project['id']}/estimate", {})
    assert new["status"] == "blocked" and new["total"] is None
    history = client.get(f"/api/projects/{project['id']}/estimates").json()
    assert history[0]["snapshot"]["project"]["lines"][0]["quantity"] == "1"
    assert history[0]["total"] == old["total"]


def test_realtime_preview_is_unsaved_and_requires_current_baseline(client):
    material, supplier, quote = create_cost_entities(client)
    approved = post(client, f"/api/quotes/{quote['id']}/review", {"decision": "approved", "expected_revision": 1})
    project = create_project(client, material, approved)
    lines = project["lines"]
    lines[0]["quantity"] = "20"
    preview = post(client, f"/api/projects/{project['id']}/estimate/preview", {"expected_revision": 1, "lines": lines})
    assert preview["preview"] is True and preview["base_revision"] == 1
    assert preview["total"] == "2160.00"
    assert client.get(f"/api/projects/{project['id']}").json()["lines"][0]["quantity"] == "10"
    assert client.get(f"/api/projects/{project['id']}/estimates").json() == []
    client.patch(f"/api/projects/{project['id']}", json={"expected_revision": 1, "name": "Changed"})
    assert client.post(f"/api/projects/{project['id']}/estimate/preview", json={"expected_revision": 1, "lines": lines}).status_code == 409


def test_host_and_external_origin_boundaries(client):
    assert client.get("/api/state", headers={"Host": "public.example.com"}).status_code == 403
    assert client.post("/api/suppliers", json={"name": "No"}, headers={"Origin": "https://outside.example"}).status_code == 403
    assert client.post("/api/documents/upload", files={"file": ("a.txt", b"bad cross origin")},
                       headers={"Origin": "https://outside.example"}).status_code == 403
    assert client.post("/api/suppliers", json={"name": "Local"}, headers={"Origin": "http://localhost:5173"}).status_code == 200
    assert client.get("/api/state").json()["suppliers"][0]["name"] == "Local"


def test_fetch_unchanged_hash_reuses_evidence_and_does_not_create_new_review(client, monkeypatch):
    import importlib
    app_module = importlib.import_module("server.app")
    body = b"<html>same evidence</html>"
    monkeypatch.setattr(app_module, "fetch_public", lambda url, save: {
        "url": url, "http_status": 200, "content_type": "text/html", "sha256": "calculated_by_backend",
        "body": body, "mode": "private_copy"})
    ticks = iter([100.0, 131.0])
    # Only replace this module's rate-limit clock, not the event loop's global monotonic.
    from types import SimpleNamespace
    monkeypatch.setattr(app_module, "time", SimpleNamespace(monotonic=lambda: next(ticks)))
    source = post(client, "/api/sources", {"name": "Repeat", "url": "https://example.com", "rights": "private_copy"})
    first = post(client, f"/api/sources/{source['id']}/fetch", {"expected_revision": 1})
    second = post(client, f"/api/sources/{source['id']}/fetch", {"expected_revision": 2})
    assert first["content_changed"] is True and second["content_changed"] is False
    assert second["document"]["id"] == first["document"]["id"]
    assert len(client.get("/api/state").json()["documents"]) == 1
    assert second["source"]["new_content_status"] == first["source"]["new_content_status"]


@pytest.mark.parametrize("points", [[[0,0], [1,0], [1,1], [0,1]], [[0,0], [1,1], [0,1], [1,0], [0,0]]])
def test_unscaled_drawing_region_still_requires_valid_closed_geometry(client, points):
    material, supplier, quote = create_cost_entities(client)
    project = create_project(client, material)
    fixture = Path(__file__).parent / "fixtures" / "synthetic-vectors.pdf"
    drawing = client.post(f"/api/projects/{project['id']}/drawings", files={"file": (fixture.name, fixture.read_bytes(), "application/pdf")}).json()
    response = client.patch(f"/api/drawings/{drawing['id']}", json={"expected_revision": 1,
                            "regions": [{"name": "Invalid", "points": points, "confirmed": False}]})
    assert response.status_code == 422


def test_csv_import_selected_source_inherits_and_explicit_rows_take_priority(client):
    create_cost_entities(client)
    selected = post(client, "/api/sources", {"name": "Selected source"})
    explicit = post(client, "/api/sources", {"name": "Row source"})
    raw = ("material_name,supplier_name,unit_price,price_unit,quoted_on,source_id\n"
           "Tile,Supplier,80,m2,2026-10-01,\n"
           f"Tile,Supplier,81,m2,2026-10-01,{explicit['id']}\n"
           "Tile,Supplier,82,m2,2026-10-01,missing-source\n").encode()
    response = client.post("/api/quotes/import", data={"source_id": selected["id"]},
                           files={"file": ("quotes.csv", raw, "text/csv")})
    assert response.status_code == 200, response.text
    result = response.json()
    assert result["document"]["source_id"] == selected["id"]
    assert [row["quote"]["source_id"] for row in result["imported"]] == [selected["id"], explicit["id"]]
    assert result["issues"][0]["row"] == 4
    rejected = client.post("/api/quotes/import", data={"source_id": "missing-source"},
                           files={"file": ("quotes.csv", raw, "text/csv")})
    assert rejected.status_code == 404


def test_quote_preserves_material_version_when_material_record_changes(client):
    material, supplier, quote = create_cost_entities(client)
    assert quote["material_revision"] == 1
    changed_material = client.patch(f"/api/materials/{material['id']}", json={"expected_revision": 1, "pack_size": "10"}).json()
    changed_quote = client.patch(f"/api/quotes/{quote['id']}", json={"expected_revision": 1, "unit_price": "90", "material_revision": None}).json()
    assert changed_quote["material_revision"] == 1
    other = post(client, "/api/materials", {"name": "Other", "category": "tile"})
    client.patch(f"/api/materials/{other['id']}", json={"expected_revision": 1, "pack_size": "2"})
    switched = client.patch(f"/api/quotes/{quote['id']}", json={"expected_revision": 2, "material_id": other["id"]}).json()
    assert switched["material_revision"] == 2
    demo = client.get("/api/state?workspace=demo").json()
    assert all(row["material_revision"] == 1 for row in demo["quotes"])
    assert {row["material_id"] for row in demo["quotes"]} == {row["id"] for row in demo["materials"]}


def test_rebinding_cannot_use_unconfirmed_drawing_region(client):
    material, supplier, quote = create_cost_entities(client)
    project = create_project(client, material)
    fixture = Path(__file__).parent / "fixtures" / "synthetic-vectors.pdf"
    drawing = client.post(f"/api/projects/{project['id']}/drawings", files={"file": (fixture.name, fixture.read_bytes(), "application/pdf")}).json()
    region = {"id": "candidate", "name": "Unconfirmed", "points": [[0,0], [10,0], [10,10], [0,10], [0,0]], "confirmed": False}
    drawing = client.patch(f"/api/drawings/{drawing['id']}", json={"expected_revision": 1, "regions": [region]}).json()
    lines = project["lines"]
    lines[0].update({"drawing_id": drawing["id"], "region_id": "candidate", "drawing_revision": None, "quantity": "100"})
    payload = {"expected_revision": 1, "lines": lines}
    assert client.patch(f"/api/projects/{project['id']}", json=payload).status_code == 422
    assert client.post(f"/api/projects/{project['id']}/estimate/preview", json=payload).status_code == 422
    drawing = client.patch(f"/api/drawings/{drawing['id']}", json={"expected_revision": 2, "scale_factor": "0.1", "scale_confirmed": True}).json()
    assert drawing["regions"][0]["area"] == "1.00" and drawing["regions"][0]["confirmed"] is False
    assert client.patch(f"/api/projects/{project['id']}", json=payload).status_code == 422
    assert client.post(f"/api/projects/{project['id']}/estimate/preview", json=payload).status_code == 422
    region["confirmed"] = True
    drawing = client.patch(f"/api/drawings/{drawing['id']}", json={"expected_revision": 3, "regions": [region]}).json()
    accepted = client.patch(f"/api/projects/{project['id']}", json=payload)
    assert accepted.status_code == 200
    assert accepted.json()["lines"][0]["drawing_revision"] == drawing["revision"]


def test_csv_export_uses_frozen_material_and_supplier_identity(client):
    material = post(client, "/api/materials", {"name": "=Original tile", "sku": "SYN-OLD", "spec": "@Original spec", "unit": "m2", "pack_size": "1.44"})
    supplier = post(client, "/api/suppliers", {"name": "+Original supplier"})
    quote = post(client, "/api/quotes", {"material_id": material["id"], "supplier_id": supplier["id"],
                 "unit_price": "80", "price_unit": "m2", "quoted_on": "2026-10-01", "valid_until": "2026-12-31",
                 "region": "Shanghai", "tax_mode": "included", "freight": "0", "price_kind": "project_quote"})
    quote = post(client, f"/api/quotes/{quote['id']}/review", {"expected_revision": 1, "decision": "approved"})
    project = create_project(client, material, quote)
    # Before any estimate exists, export reads the material version pinned by the project.
    client.patch(f"/api/materials/{material['id']}", json={"expected_revision": 1, "name": "Current new tile", "spec": "Current new spec", "sku": "NEW"})
    def exported():
        response = client.get(f"/api/projects/{project['id']}/export?format=csv")
        assert response.status_code == 200
        return list(csv.DictReader(io.StringIO(response.content.decode("utf-8-sig"))))
    before = exported()[0]
    assert before["material_name"] == "'=Original tile" and before["material_spec"] == "'@Original spec"
    assert before["material_sku"] == "SYN-OLD" and before["supplier_name"] == "'+Original supplier"
    assert before["currency"] == "CNY"
    post(client, f"/api/projects/{project['id']}/estimate", {})
    client.patch(f"/api/suppliers/{supplier['id']}", json={"expected_revision": 1, "name": "Renamed supplier"})
    client.patch(f"/api/materials/{material['id']}", json={"expected_revision": 2, "name": "Another current name", "spec": "Another current spec"})
    rows = exported()
    for row in [item for item in rows if item["row_type"] in {"line", "purchase_group"}]:
        assert row["material_name"] == "'=Original tile" and row["material_spec"] == "'@Original spec"
        assert row["material_sku"] == "SYN-OLD" and row["supplier_name"] == "'+Original supplier"
        assert row["currency"] == "CNY"
