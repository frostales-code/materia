"""Deterministic, generated CAD fixtures. Case numbers follow the Slice 2 audit."""
import io
import math
import random
import re
from decimal import Decimal

import ezdxf
import pytest
from fastapi.testclient import TestClient
from PIL import Image
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen.canvas import Canvas

from server import cad_pipeline as cad, drawings
from server.app import create_app
from test_poc import open_study, seed
from test_poc_canvas import edit, patch, upload


def rect(x=0, y=0, w=4, h=3):
    return [(x, y), (x+w, y), (x+w, y+h), (x, y+h)]


def edges(points):
    return list(zip(points, points[1:] + points[:1]))


def box(m, pts=None, layer="ROOM"):
    return m.add_lwpolyline(pts or rect(), close=True, dxfattribs={"layer": layer})


def recognize(tmp_path, doc, **kwargs):
    path = tmp_path / "model.dxf"
    doc.saveas(path)
    return cad.extract_and_clean_contours(path, "dxf", {"width": 10, "height": 10}, **kwargs)


def single(result):
    room, = result["contours"]
    return room


@pytest.mark.parametrize("case", range(1, 33), ids=lambda n: f"DXF-{n:02}")
def test_dxf(tmp_path, case):
    doc = ezdxf.new(units=6)
    m = doc.modelspace()
    p = rect()
    area = 12
    count = 1
    options = {}
    if case in (1, 2):
        doc.units = 4
        pts = rect(w=4000, h=3000)
        box(m, pts if case == 1 else pts[::-1])
    elif case in (3, 4, 5):
        m.add_lwpolyline(p + [p[0]] if case == 3 else p)
        if case == 5:
            m.add_line(p[-1], p[0])
        if case == 4:
            count = 0
            options["bridge_openings"] = False
    elif case == 6:
        for a, b in edges(p):
            m.add_lwpolyline([a, b])
    elif case in (7, 8):
        if case == 7:
            m.add_lwpolyline([(*pt, int(i == 0)) for i, pt in enumerate(p)], format="xyb", close=True)
        else:
            m.add_polyline2d(p, close=True).vertices[0].dxf.bulge = 1
        area += 2 * math.pi
    elif case == 9:
        poly = box(m)
        poly.dxf.extrusion = (0, 0, -1)
        poly.dxf.elevation = 3
    elif case in (10, 11, 12, 13):
        lines = edges(p)
        if case >= 11:
            lines.append(((2, .002 if case == 13 else 0), (2, 3)))
            count, area = 2, 6
        if case == 12:
            lines.append(((0, 1.5), (4, 1.5)))
            count, area = 4, 3
        if case == 13:
            lines.append(((1, 0), (3, 0)))
        random.Random(53).shuffle(lines)
        for i, (a, b) in enumerate(lines):
            m.add_line(*( (b, a) if i % 2 else (a, b)), dxfattribs={"layer": "A-WALL"})
    elif case == 14:
        doc.units = 4
        for a, b in edges(rect(w=4000, h=3000))[1:] + [((0, 0), (1000, 0)), ((1900, 0), (4000, 0))]:
            m.add_line(a, b)
        assert not recognize(tmp_path, doc, bridge_openings=False)["contours"]
    elif case == 15:
        for x in (0, 4.6):
            for a, b in edges(rect(x))[1:]:
                m.add_line(a, b)
        count = 0
    elif case == 16:
        for a, b in edges(p)[1:]:
            m.add_line(a, b)
        m.add_arc((2, 0), 2, 180, 360)
        area += 2 * math.pi
    elif case in (17, 18):
        m.add_circle((0, 0), 2, dxfattribs={"layer": "ROOM" if case == 17 else "A-COLUMN"})
        area = 4 * math.pi
        if case == 18:
            count = 0
    elif case == 19:
        m.add_ellipse((0, 0), major_axis=(3, 0), ratio=.5)
        area = 4.5 * math.pi
    elif case in (20, 21):
        m.add_open_spline(p + [p[0]] if case == 20 else p, degree=1)
        count = int(case == 20)
    elif 22 <= case <= 27:
        block = doc.blocks.new("FLAT")
        box(block, layer="0")
        attrs = {}
        if case == 22:
            attrs = {"rotation": 90}
        elif case == 23:
            parent = doc.blocks.new("PARENT")
            parent.add_blockref("FLAT", (3, 4), dxfattribs={"rotation": 30})
            block = parent
            attrs = {"xscale": 2, "yscale": 2}
            area *= 4
        elif case == 24:
            attrs = {"xscale": -1}
        elif case == 25:
            attrs = {"xscale": 2, "yscale": -3}
            area *= 6
        elif case == 27:
            for name in ("DOOR_1", "FURN_SOFA"):
                box(doc.blocks.new(name))
                block.add_blockref(name, (7, 0))
        ref = m.add_blockref(block.name, (5, 1), dxfattribs=attrs)
        if case == 26:
            ref.grid((2, 3), (6, 8))
            count = 6
    else:
        paths = m.add_hatch().paths
        if case == 29:
            edge = paths.add_edge_path()
            edge.add_arc((2, 0), 2, 180, 360)
            for a, b in edges(p)[1:]:
                edge.add_line(a, b)
            area += 2 * math.pi
        else:
            paths.add_polyline_path(p)
        if case in (30, 31):
            paths.add_polyline_path(rect(1, 1, 1, 1), flags=0)
            count = 0
            if case == 31:
                paths.add_polyline_path(rect(1.2, 1.2, .6, .6), flags=0)
                count, area = 1, .36
        if case == 32:
            box(m)
    result = recognize(tmp_path, doc, **options)
    rooms = result["contours"]
    assert len(rooms) == count
    assert len({c["id"] for c in rooms}) == count
    for c in rooms:
        assert c["areaM2"] == pytest.approx(area, abs=.025)
        assert c["points"][0] == c["points"][-1]
    if case in (1, 2, 3):
        assert rooms[0]["vertexCount"] == 4
    if case in (9, 22, 24, 25):
        assert rooms[0]["centroid"] == pytest.approx({
            9: (-2, 1.5), 22: (3.5, 3), 24: (3, 2.5), 25: (9, -3.5),
        }[case])
    if case == 24:
        assert {tuple(pt) for pt in rooms[0]["points"]} == set(rect(1, 1))
    if case == 10:
        assert rooms[0]["sourceLayers"] == ["A-WALL"]
    if case in (30, 31):
        assert result["report"]["excludedVoids"] == 1
        assert result["report"]["warnings"]
        assert {r["depth"] for r in result["report"]["rings"]} == set(range(case-28))
    if case == 32:
        assert set(rooms[0]["sourceKinds"]) == {"polyline", "hatch"}


@pytest.mark.parametrize("case", range(1, 21), ids=lambda n: f"NUM-{n:02}")
def test_numerical(tmp_path, case):
    from server.poc_spatial import polygon_metrics

    doc = ezdxf.new(units=6)
    m = doc.modelspace()
    path = tmp_path / "model.dxf"
    if case == 1:
        for unit, scale in [(4, .001), (5, .01), (6, 1), (1, .0254), (2, .3048)]:
            doc = ezdxf.new(units=unit)
            box(doc.modelspace(), rect(w=4/scale, h=3/scale))
            result = recognize(tmp_path, doc)
            assert single(result)["areaM2"] == 12
            assert result["report"]["scaleProvenance"] == "declared"
    elif case in (2, 3, 4):
        doc.header["$INSUNITS"] = 19 if case == 4 else 0
        box(m)
        doc.saveas(path)
        if case == 2:
            data, count = re.subn(rb" *9\r?\n\$INSUNITS\r?\n *70\r?\n *0\r?\n", b"", path.read_bytes())
            assert count == 1
            path.write_bytes(data)
        result = cad.extract_and_clean_contours(path, "dxf", {})
        assert single(result)["areaM2"] is None
        assert result["report"]["scaleProvenance"] == "inferred"
        assert not result["report"]["scaleConfirmed"]
        assert result["report"]["warnings"][0]["code"] == "unknown_units"
    elif case == 5:
        doc.units = 4
        box(m)
        result = recognize(tmp_path, doc, calibrated_scale="1")
        assert single(result)["areaM2"] == 12
        assert result["report"]["scaleProvenance"] == "calibrated"
    elif case in (6, 7, 8, 9):
        x, y = {6: (500000, 4000000), 7: (1e9, 1e9), 8: (-50, -10), 9: (0, 0)}[case]
        for a, b in edges(rect(x, y)):
            m.add_line(a, b)
        if case == 9:
            m.add_line((1e8, 1e8), (1e8+1, 1e8))
        doc.saveas(path)
        _, bounds, _ = drawings.render_dxf_page(path)
        room = single(cad.extract_and_clean_contours(path, "dxf", bounds))
        assert room["areaRaw"] == 12 and room["centroid"] == (x+2, y+1.5)
        assert bounds["x_min"] <= x and bounds["y_min"] <= y
    elif case == 10:
        box(m, [(0, 0), (0, .00001)] + rect())
        assert single(recognize(tmp_path, doc))["vertexCount"] == 4
    elif case in (11, 12):
        box(m, [(0, 0), (4, 3), (4, 0), (0, 3)] if case == 11 else
            [(0, 0), (4, 0), (3, 0), (3, 3), (0, 3)])
        assert not recognize(tmp_path, doc)["contours"]
    elif case == 13:
        box(m, rect(w=10, h=.04))
        box(m, rect(12, 0, 1, 1))
        assert single(recognize(tmp_path, doc))["areaM2"] == 1
    elif case == 14:
        for x in (1.95, 2.05):
            box(m, [(0, 0), (4, 0), (4, 3), (x, 2), (0, 3)])
        assert len(recognize(tmp_path, doc)["contours"]) == 2
    elif case == 15:
        ids = set()
        for i in range(4):
            doc = ezdxf.new(units=6)
            p = rect()
            box(doc.modelspace(), p[i:] + p[:i])
            ids.add(single(recognize(tmp_path, doc))["id"])
        assert len(ids) == 1
    elif case == 16:
        for n in (36, 37, 100, 101):
            doc = ezdxf.new(units=6)
            for i in range(n):
                box(doc.modelspace(), rect(i*5))
            result = recognize(tmp_path, doc)
            assert len(result["contours"]) == min(100, n)
            assert result["report"]["truncation"].get("rooms", 0) == max(0, n-100)
    elif case == 17:
        for n in (59, 60, 500, 501):
            doc = ezdxf.new(units=6)
            box(doc.modelspace(), [(math.cos(i*math.tau/n), math.sin(i*math.tau/n)) for i in range(n)])
            result = recognize(tmp_path, doc)
            if n <= 500:
                assert single(result)["vertexCount"] == n
            else:
                assert not result["contours"] and result["report"]["truncation"]["vertices"] == 1
    elif case == 18:
        for a, b in edges(rect()):
            m.add_line(a, b)
        for n in (5999, 6000, 6001):
            while len(m) < n:
                m.add_line((10+len(m)*2, 0), (11+len(m)*2, 0))
            result = recognize(tmp_path, doc)
            assert len(result["contours"]) == int(n <= 6000)
            assert result["report"]["truncation"].get("segments", 0) == max(0, n-6000)
    else:
        box(m, [(0, 0), (6, 0), (6, 6), (4, 6), (4, 2), (2, 2), (2, 6), (0, 6)])
        room = single(recognize(tmp_path, doc))
        _, fraction, seam = polygon_metrics(room["points"], "1", {"axis": "y", "ratio": .5 if case == 19 else 1/3})
        primary = float(fraction)*room["areaRaw"]
        assert primary == pytest.approx(16 if case == 19 else 12)
        assert room["areaRaw"]-primary == pytest.approx(12 if case == 19 else 16)
        assert seam == 4


@pytest.mark.parametrize("case", range(1, 11), ids=lambda n: f"TXT-{n:02}")
def test_labels(tmp_path, case):
    doc = ezdxf.new("R2004" if case == 5 else "R2010", units=6)
    if case == 5:
        doc.encoding = "gbk"
    m = doc.modelspace()
    target = m if case < 9 else doc.blocks.new("FLAT")
    box(target)
    expected = "客厅 Living Room" if case == 6 else "客厅"
    if case == 2:
        m.add_mtext(r"{\fSimSun|b0|i0;客厅}\P").set_location((2, 1))
    elif case != 10:
        label = {3: r"\U+5BA2\U+5385", 4: r"\M+5BFCD\M+5CCFC"}.get(case, expected)
        target.add_text(label).set_placement((1, 1))
    if case == 7:
        for noise in ("±0.000", "A1", "AC-07", "FFL +2.30", "4000 mm", "灯"):
            m.add_text(noise).set_placement((2, 1.5))
    if case == 8:
        box(m, rect(5))
        m.add_text("客厅").set_placement((6, 1))
    if case == 9:
        parent = doc.blocks.new("UNIT")
        parent.add_blockref("FLAT", (100, 20), dxfattribs={"rotation": 30})
        m.add_blockref("UNIT", (5, 5), dxfattribs={"rotation": 90, "xscale": -2, "yscale": 3})
    if case == 10:
        m.add_blockref("FLAT", (6, 0)).add_attrib("NAME", "客厅", (7, 1))
    result = recognize(tmp_path, doc)
    if case == 5:
        content = (tmp_path / "model.dxf").read_bytes()
        assert b"ANSI_936" in content and "客厅".encode("gbk") in content
        for codepage in (b"CP936", b"GBK"):
            path = tmp_path / "alias.dxf"
            path.write_bytes(content.replace(b"ANSI_936", codepage))
            assert single(cad.extract_and_clean_contours(path, "dxf", {}))["name"] == expected
    if case == 9:
        assert single(result)["areaM2"] == 72
    assert [c["name"] for c in result["contours"]] == ([expected, "客厅 #2"] if case == 8 else [expected])


@pytest.mark.parametrize("case", range(1, 8), ids=lambda n: f"LYR-{n:02}")
def test_layers(tmp_path, case):
    doc = ezdxf.new(units=6)
    m = doc.modelspace()
    if case == 1:
        for i, layer in enumerate(("ROOM", "A-WALL", "A-FLOOR", "STRUCT")):
            box(m, rect(i*5), layer)
        assert len(recognize(tmp_path, doc)["contours"]) == 4
    elif case in (2, 3, 4):
        layers = ["DEFPOINTS", "DIM-1", "AXIS", "GRID0", "FURN", "TEXT", "TITLEBLOCK"]
        for i, layer in enumerate(layers):
            box(m, rect(i*5), layer)
        m.add_hatch(dxfattribs={"layer": "DIM-1"}).paths.add_polyline_path(rect(45))
        m.add_polyline3d(rect(50), close=True, dxfattribs={"layer": "GRID0"})
        for a, b in edges(rect(55)):
            m.add_line(a, b, dxfattribs={"layer": "TEXT"})
        m.add_circle((65, 2), 1, dxfattribs={"layer": "FURN"})
        result = recognize(tmp_path, doc, include_layers={2: None, 3: layers, 4: []}[case])
        assert len(result["contours"]) == (11 if case == 3 else 0)
        assert not any(layer["recommended"] for layer in result["layers"])
    elif case == 5:
        box(doc.blocks.new("FLAT"), layer="0")
        m.add_blockref("FLAT", (0, 0), dxfattribs={"layer": "A-WALL"})
        assert single(recognize(tmp_path, doc, include_layers=["A-WALL"]))["layer"] == "A-WALL"
        assert not recognize(tmp_path, doc, include_layers=["0"])["contours"]
    elif case == 6:
        doc.layers.new("X").off()
        doc.layers.new("Y").freeze()
        box(m, layer="X")
        box(m, rect(6), "Y")
        box(m, rect(12)).dxf.invisible = 1
        assert not recognize(tmp_path, doc)["contours"]
        assert len(recognize(tmp_path, doc, include_layers=["X", "Y"])["contours"]) == 2
    else:
        box(m)
        m.add_text("主卧", dxfattribs={"layer": "TEXT"}).set_placement((2, 2))
        assert single(recognize(tmp_path, doc, include_layers=["ROOM"]))["name"] == "主卧"


def image_bytes(fmt="PNG", size=(320, 200), orientation=1, alpha=False):
    stream = io.BytesIO()
    exif = Image.Exif()
    exif[274] = orientation
    Image.new("RGBA" if alpha else "RGB", size, (12, 34, 56, 0) if alpha else "red").save(
        stream, fmt, exif=exif)
    return stream.getvalue()


@pytest.fixture
def study(tmp_path):
    app = create_app(tmp_path / "db")
    seed(app.state.store)
    with TestClient(app) as client:
        yield client, open_study(client)["study"]


def extract(client, data, adopt=False, **options):
    return client.post("/api/poc/drawing/extract-contours", json={
        "expected_revision": data["study"]["revision"], "adopt": adopt, **options,
    })


@pytest.mark.parametrize("case", range(1, 10), ids=lambda n: f"PDF-{n:02}")
def test_pdf(tmp_path, case):
    path = tmp_path / "rooms.pdf"
    pdf = Canvas(str(path), pagesize=(600, 400))
    if case in (1, 5, 9):
        pdf.rect(30, 60, 200, 100)
        pdf.drawString(80, 100, "Office")
    if case in (2, 3):
        for a, b in edges(rect(30, 60, 200, 100))[:4 if case == 2 else 3]:
            pdf.line(*a, *b)
    if case == 4:
        pdf.circle(100, 200, 50)
    if case == 5:
        pdf.showPage()
        pdf.setPageSize((400, 300))
        pdf.rect(20, 10, 100, 60)
    if case in (8, 9):
        pdf.drawImage(ImageReader(io.BytesIO(image_bytes())), 300, 60)
    pdf.save()
    if case in (6, 7):
        from test_drawing_views import pdf_bytes
        for angle in ((0,) if case == 6 else (0, 90, 180, 270)):
            path.write_bytes(pdf_bytes(rotation=angle))
            result = cad.extract_and_clean_contours(path, "pdf", {})
            bounds = result["bounds"]
            assert bounds == drawings.drawing_view(path)["pages"][0]
            image = Image.open(io.BytesIO(drawings.render_pdf_page(path))).convert("L")
            for x, y in single(result)["points"]:
                u = round((x-bounds["x_min"])*image.width/bounds["width"])
                v = round((y-bounds["y_min"])*image.height/bounds["height"])
                assert 0 < u < image.width and 0 < v < image.height
                assert image.crop((u-3, v-3, u+4, v+4)).getextrema()[0] < 120
        return
    result = cad.extract_and_clean_contours(path, "pdf", {}, page_index=int(case == 5))
    codes = {w["code"] for w in result["report"]["warnings"]}
    if case in (3, 8):
        assert not result["contours"]
        if case == 8:
            assert "image_only" in codes
    elif case == 4:
        assert single(result)["areaRaw"] == pytest.approx(math.pi*2500, rel=.002)
        assert "bezier" in codes
    elif case == 5:
        app = create_app(tmp_path / "db")
        seed(app.state.store)
        with TestClient(app) as client:
            up = upload(client, "/api/poc", open_study(client)["study"], "x.pdf", path.read_bytes()).json()
            before = up["study"]["revision"]
            assert extract(client, up, page_index=2).status_code == 422
            preview = extract(client, up, page_index=1).json()
            assert single(preview)["areaRaw"] == 6000
            assert single(preview)["centroid"] == [70, 260]
            assert extract(client, up, True, selected_ids=[single(preview)["id"]]).status_code == 422
            saved = extract(client, up, True, page_index=1, selected_ids=[single(preview)["id"]]).json()["study"]
            assert saved["revision"] == before+1
            plan = saved["floorplan"]
            assert plan["page_index"] == 1 and plan["bounds"]["width"] == 400
            assert saved["changes"]["canvas"]["zones"][0]["points"] == single(preview)["points"]
            assert client.get(f"/api/poc/drawing/{plan['id']}/preview").content == drawings.render_pdf_page(path, 2)
    else:
        room = single(result)
        assert room["areaRaw"] == 20000 and room["centroid"] == (130, 290)
        if case == 2:
            assert room["sourceKind"] == "line_cycle"
        else:
            assert room["name"] == "Office"
        if case == 9:
            assert "mixed_pdf" in codes


@pytest.mark.parametrize("case", range(1, 5), ids=lambda n: f"IMG-{n:02}")
def test_images(study, case):
    client, initial = study
    if case == 4:
        raw = image_bytes(size=(drawings.MAX_RASTER_SIDE+1, 1))
        assert upload(client, "/api/poc", initial, "image.png", raw).status_code == 422
        assert client.get("/api/poc").json()["study"]["revision"] == initial["revision"]
        return
    for orientation in ((1, 3, 6, 8) if case == 2 else (1,)):
        for fmt in (("PNG", "JPEG") if case == 1 else ("JPEG",) if case == 2 else ("PNG",)):
            raw = image_bytes(fmt, orientation=orientation, alpha=case == 3)
            data = upload(client, "/api/poc", initial, "floor."+fmt.lower(), raw).json()
            plan = data["study"]["floorplan"]
            assert plan["warnings"] and not data["study"]["changes"]["canvas"]["zones"]
            image = Image.open(io.BytesIO(client.get(f"/api/poc/drawing/{plan['id']}/preview").content))
            assert image.size == ((200, 320) if orientation >= 6 else (320, 200))
            assert image.size == (plan["bounds"]["width"], plan["bounds"]["height"])
            assert image.getexif().get(274, 1) == 1
            if case == 3:
                assert image.getpixel((0, 0))[-1] == 0
            payload = edit(data)
            changes = payload["changes"]
            changes.update(selected_zone="room", assignments={"room": "poc-tile-02"})
            changes["canvas"]["zones"] = [{"id": "room", "name": "手绘", "drawing_id": plan["id"],
                                            "drawing_revision": 1, "page": 1, "points": rect(0, 0, 40, 30)+[(0, 0)]}]
            changes["canvas"]["calibration"] = {"drawing_id": plan["id"], "page": 1,
                                                "points": [[0, 0], [10, 0]], "length_m": "1"}
            initial = patch(client, "/api/poc", payload)["study"]
            assert Decimal(initial["changes"]["measurements"]["room"]["quantity"]) == 12


BASE = "/api/poc"


def model(tmp_path, case=0, units=6):
    doc = ezdxf.new(units=units)
    m = doc.modelspace()
    box(m)
    box(m, rect(6))
    if case == 6:
        doc.add_xref_def("unavailable.dxf", "REMOTE")
        m.add_blockref("REMOTE", (100, 100))
    if case == 7:
        doc.blocks.new("LOOP").add_blockref("LOOP", (0, 0))
        m.add_blockref("LOOP", (0, 0))
    path = tmp_path / "sample.dxf"
    doc.saveas(path)
    return path.read_bytes()


@pytest.mark.parametrize("case", range(1, 18), ids=lambda n: f"API-{n:02}")
def test_lifecycle(tmp_path, study, case, monkeypatch):
    client, initial = study
    raw = model(tmp_path, case)
    if case <= 5 or case == 7:
        samples = {
            1: [("x.dxf", b"")], 2: [("x.jpg", raw), ("x.pdf", image_bytes())],
            3: [("x.dxf", raw[:100]), ("x.pdf", b"%PDF-1.4"), ("x.png", image_bytes()[:50])],
            4: [("x.png", b"x"*(drawings.MAX_FILE+1))] if case == 4 else [],
            5: [("x.dwg", b"AC1032")], 7: [("x.dxf", raw)],
        }
        for filename, content in samples[case]:
            res = upload(client, BASE, initial, filename, content)
            assert res.status_code == 422, res.text
            if case == 5:
                assert "DXF" in res.text and "DWG" in res.text
            assert client.get(BASE+"?canvas=true").json()["study"] == initial
        return
    if case == 8:
        def fail(*args, **kwargs):
            raise RuntimeError("recognizer unavailable")
        monkeypatch.setattr(cad, "extract_and_clean_contours", fail)
    response = upload(client, BASE, initial, "drawing.dxf", raw)
    assert response.status_code == 200, response.text
    data = response.json()
    plan = data["study"]["floorplan"]
    url = f"{BASE}/drawing/{plan['id']}/preview"
    if case == 6:
        assert any("XREF" in w for w in plan["warnings"])
        assert b"unavailable" not in client.get(url).content
        return
    if case == 8:
        assert plan["cleanup_report"]["warnings"][0]["code"] == "recognition_failed"
        assert extract(client, data).status_code == 422
        assert client.get(url).status_code == 200
        return
    if case == 17:
        from test_poc_studies import seed_case, create_payload
        board, _ = seed_case(client.app.state.store)
        other = client.post(BASE+"/studies", json=create_payload(board)).json()["study"]
        route = f"{BASE}/studies/{other['id']}"
        for workspace in ("local", "demo"):
            assert client.get(url.replace(BASE, route), params={"workspace": workspace}).status_code == 404
        assert client.get(url).status_code == 200
        return
    preview = extract(client, data).json()
    assert len(preview["contours"]) == 2
    zid = preview["contours"][0]["id"]
    if case in (9, 11, 14):
        if case == 11:
            assert extract(client, data, True, selected_ids=["cad-stale"]).status_code == 422
        if case == 14:
            assert extract(client, {"study": initial}, True).status_code == 409
        assert client.get(BASE+"?canvas=true").json()["study"] == data["study"]
        return
    first = extract(client, data, True, selected_ids=[zid], name_overrides={zid: "客厅 Living"}).json()
    changes = first["study"]["changes"]
    assert len(changes["canvas"]["zones"]) == 1 and changes["canvas"]["zones"][0]["name"] == "客厅 Living"
    assert Decimal(changes["measurements"][zid]["quantity"]) == 12
    if case == 10:
        return
    if case == 15:
        export = client.get(BASE+"/export-dxf", params={"expected_revision": first["study"]["revision"]})
        assert export.status_code == 200
        doc = ezdxf.read(io.StringIO(export.content.decode()))
        assert {"AURORA_BOUNDARY", "AURORA_MATERIAL_HATCH"} <= {e.dxf.layer for e in doc.modelspace()}
        again = upload(client, BASE, first["study"], "return.dxf", export.content).json()
        room = single(extract(client, again).json())
        assert set(map(tuple, room["points"])) == set(rect())
        assert room["areaM2"] == 12 and room["name"] == "客厅 Living"
        return
    payload = edit(first)
    ch = payload["changes"]
    ch["assignments"][zid] = "poc-tile-02"
    if case == 16:
        ch["canvas"]["calibration"] = {"drawing_id": plan["id"], "page": 1,
                                       "points": [[0, 0], [2, 0]], "length_m": "3"}
    elif case == 13:
        ch["canvas"]["zones"][0]["points"] = rect(w=5)+[(0, 0)]
    else:
        from test_poc_spatial import draft
        ch["spatial_config"] = draft(first, "canvas")["changes"]["spatial_config"]
    edited = patch(client, BASE, payload)
    if case == 13:
        assert extract(client, edited, True).status_code == 422
        replaced = extract(client, edited, True, confirm_replace=True).json()["study"]
        assert replaced["floorplan"]["rollback_revision"] == edited["study"]["revision"]
        restored = client.post(BASE+"/drawing/undo-replacement", params={"expected_revision": replaced["revision"]})
        assert restored.json()["study"]["changes"] == edited["study"]["changes"]
        replaced = upload(client, BASE, restored.json()["study"], "next.png", image_bytes()).json()["study"]
        restored = client.post(BASE+"/drawing/undo-replacement", params={"expected_revision": replaced["revision"]})
        assert restored.json()["study"]["changes"] == edited["study"]["changes"]
        return
    again = extract(client, edited, True, selected_ids=[zid]).json()
    current = again["study"]["changes"]
    assert current["assignments"] == ch["assignments"]
    assert current["canvas"] == ch["canvas"]
    if case == 12:
        assert current["spatial_config"] == edited["study"]["changes"]["spatial_config"]
    else:
        assert again["cleanup_report"]["scaleProvenance"] == "calibrated"
        assert Decimal(current["measurements"][zid]["quantity"]) == 27


def test_unknown_never_auto_confirms(tmp_path, study):
    client, initial = study
    up = upload(client, BASE, initial, "unknown.dxf", model(tmp_path, units=0)).json()
    res = extract(client, up, True, apply_unit_scale=True).json()
    assert not res["study"]["scale_factor"] and not res["study"]["changes"]["canvas"]["calibration"]
    assert not any(v["confirmed"] for v in res["study"]["changes"]["measurements"].values())


def test_nested_polyline_is_review_only(tmp_path):
    doc = ezdxf.new(units=6)
    box(doc.modelspace())
    box(doc.modelspace(), rect(1, 1, 1, 1))
    result = recognize(tmp_path, doc)
    assert not result["contours"]
    assert result["report"]["excludedReview"] == 2


def test_hatch_touching_loops_and_duplicate_exterior_fail_closed(tmp_path):
    doc = ezdxf.new(units=6)
    m = doc.modelspace()
    box(m)
    h = m.add_hatch()
    h.paths.add_polyline_path(rect())
    h.paths.add_polyline_path(rect(0, 1, 1, 1), flags=0)
    result = recognize(tmp_path, doc)
    assert result["report"]["excludedReview"] == 2 and not result["contours"]


def test_legacy_wcs_bulge_and_separate_text_block(tmp_path):
    doc = ezdxf.new(units=6)
    m = doc.modelspace()
    line = m.add_polyline3d([(*p, 5) for p in rect()], close=True)
    line.vertices[0].dxf.bulge = 1
    block = doc.blocks.new("LABEL")
    block.add_text("客厅").set_placement((0, 0))
    box(block, rect(20))
    m.add_blockref("LABEL", (2, 1), dxfattribs={"layer": "A-TEXT"})
    room = single(recognize(tmp_path, doc))
    assert room["name"] == "客厅" and room["areaM2"] == pytest.approx(12+2*math.pi, abs=.025)


def test_curved_spline_and_nonplanar_exclusion(tmp_path):
    doc = ezdxf.new(units=6)
    m = doc.modelspace()
    m.add_open_spline([(0, 0), (4, 0), (4, 3), (0, 3), (0, 0)], degree=3)
    m.add_polyline3d([(8, 0, 0), (12, 0, 1), (12, 3, 1), (8, 3, 0)], close=True)
    result = recognize(tmp_path, doc)
    assert single(result)["vertexCount"] > 12
    assert any(w["code"] == "non_planar" for w in result["report"]["warnings"])


def test_overlapping_floors_warn_but_shared_walls_do_not(tmp_path):
    for distance in (3, 4):
        doc = ezdxf.new(units=6)
        m = doc.modelspace()
        box(m)
        box(m, rect(distance))
        result = recognize(tmp_path, doc)
        assert len(result["contours"]) == 2
        assert any(w["code"] == "overlap" for w in result["report"]["warnings"]) == (distance == 3)


def test_unitless_circle_uses_bounded_local_approximation(tmp_path):
    doc = ezdxf.new(units=0)
    doc.modelspace().add_circle((10, 0), 2000)
    room = single(recognize(tmp_path, doc))
    assert room["areaRaw"] == pytest.approx(4e6*math.pi, rel=.001)
    assert room["areaM2"] is None
