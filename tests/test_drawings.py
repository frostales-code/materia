"""Synthetic vectors only; no claim of real drawing recognition accuracy."""
from pathlib import Path
from decimal import Decimal
from io import BytesIO
import pytest
from PIL import Image
from server.drawings import geometry_area, parse_drawing, render_pdf_page


FIXTURES = Path(__file__).parent / "fixtures"


def test_shoelace_scale_and_orientation():
    points = [[0, 0], [4000, 0], [4000, 3000], [0, 3000], [0, 0]]
    assert Decimal(geometry_area(points, "0.001")) == Decimal("12")
    assert Decimal(geometry_area(list(reversed(points)), "0.001")) == Decimal("12")


@pytest.mark.parametrize("points,scale", [
    ([[0, 0], [2, 0], [2, 2], [0, 2]], "1"),
    ([[0, 0], [2, 2], [0, 2], [2, 0], [0, 0]], "1"),
    ([[0, 0], [1, 0], [2, 0], [0, 0]], "1"),
    ([[0, 0], [2, 0], [2, "NaN"], [0, 0]], "1"),
    ([[0, 0], [2, 0], [2, 2], [0, 0]], "0"),
    ([[0, 0], [2, 0], [2, 2], [0, 0]], "-1"),
    ([[0, 0], [2, 0], [2, 2], [0, 0]], "Infinity"),
    ([[0, 0], [2, 0], [2, 2], [2, 0], [0, 0]], "1"),
])
def test_invalid_geometry_safe_failure(points, scale):
    with pytest.raises(ValueError):
        geometry_area(points, scale)


def test_pdf_vectors_remain_unconfirmed_source_coordinates():
    result = parse_drawing(FIXTURES / "synthetic-vectors.pdf")
    assert result["format"] == "pdf" and result["unit"] == "pt"
    assert result["scale_factor"] is None and not result["scale_confirmed"]
    assert len(result["pages"]) == 2
    assert result["pages"][0] == dict(page=1, width=300.0, height=400.0)
    assert len(result["regions"]) == 2
    first = result["regions"][0]
    assert first["points"] == [[20.0, 260.0], [120.0, 260.0], [120.0, 340.0], [20.0, 340.0], [20.0, 260.0]]
    assert all(region["area"] is None and not region["confirmed"] for region in result["regions"])
    preview = render_pdf_page(FIXTURES / "synthetic-vectors.pdf")
    assert preview[:8] == b"\x89PNG\r\n\x1a\n"
    with Image.open(BytesIO(preview)) as image:
        assert abs(image.width / image.height - 0.75) < 0.01


def test_dxf_unit_candidates_and_unsupported_objects():
    result = parse_drawing(FIXTURES / "synthetic-closed.dxf")
    assert result["unit"] == "mm" and result["suggested_scale_factor"] == "0.001"
    assert not result["scale_confirmed"] and result["scale_factor"] is None
    assert len(result["regions"]) == 1
    assert result["regions"][0]["area"] is None
    assert Decimal(geometry_area(result["regions"][0]["points"], "0.001")) == Decimal("12")
    text = " ".join(result["warnings"])
    assert "XREF" in text and "弧段" in text and "开放" in text


def test_dwg_is_explicitly_unsupported(tmp_path):
    path = tmp_path / "synthetic.dwg"
    path.write_bytes(b"synthetic-not-a-real-dwg")
    result = parse_drawing(path)
    assert result["unsupported"]
    assert not result["regions"] and result["scale_factor"] is None


def test_classic_polyline_and_non_xy_plane_are_not_confused(tmp_path):
    import ezdxf
    doc = ezdxf.new("R2010")
    doc.header["$INSUNITS"] = 6
    ms = doc.modelspace()
    ms.add_polyline2d([(0, 0), (4, 0), (4, 3), (0, 3)], close=True)
    ms.add_polyline2d([(0, 0), (4, 0), (4, 3), (0, 3)], close=True, dxfattribs={"extrusion": (0, 1, 0)})
    path = tmp_path / "synthetic-classic.dxf"
    doc.saveas(path)
    result = parse_drawing(path)
    assert len(result["regions"]) == 1
    assert "非二维XY" in " ".join(result["warnings"])
    assert Decimal(geometry_area(result["regions"][0]["points"], "1")) == Decimal("12")


def test_adjacent_backtracking_edges_are_rejected():
    with pytest.raises(ValueError):
        geometry_area([[0, 0], [2, 0], [-1, 0], [-1, 2], [0, 2], [0, 0]], "1")
    with pytest.raises(ValueError):
        geometry_area([[0, 0], [2, 0], [2, 2], [-1, 2], [-1, 0], [0, 0]], "1e-1000000")


def test_page_errors_and_corrupt_pdf(tmp_path):
    with pytest.raises(ValueError):
        render_pdf_page(FIXTURES / "synthetic-vectors.pdf", page=3)
    with pytest.raises(ValueError):
        render_pdf_page(FIXTURES / "synthetic-vectors.pdf", page=0)
    path = tmp_path / "corrupt.pdf"
    path.write_bytes(b"synthetic invalid PDF")
    with pytest.raises(ValueError):
        parse_drawing(path)


def test_survey_decimal_area_after_translation():
    x, y = Decimal("1000000000.000001"), Decimal("-999999999.999999")
    points = [[x, y], [x+4, y], [x+4, y+3], [x, y+3], [x, y]]
    assert Decimal(geometry_area(points, "1")) == 12
