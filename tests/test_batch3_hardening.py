"""Regression tests for Batch 3 hardening: URL probe gates (P1-6), single-call discovery (P1-5), and PDF LLM review confirmation (P1-4)."""
from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from server import manufacturer_search
from server.adapters import pdf_llm_extractor
from server.app import create_app
from test_poc import seed


def _patch_mock_http(monkeypatch, handler):
    monkeypatch.delenv("AURORA_SKIP_URL_VERIFY", raising=False)
    monkeypatch.setattr(manufacturer_search, "_is_public_host", lambda host: True)
    real_client = httpx.Client

    def fake_client(*args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_client(*args, **kwargs)

    monkeypatch.setattr(manufacturer_search.httpx, "Client", fake_client)


@pytest.mark.parametrize(
    ("status_code", "headers", "body", "expected_reason"),
    [
        (204, {"content-type": "text/html"}, b"", "no_content"),
        (200, {"content-type": "text/html"}, b"   \n  ", "empty_body"),
        (201, {"content-type": "text/html"}, b"<html><title>Created</title><body>Product detail content here</body></html>", "non_200_status"),
        (200, {"content-type": "text/html"}, b"<html><head><title>Sign In</title></head><body><p>Welcome back</p></body></html>", "captcha_or_login"),
        (200, {"content-type": "text/html"}, b"<html><head><title>Catalog</title></head><body><form action='/auth'><label>Password</label><input type='password' name='pw'/></form></body></html>", "login_form"),
        (200, {"content-type": "text/html"}, b"<html><head><meta http-equiv='refresh' content='0;url=/signin'/><title>Product</title></head><body>Redirecting...</body></html>", "login_wall"),
        (200, {"content-type": "text/html"}, b"<html><head></head><body>   </body></html>", "empty_html_content"),
        (206, {"content-type": "application/pdf"}, b"%PDF-1.7\nbody", "invalid_partial_content"),
        (206, {"content-type": "application/pdf", "content-range": "bytes 0-50/1000"}, b"%PDF-1.7\nshort", "truncated_partial_content"),
    ],
)
def test_probe_url_blocks_204_empty_login_wall_and_bad_partial(monkeypatch, status_code, headers, body, expected_reason):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(status_code, headers=headers, content=body, request=request)

    _patch_mock_http(monkeypatch, handler)
    probe = manufacturer_search._probe_url("https://example-tiles.com/products/terrazzo-600")
    assert probe["ok"] is False
    assert probe.get("blockedReason") == expected_reason


def test_probe_url_accepts_valid_200_html_and_verified_206_pdf(monkeypatch):
    pdf_chunk = b"%PDF-1.7\n" + b"0" * 91  # 100 bytes total -> bytes 0-99

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith(".pdf"):
            return httpx.Response(
                206,
                headers={"content-type": "application/pdf", "content-range": "bytes 0-99/10240"},
                content=pdf_chunk,
                request=request,
            )
        return httpx.Response(
            200,
            headers={"content-type": "text/html; charset=utf-8"},
            content=b"<html><head><title>Marazzi Concept Bianco 600x600</title></head><body><h1>Concept Bianco Porcelain Tile</h1><p>Thickness 9.5mm, R10 slip resistance, 1.44 m2 per box.</p></body></html>",
            request=request,
        )

    _patch_mock_http(monkeypatch, handler)

    html_probe = manufacturer_search._probe_url("https://example-tiles.com/products/concept-bianco")
    assert html_probe["ok"] is True
    assert html_probe["status"] == 200
    assert html_probe["isPdf"] is False
    assert html_probe["partialRange"] is False

    pdf_probe = manufacturer_search._probe_url("https://example-tiles.com/docs/concept-bianco.pdf")
    assert pdf_probe["ok"] is True
    assert pdf_probe["status"] == 206
    assert pdf_probe["isPdf"] is True
    assert pdf_probe["partialRange"] is True


def test_ordinary_discover_enforces_single_provider_call_budget(tmp_path, monkeypatch):
    app = create_app(tmp_path)
    seed(app.state.store)
    client = TestClient(app)
    assert client.post("/api/poc?workspace=demo").status_code == 200
    monkeypatch.setenv("OPENAI_API_KEY", "fixture-key")
    monkeypatch.setenv("AURORA_SKIP_URL_VERIFY", "1")
    calls: list[str] = []

    def fake_openai(prompt: str, timeout: float = 35.0):
        calls.append(prompt)
        return json.dumps([
            {
                "brand": "东鹏",
                "name": "爵士白柔光瓷砖",
                "sku": "DP-SINGLE-6012",
                "spec": "600×1200mm",
                "thickness": "9.5mm",
                "packSizeM2": 1.44,
                "url": "https://www.dongpeng.net/product/dp-single-6012",
            }
        ]), [], []

    monkeypatch.setattr(manufacturer_search, "_call_openai", fake_openai)

    res = client.post(
        "/api/poc/materials/discover?workspace=demo",
        json={"brief": "东鹏 爵士白 600x1200", "surface": "floor", "limit": 12, "live": True, "refresh": True},
    )
    assert res.status_code == 200
    body = res.json()
    assert len(calls) == 1
    assert body["liveMeta"]["triggered"] is True
    assert body["liveMeta"]["priceHuntCount"] == 0


def test_import_pdf_llm_dry_run_review_and_confirm_flow(tmp_path, monkeypatch):
    app = create_app(tmp_path)
    seed(app.state.store)
    client = TestClient(app)
    study_res = client.post("/api/poc?workspace=demo")
    assert study_res.status_code == 200
    rev = study_res.json()["study"]["revision"]

    pdf_path = Path(__file__).resolve().parents[1] / "verification" / "phase1_samples" / "pdfs" / "marazzi_it_packing.pdf"
    pdf_bytes = pdf_path.read_bytes()

    fake_payload = {
        "documentMeta": {"docKind": "brand_catalog", "brand": "Marazzi", "region": "Italy", "quotedOn": "2026-01"},
        "items": [
            {
                "brand": "Marazzi",
                "name": "Concept Bianco",
                "sku": "R284",
                "surface": "floor",
                "spec": "600×600mm",
                "thickness": "9.5mm",
                "packSizeM2": 1.44,
                "packUnit": "箱",
                "priceTierKind": "inquiry",
                "citations": {"sku": {"page": 3, "quote": "R284 Concept Bianco"}},
            }
        ],
    }

    real_extract = pdf_llm_extractor.extract_pdf_skus_with_llm

    def fake_extract(blob, filename, **kwargs):
        return real_extract(
            blob,
            filename,
            page_numbers=[3],
            doc_kind="brand_catalog",
            default_surface="floor",
            provider="deepseek",
            model="deepseek-chat",
            llm_runner=lambda sys_p, usr_p, pages: (
                fake_payload,
                {"promptTokens": 420, "completionTokens": 180, "totalTokens": 600},
                123.4,
            ),
        )

    monkeypatch.setattr(pdf_llm_extractor, "extract_pdf_skus_with_llm", fake_extract)

    res = client.post(
        "/api/poc/materials/import-pdf-llm?workspace=demo",
        data={"surface": "floor", "doc_kind": "brand_catalog", "pages": "3", "dry_run": "true", "review": "true"},
        files={"file": ("marazzi_it_packing.pdf", pdf_bytes, "application/pdf")},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["dryRun"] is True
    assert data["reviewId"]
    assert data["summary"]["parsedCount"] == 1
    assert data["telemetry"]["model"] == "deepseek-chat"
    assert data["telemetry"]["usage"]["totalTokens"] == 600
    card_id = data["items"][0]["id"]
    assert data["items"][0]["brochureUrl"].endswith(".pdf")

    confirm = client.post(
        "/api/poc/materials/pdf/confirm?workspace=demo",
        json={
            "review_id": data["reviewId"],
            "destination": "team",
            "material_ids": [card_id],
            "expected_revision": rev,
            "canvas": False,
        },
    )
    assert confirm.status_code == 200
    assert confirm.json()["saved"]["total"] >= 1
