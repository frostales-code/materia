import json

import pytest
from fastapi.testclient import TestClient

from server.app import create_app
from server.local_ai import AIError, EXPECTED_DIGEST, MAX_INPUT, MODEL, LocalAI


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path / "ai")) as instance:
        yield instance


def candidate_fields(**overrides):
    return {"material_name": "Tile", "unit_price": None, "price_unit": None, "quoted_on": None,
            "valid_until": None, "tax_mode": "unknown", "freight": None, "spec": None,
            "evidence_line_ids": [1], **overrides}


def install_provider(client, candidates, digest=EXPECTED_DIGEST):
    calls = []
    def request(path, payload=None, timeout=5):
        calls.append((path, payload, timeout))
        if path == "/api/tags":
            return {"models": [{"name": MODEL, "digest": digest}]}
        return {"response": json.dumps({"candidates": [candidate_fields(**item) for item in candidates]}), "thinking": "NEVER SAVE THIS"}
    client.app.state.local_ai._request = request
    return calls


def upload(client, text="Sample tile price unknown. Taxes unknown."):
    return client.post("/api/documents/upload", files={"file": ("sample.txt", text.encode(), "text/plain")}).json()


def test_local_ai_verified_status_and_missing_prices_remain_null(client):
    text = "Sample tile price unknown. Taxes unknown."
    calls = install_provider(client, [{"material_name": "Sample tile", "evidence_line_ids": [1]}])
    status = client.get("/api/ai/status").json()
    assert status["online"] and status["ready"] and status["digest_verified"]
    document = upload(client, text)
    response = client.post(f"/api/documents/{document['id']}/extract", json={"expected_revision": 1})
    assert response.status_code == 200, response.text
    result = response.json()
    candidate = result["ai_extraction"]["candidates"][0]
    assert candidate["unit_price"] is None and candidate["freight"] is None
    assert candidate["tax_mode"] == "unknown" and candidate["evidence_aligned"] is True
    assert result["text"] == text and result["revision"] == 2
    assert result["ai_extraction"]["source_sha256"] == document["sha256"]
    assert result["ai_extraction"]["digest"] == EXPECTED_DIGEST
    assert "NEVER SAVE THIS" not in json.dumps(result)
    assert client.get("/api/state").json()["quotes"] == []
    assert client.get("/api/state").json()["capabilities"]["local_ai_available"] == "check_/api/ai/status"
    generated = next(item for item in calls if item[0] == "/api/generate")
    assert generated[1]["model"] == MODEL and generated[1]["think"] is False
    assert generated[1]["stream"] is False and generated[2] == 150
    assert generated[1]["options"]["num_predict"] == 800


@pytest.mark.parametrize("models,online", [([], True), ([{"name": MODEL, "digest": "changed"}], True), (None, False)])
def test_offline_missing_or_changed_digest_never_generates(client, models, online):
    paths = []
    def request(path, payload=None, timeout=5):
        paths.append(path)
        if models is None:
            raise AIError(503, "Not installed")
        return {"models": models}
    client.app.state.local_ai._request = request
    status = client.get("/api/ai/status").json()
    assert status["online"] is online and status["ready"] is False
    document = upload(client)
    response = client.post(f"/api/documents/{document['id']}/extract", json={"expected_revision": 1})
    assert response.status_code == 503
    assert set(paths) == {"/api/tags"}
    assert client.get("/api/state").json()["documents"][0]["revision"] == 1


@pytest.mark.parametrize("candidate", [
    {"material_name": "Tile", "unit_price": 80, "evidence_line_ids": [1]},
    {"material_name": "Tile", "unit_price": "NaN", "evidence_line_ids": [1]},
    {"material_name": "Tile", "price_unit": "kg", "evidence_line_ids": [1]},
    {"material_name": "Tile", "evidence_line_ids": [99]},
    {"material_name": "Tile", "quoted_on": "not-a-date", "evidence_line_ids": [1]},
])
def test_invalid_or_unaligned_candidate_does_not_write(client, candidate):
    install_provider(client, [candidate])
    document = upload(client)
    response = client.post(f"/api/documents/{document['id']}/extract", json={"expected_revision": 1})
    assert response.status_code == 422
    preserved = client.get("/api/state").json()["documents"][0]
    assert preserved["revision"] == 1 and "ai_extraction" not in preserved


def test_bad_json_and_timeout_are_clear_and_leave_document_unchanged(client):
    document = upload(client)
    def invalid_json(path, payload=None, timeout=5):
        return {"models": [{"name": MODEL, "digest": EXPECTED_DIGEST}]} if path == "/api/tags" else {"response": "not JSON"}
    client.app.state.local_ai._request = invalid_json
    assert client.post(f"/api/documents/{document['id']}/extract", json={"expected_revision": 1}).status_code == 422
    def timed_out(path, payload=None, timeout=5):
        if path == "/api/tags":
            return {"models": [{"name": MODEL, "digest": EXPECTED_DIGEST}]}
        raise AIError(504, "Timeout")
    client.app.state.local_ai._request = timed_out
    assert client.post(f"/api/documents/{document['id']}/extract", json={"expected_revision": 1}).status_code == 504
    assert client.get("/api/state").json()["documents"][0]["revision"] == 1


def test_version_conflicts_isolation_and_one_concurrent_extract(client):
    calls = install_provider(client, [{"material_name": "Tile", "evidence_line_ids": [1]}])
    document = upload(client)
    path = f"/api/documents/{document['id']}/extract"
    assert client.post(path + "?workspace=demo", json={"expected_revision": 1}).status_code == 404
    assert client.post(path, json={"expected_revision": 2}).status_code == 409
    assert not calls
    client.app.state.local_ai.lock.acquire()
    try:
        assert client.post(path, json={"expected_revision": 1}).status_code == 429
    finally:
        client.app.state.local_ai.lock.release()
    assert client.post(path, json={"expected_revision": 1}).status_code == 200
    count = len(calls)
    assert client.post(path, json={"expected_revision": 1}).status_code == 409 and len(calls) == count


def test_changed_document_during_inference_does_not_overwrite_new_version(client):
    document = upload(client)
    provider = client.app.state.local_ai
    def changing_request(path, payload=None, timeout=5):
        if path == "/api/tags":
            return {"models": [{"name": MODEL, "digest": EXPECTED_DIGEST}]}
        client.app.state.store.write("local", "documents", {"text": "User revised original"}, document["id"], 1)
        return {"response": json.dumps({"candidates": [candidate_fields()]})}
    provider._request = changing_request
    response = client.post(f"/api/documents/{document['id']}/extract", json={"expected_revision": 1})
    assert response.status_code == 409
    stored = client.get("/api/state").json()["documents"][0]
    assert stored["text"] == "User revised original" and "ai_extraction" not in stored


def test_input_is_bounded_and_reported(client):
    calls = install_provider(client, [])
    text = "a" * (MAX_INPUT + 100)
    document = upload(client, text)
    result = client.post(f"/api/documents/{document['id']}/extract", json={"expected_revision": 1}).json()
    assert result["ai_extraction"]["truncated"] is True
    assert result["ai_extraction"]["input_characters"] == MAX_INPUT
    prompt = next(call[1]["prompt"] for call in calls if call[0] == "/api/generate")
    assert "a" * (MAX_INPUT + 1) not in prompt


def test_model_replacement_during_inference_is_not_saved(client):
    document = upload(client)
    tags_calls = 0
    def replacing_request(path, payload=None, timeout=5):
        nonlocal tags_calls
        if path == "/api/tags":
            tags_calls += 1
            return {"models": [{"name": MODEL, "digest": EXPECTED_DIGEST if tags_calls == 1 else "replacement"}]}
        return {"response": json.dumps({"candidates": []})}
    client.app.state.local_ai._request = replacing_request
    assert client.post(f"/api/documents/{document['id']}/extract", json={"expected_revision": 1}).status_code == 503
    assert client.get("/api/state").json()["documents"][0]["revision"] == 1


@pytest.mark.parametrize("ids", [[0], [4], [1, 1], [2], [], [True]])
def test_invalid_empty_or_duplicate_evidence_lines_are_rejected(client, ids):
    install_provider(client, [{"evidence_line_ids": ids}])
    document = upload(client, "line one\n\nline three\n")
    response = client.post(f"/api/documents/{document['id']}/extract", json={"expected_revision": 1})
    assert response.status_code == 422
    assert client.get("/api/state").json()["documents"][0]["revision"] == 1


def test_original_line_breaks_are_preserved_in_evidence_span(client):
    install_provider(client, [{"evidence_line_ids": [1, 3]}])
    text = "line one\r\n\r\nline three\r\n"
    document = upload(client, text)
    # TXT extraction normalizes line breaks on read; compare against the actual Document.text.
    response = client.post(f"/api/documents/{document['id']}/extract", json={"expected_revision": 1})
    assert response.status_code == 200, response.text
    quoted = response.json()["ai_extraction"]["candidates"][0]["evidence_quote"]
    assert quoted == document["text"]
    assert "\n\n" in quoted


@pytest.mark.parametrize("missing", ["unit_price", "price_unit", "quoted_on", "freight", "spec", "tax_mode"])
def test_model_fields_are_required_even_when_nullable(client, missing):
    partial = candidate_fields()
    partial.pop(missing)
    def request(path, payload=None, timeout=5):
        if path == "/api/tags":
            return {"models": [{"name": MODEL, "digest": EXPECTED_DIGEST}]}
        return {"response": json.dumps({"candidates": [partial]})}
    client.app.state.local_ai._request = request
    document = upload(client)
    response = client.post(f"/api/documents/{document['id']}/extract", json={"expected_revision": 1})
    assert response.status_code == 422
    assert client.get("/api/state").json()["documents"][0]["revision"] == 1
