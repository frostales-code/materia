"""Original drawing registration, not recognition/area accuracy claims."""
from io import BytesIO
from pathlib import Path
import re
from xml.etree import ElementTree as ET

import ezdxf
from fastapi.testclient import TestClient
from PIL import Image
import pytest

from server.app import create_app
from server.drawings import drawing_view, parse_drawing, render_dxf_page, render_pdf_page


def pdf_bytes(box=(-50, -25, 250, 375), crop=(0, 0, 200, 300), rotation=0):
    """Small valid PDF with a rectangle partly outside the CropBox."""
    stream = b"0 0 0 RG 2 w -30 -5 100 80 re S"
    objects = [b"<< /Type /Catalog /Pages 2 0 R >>",
               b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
               (f"<< /Type /Page /Parent 2 0 R /MediaBox [{' '.join(map(str, box))}] "
                f"/CropBox [{' '.join(map(str, crop))}] /Rotate {rotation} /Contents 4 0 R /Resources << >> >>").encode(),
               b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream"]
    data, offsets = b"%PDF-1.4\n", []
    for number, obj in enumerate(objects, 1):
        offsets.append(len(data))
        data += f"{number} 0 obj\n".encode() + obj + b"\nendobj\n"
    xref = len(data)
    data += b"xref\n0 5\n0000000000 65535 f \n"
    data += b"".join(f"{offset:010} 00000 n \n".encode() for offset in offsets)
    return data + b"trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n" + str(xref).encode() + b"\n%%EOF\n"


def dxf_file(tmp_path, populated=True):
    document = ezdxf.new("R2010")
    ms = document.modelspace()
    if populated:
        ms.add_lwpolyline([(-10, 20), (30, 20), (30, 50), (-10, 50)], close=True)
        ms.add_line((-70, -35), (180, 110))
        ms.add_arc((210, 60), 25, 0, 180)
        ms.add_text("SOURCE TEXT", dxfattribs={"insert": (20, 150), "height": 8})
        block = document.blocks.new("LOCAL")
        block.add_line((0, 0), (10, 15))
        ms.add_blockref("LOCAL", (300, -70))
    path = tmp_path / "source.dxf"
    document.saveas(path)
    return path


def upload(client, path, workspace="local"):
    project = client.post("/api/projects", params={"workspace": workspace}, json={"name": "Registration"}).json()
    response = client.post(f"/api/projects/{project['id']}/drawings", params={"workspace": workspace},
                           files={"file": (path.name, path.read_bytes())})
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
def test_pdf_preview_uses_actual_source_box_and_recovers_cropbox_content(tmp_path, rotation):
    path = tmp_path / "negative-origin.pdf"
    path.write_bytes(pdf_bytes(rotation=rotation))
    before = path.read_bytes()
    view = drawing_view(path)
    page = view["pages"][0]
    assert page["coordinate_system"] == "page_xy_y_down"
    assert view["preview_supported"]
    parsed = parse_drawing(path)
    points = parsed["regions"][0]["points"]
    with Image.open(BytesIO(render_pdf_page(path))) as image:
        assert image.width / image.height == pytest.approx(page["width"] / page["height"], rel=0.005)
        # Each rectangle vertex, including CropBox-excluded content, must land
        # on a real dark pixel after the documented page coordinate mapping.
        for x, y in points:
            px = round((x - page["x_min"]) / page["width"] * image.width)
            py = round((y - page["y_min"]) / page["height"] * image.height)
            sample = image.crop((max(0, px - 3), max(0, py - 3), min(image.width, px + 4), min(image.height, py + 4)))
            assert sample.convert("L").getextrema()[0] < 120
    assert path.read_bytes() == before
    if rotation == 0:
        assert page == {"page": 1, "x_min": -50.0, "y_min": 25.0, "width": 300.0, "height": 400.0,
                        "coordinate_system": "page_xy_y_down"}


def test_dxf_renders_original_lines_arc_text_and_block_outside_candidate_bounds(tmp_path):
    path = dxf_file(tmp_path)
    parsed = parse_drawing(path)
    assert len(parsed["regions"]) == 1
    data, page, warnings = render_dxf_page(path)
    assert page["x_min"] < -70 and page["y_min"] < -70
    assert page["x_min"] + page["width"] > 310
    assert page["y_min"] + page["height"] > 150
    assert page["width"] > parsed["pages"][0]["width"] * 5
    root = ET.fromstring(data)
    paths = root.findall(".//{*}path")
    assert len(paths) == 5  # Polyline, line, arc, grouped glyphs, inserted block line.
    assert any(node.attrib["d"].count("M ") >= 10 for node in paths)
    assert not root.findall(".//{*}image")
    assert "原文件" in " ".join(warnings)
    assert drawing_view(path)["pages"] == [page]


def test_dxf_source_y_up_has_exact_viewbox_registration(tmp_path):
    path = dxf_file(tmp_path, populated=False)
    document = ezdxf.readfile(path)
    source_lines = [((-10, 20), (50, 20)), ((-10, 80), (50, 80))]
    for start, end in source_lines:
        document.modelspace().add_line(start, end)
    document.saveas(path)
    data, page, _ = render_dxf_page(path)
    root = ET.fromstring(data)
    vx, vy, vw, vh = map(float, root.attrib["viewBox"].split())
    svg_paths = root.findall(".//{*}path")
    starts = [tuple(map(float, re.search(r"M ([\d.-]+) ([\d.-]+)", node.attrib["d"]).groups())) for node in svg_paths]
    assert starts[0][1] > starts[1][1]  # Higher source Y appears higher on image.
    for (source, _), (x, y) in zip(source_lines, starts):
        assert (x - vx) / vw == pytest.approx((source[0] - page["x_min"]) / page["width"], abs=1e-6)
        assert (y - vy) / vh == pytest.approx(1 - (source[1] - page["y_min"]) / page["height"], abs=1e-6)


@pytest.mark.parametrize("width,height", [(120, 100), (100, 120)])
def test_dxf_preview_linewidth_floor_preserves_thicker_strokes_and_source(tmp_path, width, height):
    path = dxf_file(tmp_path, populated=False)
    document = ezdxf.readfile(path)
    model = document.modelspace()
    model.add_line((0, 0), (width, height), dxfattribs={"lineweight": 5})
    model.add_line((0, height), (width, 0), dxfattribs={"lineweight": 211})
    document.saveas(path)
    before = path.read_bytes()
    data, _, warnings = render_dxf_page(path)
    root = ET.fromstring(data)
    _, _, vw, vh = map(float, root.attrib["viewBox"].split())
    strokes = [float(value) for style in root.findall(".//{*}style")
               for value in re.findall(r"stroke-width:\s*([\d.]+)", style.text)]
    pixels = [stroke * 500 / max(vw, vh) for stroke in strokes]
    assert min(pixels) == pytest.approx(0.75, abs=0.001)
    assert max(pixels) > 0.75
    # The thicker 2.11mm stroke retains ezdxf's absolute-width conversion.
    assert max(strokes) == round(2.11 * vw / 1000)
    assert path.read_bytes() == before
    assert "最细线宽" in " ".join(warnings)


def test_dxf_xrefs_and_external_images_never_expand_bounds_or_load_resources(tmp_path):
    path = dxf_file(tmp_path, populated=False)
    document = ezdxf.readfile(path)
    document.modelspace().add_line((-5, -5), (5, 5))
    xref = document.blocks.new("EXTERNAL", dxfattribs={"flags": 4, "xref_path": "/does/not/exist/private.dxf"})
    xref.add_line((1e6, 1e6), (2e6, 2e6))
    document.modelspace().add_blockref("EXTERNAL", (0, 0))
    image = document.add_image_def(filename="/does/not/exist/private.png", size_in_pixel=(100, 100))
    document.modelspace().add_image(image, (1e5, 1e5), (100, 100))
    document.saveas(path)
    data, page, warnings = render_dxf_page(path)
    assert page["width"] < 11 and page["height"] < 11
    assert "XREF" in " ".join(warnings) and "IMAGE" in " ".join(warnings)
    assert b"private" not in data and b"href" not in data and b"<image" not in data


def test_dxf_empty_limits_and_recursive_blocks_are_safe_failures(tmp_path, monkeypatch):
    path = dxf_file(tmp_path, populated=False)
    assert not drawing_view(path)["preview_supported"]
    with pytest.raises(ValueError):
        render_dxf_page(path, 2)
    document = ezdxf.readfile(path)
    block = document.blocks.new("LOOP")
    block.add_blockref("LOOP", (0, 0))
    document.modelspace().add_blockref("LOOP", (0, 0))
    document.saveas(path)
    with pytest.raises(ValueError, match="递归深度"):
        render_dxf_page(path)
    monkeypatch.setattr("server.drawings.MAX_RENDER_ENTITIES", 1)
    with pytest.raises(ValueError, match="50000"):
        render_dxf_page(path)


@pytest.mark.parametrize("format", ["pdf", "dxf"])
def test_view_and_preview_api_revision_and_workspace_isolation(tmp_path, format):
    path = dxf_file(tmp_path) if format == "dxf" else tmp_path / "source.pdf"
    if format == "pdf":
        path.write_bytes(pdf_bytes())
    with TestClient(create_app(tmp_path / "data")) as client:
        drawing = upload(client, path)
        endpoint = f"/api/drawings/{drawing['id']}"
        view = client.get(endpoint + "/view", params={"expected_revision": 1})
        assert view.status_code == 200, view.text
        assert view.headers["cache-control"] == "no-store"
        assert view.headers["x-drawing-revision"] == "1"
        metadata = view.json()
        assert metadata["drawing_id"] == drawing["id"] and metadata["document_id"] == drawing["document_id"]
        assert metadata["revision"] == 1 and metadata["format"] == format and metadata["filename"] == path.name
        preview = client.get(endpoint + "/preview", params={"expected_revision": 1})
        assert preview.status_code == 200 and preview.headers["x-drawing-revision"] == "1"
        assert preview.headers["cache-control"] == "no-store"
        assert preview.headers["content-type"].startswith("image/svg+xml" if format == "dxf" else "image/png")
        assert client.patch(endpoint, json={"expected_revision": 1, "unit": "m"}).status_code == 200
        for suffix in ["/view", "/preview"]:
            assert client.get(endpoint + suffix, params={"expected_revision": 1}).status_code == 409
            assert client.get(endpoint + suffix, params={"workspace": "demo"}).status_code == 404
            assert client.get(endpoint + suffix, params={"workspace": "bad"}).status_code == 422
            assert client.get(endpoint + suffix, params={"expected_revision": 0}).status_code == 422
            assert client.get(endpoint + suffix, params={"expected_revision": 2}).status_code == 200
        assert client.get(endpoint + "/preview", params={"page": 999}).status_code == 422


def test_dwg_view_explicitly_unsupported_and_original_preserved(tmp_path):
    path = tmp_path / "source.dwg"
    path.write_bytes(b"synthetic-dwg-not-geometry")
    assert drawing_view(path) == {"pages": [], "preview_supported": False,
                                 "warnings": ["DWG 未配置合规转换器，无法预览；请从原软件导出 DXF。"]}
    with TestClient(create_app(tmp_path / "data")) as client:
        project = client.post("/api/projects", json={"name": "DWG"}).json()
        uploaded = client.post(f"/api/projects/{project['id']}/drawings", files={"file": (path.name, path.read_bytes())})
        assert uploaded.status_code == 422
        document = uploaded.json()["document"]
        # Imported legacy records may exist even though current DWG import refuses parsing.
        drawing = client.app.state.store.write("local", "drawings", {"project_id": project["id"],
            "document_id": document["id"], "filename": document["filename"], "format": "dwg"})
        endpoint = f"/api/drawings/{drawing['id']}"
        assert not client.get(endpoint + "/view").json()["preview_supported"]
        assert client.get(endpoint + "/preview").status_code == 422
        assert client.get(f"/api/documents/{document['id']}/file").content == path.read_bytes()


def test_pdf_extreme_aspect_ratio_has_bounded_raster_side(tmp_path):
    path = tmp_path / "thin.pdf"
    path.write_bytes(pdf_bytes(box=(0, 0, 1000000, 1), crop=(0, 0, 1000000, 1)))
    with Image.open(BytesIO(render_pdf_page(path))) as image:
        assert image.width <= 8000 and image.height <= 8000
        assert image.width * image.height <= 16000000


def test_pdf_parallel_requests_render_consistently(tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    path = tmp_path / "parallel.pdf"
    path.write_bytes(pdf_bytes())
    with ThreadPoolExecutor(max_workers=4) as executor:
        outputs = list(executor.map(lambda _: render_pdf_page(path), range(8)))
    assert len(set(outputs)) == 1


def test_dxf_batched_line_vertices_are_counted_before_export(tmp_path, monkeypatch):
    path = dxf_file(tmp_path, populated=False)
    document = ezdxf.readfile(path)
    document.modelspace().add_lwpolyline([(0, 0), (10, 0), (10, 10), (0, 10)], close=True)
    document.saveas(path)
    monkeypatch.setattr("server.drawings.MAX_RENDER_POINTS", 3)
    with pytest.raises(ValueError, match="顶点"):
        render_dxf_page(path)


def test_dxf_empty_block_arrays_cannot_bypass_entity_budget(tmp_path):
    path = dxf_file(tmp_path, populated=False)
    document = ezdxf.readfile(path)
    document.blocks.new("EMPTY")
    document.modelspace().add_blockref("EMPTY", (0, 0), dxfattribs={"row_count": 1000, "column_count": 1000,
                                                               "row_spacing": 1, "column_spacing": 1})
    document.saveas(path)
    with pytest.raises(ValueError, match="阵列块展开数量"):
        render_dxf_page(path)


def test_dxf_nested_viewports_are_excluded_from_source_projection(tmp_path):
    path = dxf_file(tmp_path, populated=False)
    document = ezdxf.readfile(path)
    block = document.blocks.new("WITH-VIEWPORT")
    block.add_line((0, 0), (10, 10))
    block.new_entity("VIEWPORT", dxfattribs={"center": (1e6, 1e6), "width": 1000, "height": 1000,
                                            "view_height": 1000, "id": 2, "status": 1})
    document.modelspace().add_blockref("WITH-VIEWPORT", (0, 0))
    document.saveas(path)
    _, page, warnings = render_dxf_page(path)
    assert page["width"] < 11 and page["height"] < 11
    assert "VIEWPORT" in " ".join(warnings)


@pytest.mark.parametrize("suffix,function", [("view", "drawing_view"), ("preview", "render_pdf_page")])
def test_api_rejects_revision_changed_during_render(tmp_path, monkeypatch, suffix, function):
    import server.drawings as drawings
    path = tmp_path / "edited.pdf"
    path.write_bytes(pdf_bytes())
    with TestClient(create_app(tmp_path / "data")) as client:
        drawing = upload(client, path)
        original = getattr(drawings, function)

        def edit_during_render(*args, **kwargs):
            rendered = original(*args, **kwargs)
            client.app.state.store.write("local", "drawings", {"unit": "m"}, drawing["id"], 1)
            return rendered

        monkeypatch.setattr(drawings, function, edit_during_render)
        response = client.get(f"/api/drawings/{drawing['id']}/{suffix}", params={"expected_revision": 1})
        assert response.status_code == 409
        assert "渲染期间" in response.json()["detail"]


def test_mirrored_block_source_and_preview_use_same_bounds(tmp_path):
    from server.cad_pipeline import extract_and_clean_contours

    doc = ezdxf.new(units=6)
    doc.blocks.new("UNIT").add_lwpolyline([(0, 0), (4, 0), (4, 3), (0, 3)], close=True)
    doc.modelspace().add_blockref("UNIT", (5, 1), dxfattribs={"xscale": -1})
    path = tmp_path / "mirror.dxf"
    doc.saveas(path)
    _, bounds, _ = render_dxf_page(path)
    room, = extract_and_clean_contours(path, "dxf", bounds)["contours"]
    assert room["centroid"] == (3, 2.5)
    assert bounds["x_min"] + bounds["width"]/2 == pytest.approx(3, abs=.001)
    assert bounds["y_min"] + bounds["height"]/2 == pytest.approx(2.5, abs=.001)
