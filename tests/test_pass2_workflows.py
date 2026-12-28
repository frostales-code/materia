"""Desktop workflows at the study API boundary."""
from io import BytesIO

import httpx
import pytest
from fastapi.testclient import TestClient
from PIL import Image
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen.canvas import Canvas

from server import material_intake, poc_canvas
from server.app import create_app
from test_poc_canvas import edit, image_bytes, patch, studio_partition_dxf, upload
from test_poc_materials import picture, post
from test_stage22_projects_and_jobs import quick


@pytest.fixture
def blank(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        path, data = quick(client)
        yield client, path, data["study"]


def test_webp_oriented_png_preview_and_validation(blank):
    client, path, study = blank
    raw = BytesIO()
    exif = Image.Exif()
    exif[274] = 6
    Image.new("RGB", (160, 90)).save(raw, "WEBP", exif=exif)
    for invalid in (b"bad", image_bytes("PNG"), raw.getvalue()[:20]):
        assert upload(client, path, study, "plan.webp", invalid).status_code == 422
    for size in ((8001, 1), (4001, 4000)):
        oversized = BytesIO()
        Image.new("RGB", size).save(oversized, "WEBP")
        assert upload(client, path, study, "big.webp", oversized.getvalue()).status_code == 422
    result = upload(client, path, study, "plan.webp", raw.getvalue())
    assert result.status_code == 200, result.text
    plan = result.json()["study"]["floorplan"]
    assert (plan["bounds"]["width"], plan["bounds"]["height"]) == (90, 160)
    preview = client.get(f"{path}/drawing/{plan['id']}/preview")
    assert preview.status_code == 200 and preview.headers["content-type"] == "image/png"
    with Image.open(BytesIO(preview.content)) as image:
        assert image.format == "PNG" and image.size == (90, 160)
        image.load()


def test_readoption_preserves_only_surviving_constraints_and_reports_dxf_mode(blank):
    client, path, study = blank
    first = upload(client, path, study, "plan.dxf", studio_partition_dxf()).json()
    endpoint = path + "/drawing/extract-contours"
    adopted = post(client, endpoint, json={"expected_revision": first["study"]["revision"]})
    payload = edit(adopted)
    canvas = payload["changes"]["canvas"]
    a, b = canvas["zones"][:2]
    canvas["constraints"] = [
        {"kind": "orthogonal", "active": False, "id": "kept", "zoneId": a["id"], "vertexIndex": 0},
        {"kind": "parallel", "active": False, "id": "removed",
         "a": {"zoneId": a["id"], "edgeIndex": 0}, "b": {"zoneId": b["id"], "edgeIndex": 0}},
    ]
    saved = patch(client, path, payload)
    again = post(client, endpoint, json={"expected_revision": saved["study"]["revision"]})
    assert [c["id"] for c in again["study"]["changes"]["canvas"]["constraints"]] == ["kept", "removed"]
    reduced = post(client, endpoint, json={"expected_revision": again["study"]["revision"],
                                         "selected_ids": [a["id"]], "confirm_replace": True})
    assert [c["id"] for c in reduced["study"]["changes"]["canvas"]["constraints"]] == ["kept"]
    for mode in ("overlay", "source_copy"):
        exported = client.get(path + "/export-dxf", params={"expected_revision": reduced["study"]["revision"], "mode": mode})
        assert exported.status_code == 200, exported.text[:100]
        assert exported.headers["X-Aurora-CAD-Mode"] == mode


def test_changed_endpoints_invalidate_only_related_constraints():
    room = {"id": "one", "points": [[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]}
    locks = [{"kind": "edge_length", "zoneId": "one", "edgeIndex": i, "lengthM": 2,
              "id": str(i), "active": True} for i in range(4)]
    changed = {"id": "one", "points": [[0, 0], [3, 0], [2, 2], [0, 2], [0, 0]]}
    assert poc_canvas._retained_constraints({"zones": [room], "constraints": locks}, [changed]) == locks[2:]


def test_pdf_manual_page_does_not_require_vectors(blank, monkeypatch):
    client, path, study = blank
    raw = BytesIO()
    pdf = Canvas(raw, pagesize=(600, 400))
    pdf.rect(10, 10, 150, 160)
    pdf.showPage()
    pdf.setPageSize((400, 600))
    pdf.drawImage(ImageReader(BytesIO(image_bytes("PNG"))), 0, 0, 400, 600)
    pdf.save()
    uploaded = upload(client, path, study, "mixed.pdf", raw.getvalue()).json()
    args = {"expected_revision": uploaded["study"]["revision"], "page_index": 1}
    endpoint = path + "/drawing/extract-contours"
    assert post(client, endpoint, json={**args, "adopt": False})["contours"] == []
    monkeypatch.setattr(poc_canvas, "_cached_extract_contours", lambda *a, **k: pytest.fail("vector extraction attempted"))
    result = post(client, endpoint, json={**args, "page_only": True})
    plan = result["study"]["floorplan"]
    assert plan["page_index"] == 1 and plan["bounds"]["height"] == 600
    assert result["study"]["changes"]["canvas"]["zones"] == []
    preview = client.get(f"{path}/drawing/{plan['id']}/preview")
    assert preview.status_code == 200 and preview.headers["content-type"] == "image/png"


@pytest.mark.parametrize("status", ["unconfigured", "provider_error", "no_text", "ok"])
def test_intake_ocr_status(blank, monkeypatch, status):
    client, path, _ = blank
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("AURORA_VISION_API_KEY", raising=False)
    if status != "unconfigured":
        monkeypatch.setenv("AURORA_VISION_API_KEY", "test-only")

    def respond(*args, **kwargs):
        assert status != "unconfigured"
        if status == "provider_error":
            raise httpx.ConnectError("offline")
        text = "600x600" if status == "ok" else "   "
        return httpx.Response(200, json={"choices": [{"message": {"content": text}}]},
                              request=httpx.Request("POST", args[0]))

    monkeypatch.setattr(material_intake.httpx, "post", respond)
    card = post(client, path + "/materials/intake", files={"file": ("sample.png", picture(), "image/png")},
                data={"surface": "floor"})
    assert card["ocr_status"] == status
    assert bool(card.get("ocr_warning")) == (status != "ok")
    assert card["imageUrl"]
