"""Registered materials, confirmed boundary adoption, and colored DXF copies."""
from copy import deepcopy
from decimal import Decimal
import io
from pathlib import Path

import ezdxf
from fastapi.testclient import TestClient
import pytest

from server.app import create_app


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path / "data")) as value:
        yield value


def source_board(client, tmp_path, format="dxf", confirmed=True, scale=True):
    project = client.post("/api/projects", json={"name": "Boundary selection", "budget": "5000", "as_of": "2026-10-07",
        "lines": [{"id": "existing", "name": "Preserved existing zone", "quantity": "2", "surface_type": "floor"}]}).json()
    path = tmp_path / ("source." + format)
    if format == "dxf":
        document = ezdxf.new("R2010")
        document.header["$INSUNITS"] = 4
        document.modelspace().add_lwpolyline([(-20, -10), (80, -10), (80, 40), (-20, 40)], close=True)
        document.modelspace().add_line((-100, -100), (200, 100))
        document.saveas(path)
    else:
        path.write_bytes((Path(__file__).parent / "fixtures" / "synthetic-vectors.pdf").read_bytes())
    upload = client.post(f"/api/projects/{project['id']}/drawings", files={"file": (path.name, path.read_bytes())})
    assert upload.status_code == 200, upload.text
    drawing = upload.json()
    regions = deepcopy(drawing["regions"])
    for region in regions:
        region["confirmed"] = confirmed and scale
    drawing = client.patch(f"/api/drawings/{drawing['id']}", json={"expected_revision": 1, "scale_factor": "0.1",
        "scale_confirmed": scale, "regions": regions}).json()
    created = client.post("/api/workbenches", json={"project_id": project["id"]})
    assert created.status_code == 200, created.text
    return created.json()["board"], drawing, path


def adopt(client, board, drawing, region_ids=None, **extra):
    return client.post(f"/api/workbenches/{board['id']}/regions", json={"expected_revision": board["revision"],
        "drawing_id": drawing["id"], "expected_drawing_revision": drawing["revision"],
        "region_ids": region_ids or [drawing["regions"][0]["id"]], **extra})


def catalog(client, board, material, **extra):
    return client.post(f"/api/workbenches/{board['id']}/catalog", json={"expected_revision": board["revision"],
        "material_id": material["id"], "expected_material_revision": material["revision"], **extra})


def export_params(board, drawing, mode="source_copy", page=1):
    return {"drawing_id": drawing["id"], "expected_revision": board["revision"],
            "expected_drawing_revision": drawing["revision"], "mode": mode, "page": page}


def test_material_images_tags_extended_categories_and_legacy_defaults(client, monkeypatch):
    monkeypatch.setattr("httpx.get", lambda *args, **kwargs: pytest.fail("Image URL must not be fetched by server"))
    material = client.post("/api/materials", json={"name": "Oak floor", "category": "wood", "image_url": "https://example.com/oak.jpg",
        "image_source": "User supplied product sheet", "image_kind": "product", "tags": [" Oak ", "oak", "Matte", "自然纹理"]})
    assert material.status_code == 200, material.text
    item = material.json()
    assert item["tags"] == ["Oak", "Matte", "自然纹理"] and item["image_kind"] == "product"
    assert client.get("/api/materials/search", params={"q": "oak matte", "category": "wood", "tag": "OAK"}).json()["materials"] == [item]
    assert client.get("/api/materials/search", params={"tag": "missing"}).json()["total"] == 0
    assert client.get("/api/materials/search", params={"workspace": "demo", "q": "oak"}).json()["total"] == 0
    assert client.get("/api/materials/search", params={"workspace": "bad"}).status_code == 422
    local = client.post("/api/materials", json={"name": "Stone reference", "category": "stone", "image_url": "assets/stone.svg", "image_kind": "illustrative"}).json()
    assert local["image_url"] == "/assets/stone.svg"
    legacy = client.app.state.store.write("local", "materials", {"name": "Legacy", "category": "metal", "unit": "m2"})
    current = client.get(f"/api/materials/{legacy['id']}").json()
    assert current["image_url"] == "" and current["tags"] == [] and current["image_kind"] == "none"
    state = client.get("/api/state").json()
    assert next(row for row in state["materials"] if row["id"] == legacy["id"])["tags"] == []


@pytest.mark.parametrize("url", ["javascript:alert(1)", "file:///private/foo.jpg", "data:image/png,a", "http://example.com/a",
    "//example.com/image.jpg", "/other/private.jpg", "/assets/../private.jpg", "/assets/%2e%2e/private.jpg",
    "/assets/a\\b.jpg", "https://user:password@example.com/a.jpg", "https://example.com:bad/a.jpg"])
def test_material_images_reject_unsafe_or_non_allowed_locations(client, url):
    response = client.post("/api/materials", json={"name": "Invalid", "image_url": url})
    assert response.status_code == 422


@pytest.mark.parametrize("tags", [["x" * 41], [""], ["\n"], ["a"] * 31])
def test_material_tag_limits(client, tags):
    assert client.post("/api/materials", json={"name": "Invalid", "tags": tags}).status_code == 422


def test_adoption_uses_live_confirmed_geometry_and_preserves_existing_board(client, tmp_path):
    board, drawing, _ = source_board(client, tmp_path)
    result = adopt(client, board, drawing)
    assert result.status_code == 200, result.text
    current = result.json()["board"]
    assert current["revision"] == board["revision"] + 1
    assert current["zones"][0] == board["zones"][0] and current["budget"] == board["budget"]
    for field in ["materials", "quotes", "suppliers", "attributes", "requirements"]:
        assert current[field] == board[field]
    zone = current["zones"][-1]
    assert Decimal(zone["quantity"]) == Decimal("50") and zone["points"] == drawing["regions"][0]["points"]
    assert zone["drawing_revision"] == drawing["revision"] and zone["region_id"] == drawing["regions"][0]["id"]
    finish = next(item for item in current["finishes"] if item["id"] == zone["finish_id"])
    assert finish["material_id"] is None and finish["quote_id"] is None and finish["code"]
    assert result.json()["computed"]["estimate"]["total"] is None
    assert adopt(client, current, drawing).status_code == 422
    assert adopt(client, board, drawing).status_code == 409
    assert adopt(client, current, drawing, quantity="999").status_code == 422
    assert client.get(f"/api/workbenches/{board['id']}").json()["board"]["revision"] == current["revision"]


@pytest.mark.parametrize("confirmed,scale", [(False, True), (False, False)])
def test_adoption_requires_source_confirmation(client, tmp_path, confirmed, scale):
    board, drawing, _ = source_board(client, tmp_path, confirmed=confirmed, scale=scale)
    assert adopt(client, board, drawing).status_code == 422
    assert client.get(f"/api/workbenches/{board['id']}").json()["board"]["revision"] == 1


def test_adoption_rejects_duplicate_batch_stale_cross_project_and_workspace(client, tmp_path):
    board, drawing, _ = source_board(client, tmp_path)
    region_id = drawing["regions"][0]["id"]
    assert adopt(client, board, drawing, [region_id, region_id]).status_code == 422
    assert adopt(client, board, drawing, [region_id, "missing"]).status_code == 422
    assert adopt(client, board, drawing, expected_drawing_revision=1).status_code == 409
    other = client.post("/api/projects", json={"name": "Other"}).json()
    other_board = client.post("/api/workbenches", json={"project_id": other["id"]}).json()["board"]
    assert adopt(client, other_board, drawing).status_code == 422
    assert client.post(f"/api/workbenches/{board['id']}/regions?workspace=demo", json={"expected_revision": 1,
        "drawing_id": drawing["id"], "expected_drawing_revision": drawing["revision"], "region_ids": [region_id]}).status_code == 404


def test_hatch_style_persistence_lock_and_source_immutability(client, tmp_path):
    board, drawing, path = source_board(client, tmp_path)
    board = adopt(client, board, drawing).json()["board"]
    source_before = path.read_bytes()
    quantities = [zone["quantity"] for zone in board["zones"]]
    zones = deepcopy(board["zones"])
    zones[-1].update(hatch_color="#A0B1C2", hatch_pattern="cross", locked=True)
    saved = client.patch(f"/api/workbenches/{board['id']}", json={"expected_revision": board["revision"], "patch": {"zones": zones}})
    assert saved.status_code == 200, saved.text
    current = saved.json()["board"]
    assert current["zones"][-1]["hatch_pattern"] == "cross" and current["zones"][-1]["hatch_color"] == "#A0B1C2"
    assert [zone["quantity"] for zone in current["zones"]] == quantities
    zones = deepcopy(current["zones"])
    zones[-1].update(locked=False, hatch_color="#123456")
    assert client.patch(f"/api/workbenches/{board['id']}", json={"expected_revision": current["revision"], "patch": {"zones": zones}}).status_code == 422
    zones = deepcopy(current["zones"])
    zones[-1]["locked"] = False
    unlocked = client.patch(f"/api/workbenches/{board['id']}", json={"expected_revision": current["revision"], "patch": {"zones": zones}}).json()["board"]
    for color, pattern in [("red", "solid"), ("#123456", "stripes"), ("#1234567", "solid")]:
        zones = deepcopy(unlocked["zones"])
        zones[-1].update(hatch_color=color, hatch_pattern=pattern)
        assert client.patch(f"/api/workbenches/{board['id']}", json={"expected_revision": unlocked["revision"], "patch": {"zones": zones}}).status_code == 422
    zones = deepcopy(unlocked["zones"])
    zones[-1]["points"][0][0] = 999
    assert client.patch(f"/api/workbenches/{board['id']}", json={"expected_revision": unlocked["revision"], "patch": {"zones": zones}}).status_code == 422
    assert path.read_bytes() == source_before


def test_catalog_import_freezes_material_pending_quotes_and_suppliers_idempotently(client, tmp_path):
    board, _, _ = source_board(client, tmp_path)
    supplier = client.post("/api/suppliers", json={"name": "New supplier"}).json()
    material = client.post("/api/materials", json={"name": "New oak", "category": "wood", "tags": ["oak"]}).json()
    quote = client.post("/api/quotes", json={"material_id": material["id"], "supplier_id": supplier["id"],
        "unit_price": "50", "price_unit": "m2", "quoted_on": "2026-09-01", "valid_until": "2026-09-02"}).json()
    adopted = catalog(client, board, material)
    assert adopted.status_code == 200, adopted.text
    current = adopted.json()["board"]
    assert current["materials"] == [material] and current["quotes"] == [quote] and current["suppliers"] == [supplier]
    assert current["quotes"][0]["status"] == "pending" and current["quotes"][0]["valid_until"] == "2026-09-02"
    again = catalog(client, current, material)
    assert again.status_code == 200 and again.json()["board"]["revision"] == current["revision"]
    assert catalog(client, board, material).status_code == 409
    changed = client.patch(f"/api/materials/{material['id']}", json={"expected_revision": 1, "name": "Revised oak"}).json()
    assert catalog(client, current, material).status_code == 409
    assert catalog(client, current, changed).status_code == 409
    assert client.get(f"/api/workbenches/{board['id']}").json()["board"]["materials"][0] == material


@pytest.mark.parametrize("pattern", ["solid", "diagonal", "cross", "dots"])
def test_dxf_export_preserves_source_entities_and_adds_real_colored_hatches(client, tmp_path, pattern):
    board, drawing, source = source_board(client, tmp_path)
    board = adopt(client, board, drawing).json()["board"]
    zones = deepcopy(board["zones"])
    zones[-1].update(hatch_color="#FF8822", hatch_pattern=pattern)
    board = client.patch(f"/api/workbenches/{board['id']}", json={"expected_revision": board["revision"], "patch": {"zones": zones}}).json()["board"]
    before = source.read_bytes()
    params = export_params(board, drawing)
    metadata = client.get(f"/api/workbenches/{board['id']}/drawing-export/view", params=params)
    assert metadata.status_code == 200, metadata.text
    info = metadata.json()
    exported = client.get(f"/api/workbenches/{board['id']}/drawing-export", params=params)
    assert exported.status_code == 200, exported.text
    assert exported.headers["x-source-preserved"] == "true" and exported.headers["cache-control"] == "no-store"
    document = ezdxf.read(io.StringIO(exported.content.decode("utf-8")))
    model = document.modelspace()
    assert len(model.query("LINE")) == 1 and len(model.query("LWPOLYLINE")) == 2
    hatch = list(model.query("HATCH"))[0]
    assert hatch.dxf.true_color == 0xFF8822 and hatch.dxf.layer == info["layers"]["hatch"]
    assert bool(hatch.dxf.solid_fill) == (pattern == "solid")
    if pattern != "solid":
        assert hatch.dxf.pattern_name == "MATYAN_" + pattern.upper() and hatch.pattern.lines
    assert hatch.paths.paths[0].vertices == [(-20, -10, 0), (80, -10, 0), (80, 40, 0), (-20, 40, 0)]
    assert document.ezdxf_metadata()["MATYAN_DRAWING_REVISION"] == str(drawing["revision"])
    assert hatch.has_xdata("MATYAN_OVERLAY") and len(model.query("TEXT")) == 1
    assert source.read_bytes() == before
    assert client.get(f"/api/documents/{drawing['document_id']}/file").content == before


def test_pdf_independent_overlay_flips_y_and_does_not_claim_original_cad(client, tmp_path):
    board, drawing, source = source_board(client, tmp_path, format="pdf")
    board = adopt(client, board, drawing).json()["board"]
    endpoint = f"/api/workbenches/{board['id']}/drawing-export"
    assert client.get(endpoint, params=export_params(board, drawing)).status_code == 422
    params = export_params(board, drawing, mode="overlay")
    metadata = client.get(endpoint + "/view", params=params).json()
    result = client.get(endpoint, params=params)
    assert result.status_code == 200, result.text
    document = ezdxf.read(io.StringIO(result.content.decode("utf-8")))
    assert document.header["$INSUNITS"] == 0 and len(document.modelspace().query("LWPOLYLINE")) == 1
    vertices = list(document.modelspace().query("HATCH"))[0].paths.paths[0].vertices
    page = metadata["source_bounds"]
    points = drawing["regions"][0]["points"][:-1]
    assert vertices == [(x - page["x_min"], page["height"] - (y - page["y_min"]), 0) for x, y in points]
    assert metadata["coordinate_system"] == "pdf_page_local_xy_y_up" and metadata["mode"] == "overlay"
    assert source.read_bytes().startswith(b"%PDF")


def test_export_revision_workspace_and_source_expiry_boundaries(client, tmp_path):
    board, drawing, _ = source_board(client, tmp_path)
    board = adopt(client, board, drawing).json()["board"]
    endpoint = f"/api/workbenches/{board['id']}/drawing-export"
    params = export_params(board, drawing)
    assert client.get(endpoint, params={**params, "workspace": "demo"}).status_code == 404
    assert client.get(endpoint, params={**params, "expected_revision": 1}).status_code == 409
    assert client.get(endpoint, params={**params, "expected_drawing_revision": 1}).status_code == 409
    assert client.get(endpoint, params={**params, "page": 2}).status_code == 422
    assert client.get(endpoint, params={"drawing_id": drawing["id"]}).status_code == 422
    updated = client.patch(f"/api/drawings/{drawing['id']}", json={"expected_revision": drawing["revision"], "scale_factor": "0.2"}).json()
    assert client.get(endpoint, params={**params, "expected_drawing_revision": updated["revision"]}).status_code == 422


def test_dwg_status_never_treats_tool_presence_as_license_or_configured_support(client, monkeypatch):
    monkeypatch.setattr("shutil.which", lambda name: "/usr/local/bin/dwg2dxf" if name == "dwg2dxf" else None)
    result = client.get("/api/drawings/capabilities").json()["dwg"]
    assert not result["supported"] and not result["license_verified"] and not result["converter_configured"]
    assert result["status"] == "converter_present_unconfigured" and result["detected"]
