"""Phase 2.2 contracts at the HTTP, durable storage and provider boundaries."""
import json
from threading import Event
from time import monotonic, sleep

import httpx
import pytest
from fastapi.testclient import TestClient

from server import manufacturer_search as manufacturer
from server.discovery_jobs import eligible
from server.app import create_app
from server.material_discovery import Discovery
from test_poc_materials import picture, post
from test_poc_studies import create_payload, seed_case


@pytest.fixture
def api(tmp_path, monkeypatch):
    for key in ("OPENAI_API_KEY", "GEMINI_API_KEY"):
        monkeypatch.delenv(key, raising=False)
    app = create_app(tmp_path)
    client = TestClient(app)
    return app, client


def quick(client):
    result = post(client, "/api/poc/studies/quick", json={"name": "  空白项目  ", "region": "上海", "as_of": "2026-12-03"})
    return "/api/poc/studies/" + result["study"]["id"], result


def poll(client, url, timeout=10):
    until = monotonic() + timeout
    while monotonic() < until:
        response = client.get(url)
        assert response.status_code == 200, response.text
        job = response.json()
        if job["status"] != "running":
            assert job["meta"]["status"] == job["status"] and job["meta"]["reason"] == job["reason"]
            return job
        sleep(.035)
    pytest.fail("task did not terminate")


def test_create_empty_draw_and_reopen(api, tmp_path):
    app, client = api
    assert client.post("/api/poc/studies/quick", json={"name": "  "}).status_code == 422
    assert client.post("/api/poc/studies/quick?workspace=demo", json={"name": "test"}).status_code == 422
    path, initial = quick(client)
    study = initial["study"]
    assert study["name"] == "空白项目" and study["source_workspace"] == "local"
    assert study["source"]["as_of"] == "2026-12-03" and study["source"]["region"] == "上海"
    assert study["source"]["zones"] == study["source"]["materials"] == study["source"]["quotes"] == []
    assert app.state.store.get("local", "workbenches", study["source"]["id"]) == study["source"]
    uploaded = post(client, path + "/drawing", files={"file": ("plan.png", picture(), "image/png")},
                    data={"expected_revision": 1})["study"]
    changes = uploaded["changes"]
    changes["canvas"]["zones"] = [dict(id="room", name="客厅", points=[[1, 1], [40, 1], [40, 40], [1, 1]],
                                       drawing_id=uploaded["floorplan"]["id"], drawing_revision=1, page=1)]
    changes.update(selected_zone="room", assignments={"room": study["default_selection"]})
    response = client.patch(path, json={"changes": changes, "expected_revision": uploaded["revision"]})
    assert response.status_code == 200, response.text
    fresh = TestClient(create_app(tmp_path))
    replay = fresh.get(path + "?canvas=true").json()
    assert replay["study"]["changes"]["assignments"] == changes["assignments"]
    assert replay["replacement"]["board"]["quotes"] == []
    board, _ = seed_case(app.state.store)
    confirmed = post(client, "/api/poc/studies", json=create_payload(board))
    frozen = fresh.get("/api/poc/studies/" + confirmed["study"]["id"]).json()["study"]
    assert frozen["source_revision"] == board["revision"]
    assert all(s["quote"] is s["identity"]["quote_id"] is s["identity"]["quote_revision"] is None
               for s in frozen["selections"].values())


def product():
    return dict(brand="Johnson Tiles", name="Public test product", sku="TEST-SKU", spec="600 x 600 mm",
                url="https://www.johnson-tiles.com/products/test")


def test_first_response_recovery_and_default_single_request(api, tmp_path, monkeypatch):
    _, client = api
    path, _ = quick(client)
    url = path + "/materials/discover/jobs"
    began, release = Event(), Event()
    calls = []
    monkeypatch.setenv("OPENAI_API_KEY", "fixture")
    monkeypatch.setenv("AURORA_SKIP_URL_VERIFY", "1")

    def provider(prompt, timeout):
        calls.append(timeout)
        began.set()
        assert release.wait(8)
        return json.dumps([product()]), [], []

    monkeypatch.setattr(manufacturer, "_call_openai", provider)
    query = Discovery(surface="floor", brief="Johnson", live=True)
    assert query.hunt_prices is False
    try:
        response = post(client, url, json=query.model_dump(mode="json"))
        assert response["status"] == "running" and response["localItems"] and response["deadlineAt"]
        assert began.wait(2)
        assert client.get(url).json()[0]["job_id"] == response["job_id"]
    finally:
        release.set()
    detail = url + "/" + response["job_id"]
    job = poll(client, detail)
    assert job["status"] == "completed" and job["liveItems"][0]["sku"] == "TEST-SKU"
    assert len(calls) == 1 and 0 < calls[0] <= 45
    assert len({c["id"] for c in job["items"]}) == len(job["items"])
    assert TestClient(create_app(tmp_path)).get(detail).json() == job


def test_budget_keeps_brand_when_price_hangs(api, monkeypatch):
    _, client = api
    path, _ = quick(client)
    url = path + "/materials/discover/jobs"
    release = Event()
    calls = []
    monkeypatch.setenv("OPENAI_API_KEY", "fixture")
    monkeypatch.setenv("AURORA_SKIP_URL_VERIFY", "1")

    def provider(prompt, timeout):
        calls.append(timeout)
        if "Track B" in prompt:
            release.wait(9)
            return "[]", [], []
        return json.dumps([product()]), [], []

    monkeypatch.setattr(manufacturer, "_call_openai", provider)
    started = monotonic()
    try:
        response = post(client, url, json=dict(surface="floor", brief="Johnson", live=True, hunt_prices=True, budget_seconds=5))
        job = poll(client, url + "/" + response["job_id"])
        assert 4.5 <= monotonic() - started < 6.6
        assert len(calls) == 2 and all(0 < t <= 5 for t in calls)
        assert (job["status"], job["reason"]) == ("partial", "brand_ok_price_timeout")
        assert job["liveItems"][0]["sku"] == "TEST-SKU"
    finally:
        release.set()


@pytest.mark.parametrize("expected", ["no_provider_key", "rate_limited", "provider_error"])
def test_provider_failures(api, monkeypatch, expected):
    _, client = api
    path, _ = quick(client)
    url = path + "/materials/discover/jobs"
    if expected != "no_provider_key":
        monkeypatch.setenv("OPENAI_API_KEY", "fixture")

        def provider(*args):
            status = 429 if expected == "rate_limited" else 502
            httpx.Response(status, request=httpx.Request("POST", "https://fixture.invalid")).raise_for_status()

        monkeypatch.setattr(manufacturer, "_call_openai", provider)
    first = post(client, url, json=dict(surface="floor", brief="Johnson", live=True))
    job = poll(client, url + "/" + first["job_id"])
    assert (job["status"], job["reason"]) == ("failed", expected)
    assert job["items"] == first["localItems"]


def test_auto_add_and_retry_preserve_manual_price_and_room(api, monkeypatch):
    app, client = api
    board, _ = seed_case(app.state.store)
    study = post(client, "/api/poc/studies", json=create_payload(board))["study"]
    path = "/api/poc/studies/" + study["id"]
    url = path + "/materials/discover/jobs"
    monkeypatch.setenv("OPENAI_API_KEY", "fixture")
    monkeypatch.setenv("AURORA_SKIP_URL_VERIFY", "1")
    monkeypatch.setattr(manufacturer, "_call_openai", lambda *a: (json.dumps([product()]), [], []))
    job = post(client, url, json=dict(brief="Johnson", surface="floor", live=True, auto_add=True))
    detail = url + "/" + job["job_id"]
    job = poll(client, detail)
    mid = job["liveItems"][0]["id"]
    assert mid in job["autoAddedIds"]
    first = client.get(path).json()["study"]
    assert first["changes"]["assignments"] == study["changes"]["assignments"]
    edited = client.patch(path + "/materials/" + mid, json={"expected_revision": first["revision"], "unit_price": 137})
    assert edited.status_code == 200, edited.text
    retry = post(client, detail + "/retry")
    final = poll(client, url + "/" + retry["job_id"])
    assert final["autoAddedIds"] == [] and final["retryOf"] == job["job_id"]
    assert client.get(url).json()[0]["job_id"] == retry["job_id"]
    reopened = client.get(path).json()["study"]
    assert reopened["revision"] == edited.json()["study"]["revision"]
    assert reopened["changes"]["assignments"] == study["changes"]["assignments"]
    assert reopened["pool_materials"][mid]["unitPrice"] == 137
    assert set(reopened["pool_materials"]) == set(first["pool_materials"])
    assert post(client, detail + "/pool") == {"addedIds": []}


def test_fallback_clips_each_provider_to_remaining_budget(tmp_path, monkeypatch):
    monkeypatch.setattr(manufacturer, "live_providers_available", lambda: ["openai", "gemini"])
    timeouts = []
    blocked = Event()

    def first(prompt, timeout):
        timeouts.append(timeout)
        sleep(.08)
        raise httpx.ConnectError("fixture")

    def second(prompt, timeout):
        timeouts.append(timeout)
        blocked.wait(3)
        return "[]", [], []

    monkeypatch.setattr(manufacturer, "_call_openai", first)
    monkeypatch.setattr(manufacturer, "_call_gemini", second)
    try:
        start = monotonic()
        res = manufacturer.search_manufacturer_live("test query", "floor", tmp_path, deadline_monotonic=start + .35)
        assert res["reason"] == "deadline_exceeded"
        assert monotonic() - start < 1
        assert 0 < timeouts[1] < timeouts[0] <= .35 + 1e-6
    finally:
        blocked.set()


def test_interrupted_job_recovery_and_scope(api, tmp_path):
    _, client = api
    path, study = quick(client)
    url = path + "/materials/discover/jobs"
    for budget in (4, 91):
        assert client.post(url, json=dict(surface="floor", budget_seconds=budget)).status_code == 422
    initial = post(client, url, json=dict(surface="floor", brief="Johnson"))
    jid = initial["job_id"]
    file = tmp_path / "local" / "swatches" / study["study"]["id"] / "discovery-jobs" / (jid + ".json")
    interrupted = dict(initial, status="running", stage="price")
    file.write_text(json.dumps(interrupted), encoding="utf-8")
    fresh = TestClient(create_app(tmp_path))
    restored = fresh.get(url + "/" + jid).json()
    assert (restored["status"], restored["reason"]) == ("partial", "interrupted")
    assert restored["localItems"] == initial["localItems"]
    assert json.loads(file.read_text(encoding="utf-8")) == restored
    other, _ = quick(client)
    assert fresh.get(other + "/materials/discover/jobs/" + jid).status_code == 404
    assert fresh.get(url + "/" + jid + "?workspace=demo").status_code == 404


def test_candidate_gate_requires_product_identity_and_attributable_source():
    card = dict(id="web-ea77ba12", sku="SKU-002", brand="Manufacturer", name="Product",
                sourceKind="web_manufacturer", sources=[dict(url="https://example.com/product/sku-002", verified=True)])
    assert eligible(card)
    for change in ({"brand": "公开厂家"}, {"sku": "EA77BA12"}, {"hasProductSource": False},
                   {"referenceKind": "category_reference"}, {"referenceBasis": "同类样例"},
                   {"sources": [{"url": "https://example.com/", "verified": True}]}, {"sources": []}):
        assert not eligible(card | change)
