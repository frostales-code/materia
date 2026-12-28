"""Floorplan assets and exact canvas quantities survive a reopened study."""
import io
from copy import deepcopy
from decimal import Decimal

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from reportlab.pdfgen.canvas import Canvas

from server.app import create_app
from test_poc import open_study, seed
from test_poc_studies import create_payload, seed_case


def image_bytes(format_name):
    buffer = io.BytesIO()
    Image.new("RGB", (600, 400), "white").save(buffer, format_name)
    return buffer.getvalue()


def upload(client, path, study, filename, raw):
    return client.post(path + "/drawing", files={"file": (filename, raw)},
                       data={"expected_revision": study["revision"]})


def patch(client, path, payload):
    response = client.patch(path, json=payload)
    assert response.status_code == 200, response.text
    return response.json()


def edit(data):
    return {"expected_revision": data["study"]["revision"], "changes": deepcopy(data["study"]["changes"])}


@pytest.mark.parametrize(("extension", "format_name", "media_type"), [
    ("png", "PNG", "image/png"), ("jpg", "JPEG", "image/jpeg"), ("jpeg", "JPEG", "image/jpeg"),
])
def test_raster_preview_and_default_restore(tmp_path, extension, format_name, media_type):
    directory = tmp_path / "study"
    app = create_app(directory)
    seed(app.state.store)
    with TestClient(app) as client:
        demo = open_study(client)["study"]
        raw = image_bytes(format_name)
        response = upload(client, "/api/poc", demo, "floor." + extension, raw)
        assert response.status_code == 200, response.text
        plan = response.json()["study"]["floorplan"]
        assert (plan["bounds"]["width"], plan["bounds"]["height"]) == (600, 400)
        assert response.json()["study"]["source"] == demo["source"]
        assert response.json()["replacement"]["board"]["zones"] == []
        assert upload(client, "/api/poc", demo, "stale." + extension, raw).status_code == 409
        assert upload(client, "/api/poc", response.json()["study"], "bad." + extension, b"<html>").status_code == 422
        assert upload(client, "/api/poc", response.json()["study"], "bad." + extension, raw[:20]).status_code == 422

    with TestClient(create_app(directory)) as client:
        current = client.get("/api/poc?canvas=true").json()
        assert current["study"]["floorplan"] == plan
        original = client.get("/api/poc").json()
        assert len(original["replacement"]["board"]["zones"]) == 4
        url = f"/api/poc/drawing/{plan['id']}/preview"
        preview = client.get(url)
        assert preview.content == raw
        assert preview.headers["content-type"] == media_type
        assert preview.headers["x-content-type-options"] == "nosniff"
        restored = client.delete("/api/poc/drawing", params={"expected_revision": current["study"]["revision"]})
        assert restored.status_code == 200, restored.text
        assert restored.json()["study"]["floorplan"] is None
        assert restored.json()["study"]["changes"] == demo["changes"]
        assert client.get(url).status_code == 404


@pytest.mark.parametrize("kind", ["pdf", "dxf"])
def test_vector_plan_safe_preview(tmp_path, kind):
    app = create_app(tmp_path)
    seed(app.state.store)
    if kind == "pdf":
        raw = io.BytesIO()
        pdf = Canvas(raw, pagesize=(600, 400))
        pdf.rect(50, 50, 500, 300)
        pdf.save()
        content = raw.getvalue()
    else:
        import ezdxf
        doc = ezdxf.new()
        doc.modelspace().add_lwpolyline([(0, 0), (600, 0), (600, 400), (0, 400)], close=True)
        stream = io.StringIO()
        doc.write(stream)
        content = stream.getvalue().encode(doc.output_encoding)
    with TestClient(app) as client:
        response = upload(client, "/api/poc", open_study(client)["study"], "floor." + kind, content)
        assert response.status_code == 200, response.text
        plan = response.json()["study"]["floorplan"]
        assert plan["bounds"]["width"] > plan["bounds"]["height"] > 0
        preview = client.get(f"/api/poc/drawing/{plan['id']}/preview")
        assert preview.headers["content-type"] == ("image/png" if kind == "pdf" else "image/svg+xml")
        assert preview.headers["x-content-type-options"] == "nosniff"


@pytest.mark.parametrize("confirmed", [False, True])
def test_calibration_zones_and_material_persist(tmp_path, confirmed):
    app = create_app(tmp_path)
    with TestClient(app) as client:
        if confirmed:
            board, _ = seed_case(app.state.store)
            response = client.post("/api/poc/studies", json=create_payload(board))
            assert response.status_code == 200, response.text
            original = response.json()["study"]
            path = f"/api/poc/studies/{original['id']}"
            material = next(k for k in original["selections"] if k not in original["baseline_assignments"].values())
        else:
            seed(app.state.store)
            original = open_study(client)["study"]
            path = "/api/poc"
            material = "poc-tile-02"
        response = upload(client, path, original, "floor.png", image_bytes("PNG"))
        assert response.status_code == 200, response.text
        data = response.json()
        plan = data["study"]["floorplan"]
        if confirmed:
            assert client.get(f"{path}/drawing/{plan['id']}/preview?workspace=demo").status_code == 404
        payload = edit(data)
        changes = payload["changes"]
        room = {"id": "entry", "name": "New room", "drawing_id": plan["id"], "drawing_revision": 1, "page": 1,
                "points": [[10, 10], [370, 10], [370, 210], [10, 210], [10, 10]]}
        changes["canvas"]["zones"] = [room]
        changes["assignments"]["entry"] = material
        changes["selected_zone"] = "entry"
        uncalibrated = patch(client, path, payload)
        assert uncalibrated["replacement"]["computed"]["area"] is None
        assert uncalibrated["replacement"]["computed"]["estimate"]["total"] is None

        payload = edit(uncalibrated)
        changes = payload["changes"]
        changes["canvas"]["calibration"] = {"drawing_id": plan["id"], "page": 1,
                                            "points": [[10, 10], [370, 10]], "length_m": "3.6"}
        changes["measurements"]["entry"]["quantity"] = "999"  # Never trust the provisional client area.
        preview = client.post(path + "/preview", json=payload)
        assert preview.status_code == 200, preview.text
        assert Decimal(preview.json()["replacement"]["computed"]["area"]) == Decimal("7.2")
        assert client.get(path + "?canvas=true").json()["study"]["revision"] == uncalibrated["study"]["revision"]
        current = patch(client, path, payload)
        assert Decimal(current["study"]["scale_factor"]) == Decimal("0.01")
        assert Decimal(current["replacement"]["computed"]["area"]) == Decimal("7.2")
        assert current["replacement"]["computed"]["estimate"]["total"] == (None if confirmed else "180.00")

        payload = edit(current)
        room = payload["changes"]["canvas"]["zones"][0]
        room.update(name="玄关", points=[[10, 10], [370, 10], [370, 250], [10, 250], [10, 10]])
        renamed = patch(client, path, payload)
        invalid = edit(renamed)
        invalid["changes"]["canvas"]["zones"][0]["points"] = [[10, 10], [370, 250], [370, 10], [10, 250], [10, 10]]
        assert client.patch(path, json=invalid).status_code == 422
        assert client.get(path + "?canvas=true").json()["study"]["revision"] == renamed["study"]["revision"]

    with TestClient(create_app(tmp_path)) as client:
        data = client.get(path + "?canvas=true").json()
        assert data["study"]["source"] == original["source"]
        assert data["study"]["changes"]["canvas"]["zones"][0]["name"] == "玄关"
        assert data["study"]["changes"]["assignments"]["entry"] == material
        assert Decimal(data["study"]["scale_factor"]) == Decimal("0.01")
        assert Decimal(data["replacement"]["computed"]["area"]) == Decimal("8.64")
        assert data["replacement"]["computed"]["schedule"][0]["name"] == "玄关"
        export = client.get(path + "/export", params={"canvas": True, "expected_revision": data["study"]["revision"]})
        assert export.status_code == 200, export.text
        payload = edit(data)
        payload["changes"].update(assignments={}, selected_zone="")
        payload["changes"]["canvas"]["zones"] = []
        patch(client, path, payload)
        assert client.get(path + "?canvas=true").json()["replacement"]["board"]["zones"] == []
        assert len(client.get(path).json()["replacement"]["board"]["zones"]) == len(original["source"]["zones"])


def test_rename_default_room_preserves_confirmed_manual_measurement(tmp_path):
    app = create_app(tmp_path)
    seed(app.state.store)
    with TestClient(app) as client:
        original = open_study(client)
        change = edit(original)
        zid = original["study"]["changes"]["selected_zone"]
        change["changes"]["measurements"][zid].update(quantity="10", note="Independently measured")
        measured = patch(client, "/api/poc", change)
        change = edit(measured)
        fields = ("id", "name", "points", "drawing_id", "drawing_revision", "page")
        zones = [{field: z[field] for field in fields} for z in measured["replacement"]["board"]["zones"]]
        next(z for z in zones if z["id"] == zid)["name"] = "玄关"
        change["changes"]["canvas"] = {"zones": zones, "calibration": None}
        renamed = patch(client, "/api/poc", change)
        assert renamed["study"]["changes"]["measurements"][zid]["quantity"] == "10"
        assert renamed["replacement"]["computed"]["estimate"]["total"] == measured["replacement"]["computed"]["estimate"]["total"]


def test_cad_dxf_contour_extraction_cleanup_adopt_and_layered_export(tmp_path):
    """End-to-end CAD pipeline: noisy DXF -> cleanup -> adopt + $INSUNITS scale -> layered AutoCAD DXF export."""
    import io
    import ezdxf

    doc = ezdxf.new("R2010")
    doc.header["$INSUNITS"] = 4  # Millimeters
    msp = doc.modelspace()

    # 1. Outer drawing border/titleblock frame (should be filtered as frame!)
    msp.add_lwpolyline([(0, 0), (20000, 0), (20000, 14000), (0, 14000)], close=True)

    # 2. Living room polyline: 5000mm x 4000mm (20 m²) with duplicate & collinear noise vertices
    msp.add_lwpolyline(
        [(1000, 1000), (1000, 1000), (3500, 1000), (6000, 1000), (6000, 5000), (1000, 5000), (1000, 1000)],
        close=True,
    )
    msp.add_text("客厅", dxfattribs={"height": 250}).set_placement((3000, 3000))

    # 3. Bedroom built from 4 disconnected LINE segments: 4000mm x 3000mm (12 m²)
    msp.add_line((6500, 1000), (10500, 1000))
    msp.add_line((10500, 1000), (10500, 4000))
    msp.add_line((10500, 4000), (6500, 4000))
    msp.add_line((6500, 4000), (6500, 1000))
    msp.add_mtext("主卧", dxfattribs={"char_height": 250}).set_location((8500, 2500))

    # 4. Tiny column/noise loop: 100mm x 100mm (0.01 m² -> should be dropped as tiny noise)
    msp.add_lwpolyline([(12000, 1000), (12100, 1000), (12100, 1100), (12000, 1100)], close=True)

    buf = io.StringIO()
    doc.write(buf)
    dxf_bytes = buf.getvalue().encode("utf-8")

    app = create_app(tmp_path)
    seed(app.state.store)
    with TestClient(app) as client:
        original = open_study(client)
        upload = client.post(
            "/api/poc/drawing",
            data={"expected_revision": str(original["study"]["revision"])},
            files={"file": ("apartment-mm.dxf", dxf_bytes, "application/dxf")},
        )
        assert upload.status_code == 200, upload.text
        up = upload.json()
        plan = up["study"]["floorplan"]
        assert plan["cleanup_report"]["cleanedCount"] == 2
        assert plan["cleanup_report"]["removedFrames"] >= 1
        assert plan["cleanup_report"]["removedNoise"] >= 1
        assert plan["cleanup_report"]["namedFromText"] == 2
        assert plan["extracted_contour_count"] == 2

        # One-click adopt extracted contours + auto $INSUNITS=mm calibration
        extracted = client.post(
            "/api/poc/drawing/extract-contours",
            json={
                "expected_revision": up["study"]["revision"],
                "adopt": True,
                "apply_unit_scale": True,
                "include_lines": True,
            },
        )
        assert extracted.status_code == 200, extracted.text
        ex = extracted.json()
        assert ex["cleanup_report"]["cleanedCount"] == 2
        zones = ex["study"]["changes"]["canvas"]["zones"]
        names = {z["name"] for z in zones}
        assert names == {"客厅", "主卧"}
        # Verify collinear + duplicate vertices were simplified on living room (4 unique corners + closing vertex = 5)
        living = next(z for z in zones if z["name"] == "客厅")
        assert len(living["points"]) == 5
        # Scale auto-calibrated to mm (0.001 m/unit) -> 20.00 + 12.00 = 32.00 m²!
        assert Decimal(ex["replacement"]["computed"]["area"]) == Decimal("32.00")

        # Export both overlay and source_copy AutoCAD DXF and verify valid layers & entities with ezdxf
        for mode in ("overlay", "source_copy"):
            dxf_res = client.get(
                "/api/poc/export-dxf",
                params={
                    "expected_revision": ex["study"]["revision"],
                    "mode": mode,
                    "canvas": True,
                },
            )
            assert dxf_res.status_code == 200, dxf_res.text
            assert dxf_res.headers["content-type"].startswith("application/dxf")
            out_doc = ezdxf.read(io.StringIO(dxf_res.text))
            layer_names = {layer.dxf.name for layer in out_doc.layers}
            for req_layer in ("AURORA_BOUNDARY", "AURORA_MATERIAL_HATCH", "AURORA_ROOM_TAG", "AURORA_SCHEDULE_LEGEND"):
                assert req_layer in layer_names, f"Missing layer {req_layer} in {mode} DXF"
            boundary_polys = [e for e in out_doc.modelspace() if e.dxf.layer == "AURORA_BOUNDARY" and e.dxftype() == "LWPOLYLINE"]
            hatches = [e for e in out_doc.modelspace() if e.dxf.layer == "AURORA_MATERIAL_HATCH" and e.dxftype() == "HATCH"]
            tags = [e for e in out_doc.modelspace() if e.dxf.layer == "AURORA_ROOM_TAG" and e.dxftype() == "MTEXT"]
            assert len(boundary_polys) == 2
            assert len(hatches) == 2
            assert len(tags) == 2
            assert any("客厅" in t.text for t in tags) and any("主卧" in t.text for t in tags)
            assert "AURORA_CJK" in out_doc.styles
            assert all(t.dxf.style == "AURORA_CJK" for t in tags)


def test_complex_studio_cad_doorway_bridging_insert_blocks_layer_filter_and_selective_adopt(tmp_path):
    """Stress-test real-world CAD pitfalls: 900mm doorway openings, INSERT noise blocks, multi-layer filter & selective adopt."""
    import io
    import ezdxf

    doc = ezdxf.new("R2010")
    doc.header["$INSUNITS"] = 4  # Millimeters
    for lname in ("A-WALL", "A-FURN", "A-TEXT", "A-FRAME"):
        doc.layers.new(lname)

    # Noise INSERT blocks (door swing & sofa furniture) that must NOT pollute room cycles
    door_blk = doc.blocks.new(name="DOOR_900")
    door_blk.add_lwpolyline([(0, 0), (900, 0), (900, 900), (0, 900)], close=True)
    sofa_blk = doc.blocks.new(name="FURN_SOFA")
    sofa_blk.add_lwpolyline([(0, 0), (2200, 0), (2200, 950), (0, 950)], close=True)

    msp = doc.modelspace()
    # Outer titleblock frame on A-FRAME
    msp.add_lwpolyline([(0, 0), (22000, 0), (22000, 14000), (0, 14000)], close=True, dxfattribs={"layer": "A-FRAME"})

    # Room 1 (客厅): 5000 x 4000 mm (20 m²) built from LINEs with a 900mm doorway gap on the bottom wall!
    msp.add_line((1000, 1000), (2500, 1000), dxfattribs={"layer": "A-WALL"})
    msp.add_line((3400, 1000), (6000, 1000), dxfattribs={"layer": "A-WALL"})  # 900mm gap [2500..3400]
    msp.add_line((6000, 1000), (6000, 5000), dxfattribs={"layer": "A-WALL"})
    msp.add_line((6000, 5000), (1000, 5000), dxfattribs={"layer": "A-WALL"})
    msp.add_line((1000, 5000), (1000, 1000), dxfattribs={"layer": "A-WALL"})
    msp.add_text("客厅", dxfattribs={"layer": "A-TEXT", "height": 240}).set_placement((3200, 3000))

    # Room 2 (书房): 4000 x 3000 mm (12 m²) built from LINEs with a 900mm corner doorway gap!
    msp.add_line((8000, 1000), (12000, 1000), dxfattribs={"layer": "A-WALL"})
    msp.add_line((12000, 1000), (12000, 4000), dxfattribs={"layer": "A-WALL"})
    msp.add_line((12000, 4000), (8000, 4000), dxfattribs={"layer": "A-WALL"})
    msp.add_line((8000, 4000), (8000, 1900), dxfattribs={"layer": "A-WALL"})  # 900mm corner gap [1900..1000]
    msp.add_mtext("书房", dxfattribs={"layer": "A-TEXT", "char_height": 240}).set_location((10000, 2500))

    # Insert noise blocks inside rooms
    msp.add_blockref("DOOR_900", (2500, 1000), dxfattribs={"layer": "A-FURN"})
    msp.add_blockref("FURN_SOFA", (1800, 2600), dxfattribs={"layer": "A-FURN"})

    buf = io.StringIO()
    doc.write(buf)
    dxf_bytes = buf.getvalue().encode("utf-8")

    app = create_app(tmp_path)
    seed(app.state.store)
    with TestClient(app) as client:
        original = open_study(client)
        up = client.post(
            "/api/poc/drawing",
            data={"expected_revision": str(original["study"]["revision"])},
            files={"file": ("studio-complex.dxf", dxf_bytes, "application/dxf")},
        )
        assert up.status_code == 200, up.text
        rev = up.json()["study"]["revision"]

        # 1. Preview with bridge_openings=False -> neither open-door room closes
        no_bridge = client.post(
            "/api/poc/drawing/extract-contours",
            json={"expected_revision": rev, "adopt": False, "bridge_openings": False},
        )
        assert no_bridge.status_code == 200, no_bridge.text
        assert len(no_bridge.json()["contours"]) == 0

        # 2. Preview with bridge_openings=True & layer filter A-WALL -> recovers BOTH open-door rooms, skips noise blocks, keeps A-TEXT labels!
        preview = client.post(
            "/api/poc/drawing/extract-contours",
            json={
                "expected_revision": rev,
                "adopt": False,
                "bridge_openings": True,
                "include_blocks": True,
                "include_layers": ["A-WALL"],
            },
        )
        assert preview.status_code == 200, preview.text
        pdata = preview.json()
        assert pdata["report"]["bridgedOpenings"] >= 2
        assert pdata["report"]["skippedNoiseBlocks"] >= 2
        assert any(l["name"] == "A-WALL" for l in pdata["layers"])
        contours_by_name = {c["name"]: c for c in pdata["contours"]}
        assert set(contours_by_name) == {"客厅", "书房"}
        assert contours_by_name["客厅"]["areaM2"] == 20.0
        assert contours_by_name["书房"]["areaM2"] == 12.0

        # 3. Selective adoption: adopt ONLY 客厅 and rename it to 公共客厅
        living_id = contours_by_name["客厅"]["id"]
        adopted = client.post(
            "/api/poc/drawing/extract-contours",
            json={
                "expected_revision": rev,
                "adopt": True,
                "bridge_openings": True,
                "include_layers": ["A-WALL"],
                "selected_ids": [living_id],
                "name_overrides": {living_id: "公共客厅"},
            },
        )
        assert adopted.status_code == 200, adopted.text
        adata = adopted.json()
        zones = adata["study"]["changes"]["canvas"]["zones"]
        assert len(zones) == 1
        assert zones[0]["name"] == "公共客厅"
        assert Decimal(adata["replacement"]["computed"]["area"]) == Decimal("20.00")

        # P2-2: Explicit empty include_layers=[] returns 0 contours instead of falling back to all layers
        empty_layers = client.post(
            "/api/poc/drawing/extract-contours",
            json={"expected_revision": adata["study"]["revision"], "adopt": False, "include_layers": []},
        )
        assert empty_layers.status_code == 200
        assert empty_layers.json()["contours"] == []


def studio_partition_dxf():
    import ezdxf

    doc = ezdxf.new("R2010")
    doc.header["$INSUNITS"] = 4
    msp = doc.modelspace()
    for layer in ("A-WALL", "A-CORE", "A-FINISH", "A-TEXT", "A-FRAME"):
        doc.layers.new(layer)
    msp.add_lwpolyline([(-1000, -1000), (16000, -1000), (16000, 9000), (-1000, 9000)],
                       close=True, dxfattribs={"layer": "A-FRAME"})
    # Both ends of the partition meet uninterrupted walls. The left wall has a 900 mm opening.
    walls = [((0, 0), (10000, 0)), ((10000, 0), (10000, 4200)), ((10000, 4200), (0, 4200)),
             ((0, 4200), (0, 2200)), ((0, 1300), (0, 0)), ((4750, 0), (4750, 4200))]
    for start, end in walls:
        msp.add_line(start, end, dxfattribs={"layer": "A-WALL"})

    core = doc.blocks.new("UNIT_CORE")
    core.add_lwpolyline([(0, 0), (2500, 0), (2500, 3000), (0, 3000)], close=True)
    for block_name in ("DOOR_900", "FURN_SOFA"):
        symbol = doc.blocks.new(block_name)
        symbol.add_lwpolyline([(0, 0), (1500, 0), (1500, 900), (0, 900)], close=True)
        core.add_blockref(block_name, (500, 500))
    msp.add_blockref("UNIT_CORE", (11500, 0), dxfattribs={"layer": "A-CORE"})

    hatch = msp.add_hatch(dxfattribs={"layer": "A-FINISH"}).paths.add_edge_path()
    corners = [(0, 5200), (3200, 5200), (3200, 7600), (0, 7600)]
    for start, end in zip(corners, corners[1:] + corners[:1]):
        hatch.add_line(start, end)
    for name, pos in [("门厅", (2300, 2100)), ("会议室", (7300, 2100)),
                      ("设备间", (12750, 1500)), ("茶水间", (1600, 6400))]:
        msp.add_mtext(name, dxfattribs={"layer": "A-TEXT", "insert": pos, "char_height": 200})

    output = io.StringIO()
    doc.write(output)
    return output.getvalue().encode(doc.output_encoding)


def test_partitioned_studio_adoption_and_chinese_dxf_roundtrip(tmp_path):
    import ezdxf

    app = create_app(tmp_path)
    seed(app.state.store)
    with TestClient(app) as client:
        study = open_study(client)["study"]
        uploaded = upload(client, "/api/poc", study, "studio-partition.dxf", studio_partition_dxf())
        assert uploaded.status_code == 200, uploaded.text
        args = {"adopt": False, "expected_revision": uploaded.json()["study"]["revision"]}
        endpoint = "/api/poc/drawing/extract-contours"
        empty = client.post(endpoint, json={**args, "include_layers": []})
        assert empty.status_code == 200 and empty.json()["contours"] == []
        preview = client.post(endpoint, json=args)
        assert preview.status_code == 200, preview.text
        data = preview.json()
        assert data["report"]["skippedNoiseBlocks"] == 2
        assert data["report"]["bridgedOpenings"] == 1
        assert data["report"]["removedFrames"] == 1
        rooms = {c["name"]: c for c in data["contours"]}
        assert {k: v["sourceKind"] for k, v in rooms.items()} == {
            "门厅": "line_cycle", "会议室": "line_cycle", "设备间": "polyline", "茶水间": "hatch",
        }
        areas = {"门厅": Decimal("19.95"), "会议室": Decimal("22.05"), "茶水间": Decimal("7.68")}
        adopted = client.post(endpoint, json={**args, "adopt": True, "selected_ids": [rooms[n]["id"] for n in areas]})
        assert adopted.status_code == 200, adopted.text
        result = adopted.json()["replacement"]
        assert {z["name"]: Decimal(z["quantity"]) for z in result["board"]["zones"]} == areas
        assert Decimal(result["computed"]["area"]) == sum(areas.values())
        exported = client.get("/api/poc/export-dxf", params={
            "canvas": True, "expected_revision": adopted.json()["study"]["revision"],
        })
        assert exported.status_code == 200
        doc = ezdxf.read(io.StringIO(exported.content.decode("utf-8")))
        tags = doc.modelspace().query('MTEXT[layer=="AURORA_ROOM_TAG"]')
        assert {t.plain_text().splitlines()[0].split(" | ")[1] for t in tags} == set(areas)


def test_planar_splits_crossings_near_t_junctions_and_collinear_overlaps():
    from server.cad_pipeline import _split_planar_segments

    segments = [((0, 0), (12, 0)), ((9, 0), (2, 0)), ((2, 0), (9, 0)),
                ((5, -3), (5, 3)), ((7, 0.08), (7, 3)), ((1, 1), (1, 1))]
    fragments = _split_planar_segments(segments, 0.1)
    assert len(fragments) == len(set(fragments)) == 8
    assert set(fragments) == {
        ((0, 0), (2, 0)), ((2, 0), (5, 0)), ((5, 0), (7, 0)), ((7, 0), (9, 0)), ((9, 0), (12, 0)),
        ((5, -3), (5, 0)), ((5, 0), (5, 3)), ((7, 0), (7, 3)),
    }


def test_crossing_partitions_form_four_faces_even_with_a_heavily_fragmented_wall():
    from server.cad_pipeline import _signed_area, extract_line_cycles

    walls = [((0, 0), (400, 0)), ((400, 0), (400, 400)), ((400, 400), (0, 400)), ((0, 400), (0, 0)),
             ((0, 0), (400, 400)), ((0, 400), (400, 0))]
    walls.extend(((i, 0), (i + 1, 0)) for i in range(120))
    faces = extract_line_cycles(walls, snap_tol=0.1)
    assert [_signed_area(face) for face in faces] == [40000.0] * 4


def test_cad_codex_geometry_and_confirmed_export_regressions(tmp_path):
    """Verify 2-vertex wall LWPOLYLINEs, BEDROOM_PLAN block, survey-coordinate area, open PDF curve rejection & confirmed DXF tags."""
    import io
    import ezdxf
    from server import cad_pipeline

    # P2-7: Survey-coordinate (1e9, 1e9) 4m x 3m room keeps exact area
    ox, oy = 1e9, 1e9
    big_pts = [(ox, oy), (ox + 4.0, oy), (ox + 4.0, oy + 3.0), (ox, oy + 3.0)]
    assert abs(cad_pipeline._signed_area(big_pts) - 12.0) < 1e-6

    # P2-4 + P2-5: 2-vertex LWPOLYLINE walls inside a BEDROOM_PLAN architectural block are NOT skipped
    doc = ezdxf.new("R2010")
    doc.header["$INSUNITS"] = 4
    blk = doc.blocks.new(name="BEDROOM_PLAN")
    for a, b in [((0, 0), (4000, 0)), ((4000, 0), (4000, 3000)), ((4000, 3000), (0, 3000)), ((0, 3000), (0, 0))]:
        blk.add_lwpolyline([a, b], close=False)
    msp = doc.modelspace()
    msp.add_blockref("BEDROOM_PLAN", (1000, 1000))
    dxf_path = tmp_path / "bedroom-plan.dxf"
    doc.saveas(dxf_path)
    extracted = cad_pipeline.extract_and_clean_contours(
        dxf_path, "dxf", {"width": 6000, "height": 5000}, include_lines=True, include_blocks=True,
    )
    assert len(extracted["contours"]) == 1
    assert extracted["contours"][0]["areaM2"] == 12.0

    # P1-11: Open 5-point PDF curve with 5.83 pt endpoint gap must NOT be fabricated into a closed room
    pdf_path = tmp_path / "open-stroke.pdf"
    c = Canvas(str(pdf_path), pagesize=(600, 400))
    p = c.beginPath()
    p.moveTo(50, 50)
    p.lineTo(300, 50)
    p.lineTo(300, 250)
    p.lineTo(50, 250)
    p.lineTo(55, 53)  # ~5.83 pt gap from (50, 50)
    c.drawPath(p, stroke=1, fill=0)
    c.save()
    pdf_ex = cad_pipeline.extract_and_clean_contours(pdf_path, "pdf", {"width": 600, "height": 400})
    assert pdf_ex["contours"] == []

    # Round-2 P1-8: Centered 4x3 and 6x2 equal-area rectangles get distinct IDs & are NOT deduplicated
    doc_rect = ezdxf.new("R2010")
    doc_rect.header["$INSUNITS"] = 4
    rmsp = doc_rect.modelspace()
    rmsp.add_lwpolyline([(0, 0), (12000, 0), (12000, 12000), (0, 12000)], close=True, dxfattribs={"layer": "A-FRAME"})
    rmsp.add_lwpolyline([(4000, 4500), (8000, 4500), (8000, 7500), (4000, 7500)], close=True, dxfattribs={"layer": "A-ROOM"})
    rmsp.add_lwpolyline([(3000, 5000), (9000, 5000), (9000, 7000), (3000, 7000)], close=True, dxfattribs={"layer": "A-ROOM"})
    rect_path = tmp_path / "centered-rects.dxf"
    doc_rect.saveas(rect_path)
    rect_ex = cad_pipeline.extract_and_clean_contours(rect_path, "dxf", {"width": 12000, "height": 12000})
    assert len(rect_ex["contours"]) == 2
    assert len({item["id"] for item in rect_ex["contours"]}) == 2

    # P1-17 + Round-2 P1-3: Confirmed study DXF export resolves real material name AND exact physical scale (3000x2000 mm = 6 m²)
    app = create_app(tmp_path / "confirmed")
    with TestClient(app) as client:
        board, _ = seed_case(app.state.store)
        created = client.post("/api/poc/studies", json=create_payload(board)).json()
        sid = created["study"]["id"]
        dxf_res = client.get(
            f"/api/poc/studies/{sid}/export-dxf",
            params={"workspace": "local", "expected_revision": created["study"]["revision"], "mode": "overlay", "canvas": False},
        )
        assert dxf_res.status_code == 200, dxf_res.text
        out_doc = ezdxf.read(io.StringIO(dxf_res.text))
        assert int(out_doc.header.get("$INSUNITS", 0)) == 4
        tags = [e.text for e in out_doc.modelspace() if e.dxf.layer == "AURORA_ROOM_TAG" and e.dxftype() == "MTEXT"]
        assert tags and not any("待选材料" in t for t in tags)
        polys = [e for e in out_doc.modelspace() if e.dxf.layer == "AURORA_BOUNDARY" and e.dxftype() == "LWPOLYLINE"]
        assert len(polys) >= 1
        dims = []
        for poly in polys:
            pts = list(poly.get_points("xy"))
            xs = [pt[0] for pt in pts]
            ys = [pt[1] for pt in pts]
            dims.append((round(max(xs) - min(xs), 1), round(max(ys) - min(ys), 1)))
        assert (3000.0, 2000.0) in dims, dims

    # Round-2 P1-8: Re-adopting CAD contours preserves existing room assignment & rejects stale selected_ids
    app2 = create_app(tmp_path / "readopt")
    seed(app2.state.store)
    with TestClient(app2) as client:
        orig = open_study(client)
        up = client.post(
            "/api/poc/drawing",
            data={"expected_revision": str(orig["study"]["revision"])},
            files={"file": ("centered.dxf", rect_path.read_bytes(), "application/dxf")},
        ).json()
        rev = up["study"]["revision"]
        prev = client.post("/api/poc/drawing/extract-contours", json={"expected_revision": rev, "adopt": False}).json()
        ids = [c["id"] for c in prev["contours"]]
        first_adopt = client.post("/api/poc/drawing/extract-contours", json={"expected_revision": rev, "adopt": True, "selected_ids": ids}).json()
        # Change room 0 material to poc-tile-03
        ch = deepcopy(first_adopt["study"]["changes"])
        ch["assignments"][ids[0]] = "poc-tile-03"
        edited = patch(client, "/api/poc", {"expected_revision": first_adopt["study"]["revision"], "changes": ch})
        # Stale ID rejected with 422 and revision unchanged
        stale = client.post(
            "/api/poc/drawing/extract-contours",
            json={"expected_revision": edited["study"]["revision"], "adopt": True, "selected_ids": [ids[0], "cad-stale999"]},
        )
        assert stale.status_code == 422
        assert client.get("/api/poc?canvas=true").json()["study"]["revision"] == edited["study"]["revision"]
        # Re-adopt retains poc-tile-03 on ids[0]
        readopted = client.post(
            "/api/poc/drawing/extract-contours",
            json={"expected_revision": edited["study"]["revision"], "adopt": True, "selected_ids": ids},
        ).json()
        assert readopted["study"]["changes"]["assignments"][ids[0]] == "poc-tile-03"






def test_room_growth_survives_preview_patch_and_reload(tmp_path):
    app = create_app(tmp_path)
    seed(app.state.store)
    with TestClient(app) as client:
        opened = open_study(client)
        payload = edit(opened)
        changes = payload["changes"]
        fields = ("id", "name", "points", "drawing_id", "drawing_revision", "page")
        zones = [{k: z[k] for k in fields} for z in opened["replacement"]["board"]["zones"]]
        assert len(zones) == 4
        room = {**zones[0], "id": "extra", "name": "Fifth room"}
        zones.append(room)
        zid = room["id"]
        changes["assignments"][zid] = changes["assignments"][zones[0]["id"]]
        changes["selected_zone"] = zid
        changes["canvas"] = {
            "zones": zones,
            "calibration": {"drawing_id": room["drawing_id"], "page": room["page"],
                            "points": [[0, 0], [4, 0]], "length_m": "4"},
        }
        room["points"] = [[0, 0], [4, 0], [4, 3], [0, 3], [0, 0]]
        first = patch(client, "/api/poc", payload)
        assert first["spatial"]["rooms"][zid]["floor"] == "12"
        payload = edit(first)
        expanded = [[0, 0], [5, 0], [5, 3], [0, 3], [0, 0]]
        payload["changes"]["canvas"]["zones"][-1]["points"] = expanded
        preview = client.post("/api/poc/preview", json=payload)
        assert preview.status_code == 200, preview.text
        assert client.get("/api/poc?canvas=true").json()["spatial"]["rooms"][zid]["floor"] == "12"
        saved = patch(client, "/api/poc", payload)
        assert client.patch("/api/poc", json=payload).status_code == 409
        reloaded = client.get("/api/poc?canvas=true").json()
        for result in (preview.json(), saved, reloaded):
            assert result["study"]["source"]["zones"] == opened["study"]["source"]["zones"]
            assert result["study"]["changes"]["assignments"] == changes["assignments"]
            assert result["study"]["changes"]["measurements"][zid]["quantity"] == "15"
            assert result["spatial"]["rooms"][zid]["perimeter"] == "16"
            assert result["spatial"]["rooms"][zid]["floor"] == "15"
            for scenario in ("baseline", "replacement"):
                assert len(result[scenario]["board"]["zones"]) == len(result["spatial"]["rooms"]) == 5
                zone = result[scenario]["board"]["zones"][-1]
                assert zone["points"] == expanded and zone["id"] == zid
                assert zone["drawing_revision"] == room["drawing_revision"]
        invalid = edit(reloaded)
        invalid["changes"]["canvas"]["zones"][-1]["points"] = [[0, 0], [2, 3], [0, 3], [4, 0], [0, 0]]
        assert client.patch("/api/poc", json=invalid).status_code == 422
        assert client.get("/api/poc?canvas=true").json()["study"]["revision"] == saved["study"]["revision"]


def test_promotion_uses_confirmed_drawing_scale_and_preserves_other_manual_room(tmp_path):
    app = create_app(tmp_path)
    board, drawing = seed_case(app.state.store)
    with TestClient(app) as client:
        opened = client.post("/api/poc/studies", json=create_payload(board)).json()
        path = "/api/poc/studies/" + opened["study"]["id"]
        first, other = board["zones"]
        original = edit(opened)
        manual = {"quantity": "10", "confirmed": True, "note": "Field check"}
        original["changes"]["measurements"][other["id"]] = manual
        measured = patch(client, path, original)
        payload = edit(measured)
        keys = ("id", "name", "points", "drawing_id", "drawing_revision", "page")
        zones = [{k: z[k] for k in keys} for z in measured["replacement"]["board"]["zones"]]
        zones[0]["points"] = [[0, 0], [500, 0], [500, 300], [0, 300], [0, 0]]
        payload["changes"]["canvas"] = {"zones": zones, "calibration": None}
        patch(client, path, payload)
    with TestClient(create_app(tmp_path)) as client:
        result = client.get(path + "?canvas=true").json()
        assert result["study"]["changes"]["measurements"][other["id"]] == manual
        assert result["study"]["changes"]["assignments"] == measured["study"]["changes"]["assignments"]
        assert result["spatial_inputs"]["scales"][first["id"]] == drawing["scale_factor"]
        assert result["spatial"]["rooms"][first["id"]]["floor"] == "15"
        assert result["spatial"]["rooms"][first["id"]]["perimeter"] == "16"
        assert result["study"]["source"] == measured["study"]["source"]


def test_inferred_scale_requires_explicit_matching_confirmation(tmp_path):
    import ezdxf

    doc = ezdxf.new(units=0)
    doc.modelspace().add_lwpolyline([(0, 0), (4000, 0), (4000, 3000), (0, 3000)], close=True)
    path = tmp_path / "unitless.dxf"
    doc.saveas(path)
    app = create_app(tmp_path / "study")
    seed(app.state.store)
    with TestClient(app) as client:
        up = upload(client, "/api/poc", open_study(client)["study"], path.name, path.read_bytes()).json()
        endpoint = "/api/poc/drawing/extract-contours"
        args = {"expected_revision": up["study"]["revision"]}
        preview = client.post(endpoint, json={**args, "adopt": False}).json()
        assert preview["report"]["suggestedScaleFactor"] == "0.001"
        assert not preview["report"]["scaleConfirmed"]
        assert client.post(endpoint, json={**args, "confirmed_scale": "1"}).status_code == 422
        adopted = client.post(endpoint, json={**args, "confirmed_scale": "0.001"}).json()
        assert Decimal(adopted["replacement"]["computed"]["area"]) == 12
        assert adopted["cleanup_report"]["scaleConfirmed"]
        assert adopted["cleanup_report"]["scaleProvenance"] == "inferred"

def test_linked_rooms_single_revision_constraints_and_rollback(tmp_path):
    app = create_app(tmp_path)
    with TestClient(app) as client:
        board, _ = seed_case(app.state.store)
        study = client.post("/api/poc/studies", json=create_payload(board)).json()["study"]
        path = f"/api/poc/studies/{study['id']}"
        drawing = upload(client, path, study, "rooms.png", image_bytes("PNG")).json()
        payload = edit(drawing)
        changes = payload["changes"]
        plan_id = drawing["study"]["floorplan"]["id"]
        common = dict(drawing_id=plan_id, drawing_revision=1, page=1)
        material = next(iter(study["selections"]))
        changes.update(assignments={"a": material, "b": material}, selected_zone="a")

        def box(x, right):
            return [[x, 0], [right, 0], [right, 300], [x, 300], [x, 0]]

        changes["canvas"] = {
            "zones": [dict(common, id="a", name="A", points=box(0, 300)),
                      dict(common, id="b", name="B", points=box(300, 600))],
            "calibration": dict(drawing_id=plan_id, page=1, length_m="1", points=[[0, 0], [100, 0]]),
        }
        saved = patch(client, path, payload)
        payload = edit(saved)
        canvas = payload["changes"]["canvas"]
        canvas["zones"][0]["points"] = box(0, 350)
        canvas["zones"][1]["points"] = box(350, 600)
        shared = dict(a=dict(zoneId="a", edgeIndex=1), b=dict(zoneId="b", edgeIndex=3))
        constraints = canvas["constraints"] = [
            dict(id="wall", active=True, kind="shared_edge", mode="coincident", **shared),
            dict(id="length", active=True, kind="edge_length", zoneId="a", edgeIndex=1, lengthM=3),
            dict(id="square", active=True, kind="orthogonal", zoneId="b"),
            *(dict(id=k, active=True, kind=k, **shared) for k in ["parallel", "collinear", "equal_length"]),
        ]
        revision = payload["expected_revision"]
        for invalid in [
            dict(constraints[1], lengthM=4), dict(constraints[1], lengthM=0),
            dict(constraints[1], zoneId="missing"), dict(constraints[1], edgeIndex=4),
            dict(constraints[2], vertexIndex=-1), dict(constraints[2], active=1),
            dict(constraints[0], mode="offset", offsetM=.1), dict(constraints[0], kind="other"),
            dict(constraints[0], id="square"),
        ]:
            bad = deepcopy(payload)
            bad["changes"]["canvas"]["constraints"][0] = invalid
            assert client.post(path + "/preview", json=bad).status_code == 422
            assert client.patch(path, json=bad).status_code == 422
        preview = client.post(path + "/preview", json=payload)
        assert preview.status_code == 200, preview.text
        assert client.get(path + "?canvas=true").json()["study"]["revision"] == revision
        committed = patch(client, path, payload)
        assert client.patch(path, json=payload).status_code == 409

    with TestClient(create_app(tmp_path)) as client:
        loaded = client.get(path + "?canvas=true").json()
        for result in [preview.json(), committed, loaded]:
            live = result["study"]["changes"]
            assert live["canvas"] == canvas
            assert live["measurements"]["a"]["quantity"] == "10.5"
            assert live["measurements"]["b"]["quantity"] == "7.5"
        assert loaded["study"]["revision"] == committed["study"]["revision"] == revision + 1
