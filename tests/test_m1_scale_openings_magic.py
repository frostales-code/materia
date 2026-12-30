"""Checkpoint 1 tests: Pre-cycle unit inference, manual unit override, semantic openings, and <80ms magic wand."""
from __future__ import annotations

from decimal import Decimal
import io
import os
from pathlib import Path
import time

import ezdxf
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw
import pytest


from server.app import create_app
from test_stage22_projects_and_jobs import quick


def _make_blank(tmp_path: Path):
    client = TestClient(create_app(tmp_path))
    _, data = quick(client)
    return client, data["study"]["id"], data["study"]["revision"]


def _unitless_mm_dxf_bytes() -> bytes:
    """Create a unitless DXF (INSUNITS=0) in mm with two rooms separated by 200mm double walls, 900mm doorway gap + door arcs, and window."""
    doc = ezdxf.new("R2010")
    doc.header["$INSUNITS"] = 0
    msp = doc.modelspace()
    # Room 1 (4000 x 3000 mm) with a 900mm doorway opening on bottom edge [1500..2400]
    msp.add_line((0, 0), (1500, 0), dxfattribs={"layer": "A-WALL"})
    msp.add_line((2400, 0), (4000, 0), dxfattribs={"layer": "A-WALL"})
    msp.add_line((4000, 0), (4000, 3000), dxfattribs={"layer": "A-WALL"})
    msp.add_line((4000, 3000), (0, 3000), dxfattribs={"layer": "A-WALL"})
    msp.add_line((0, 3000), (0, 0), dxfattribs={"layer": "A-WALL"})
    # Room 2 (3000 x 3000 mm) offset by 200mm partition wall thickness (x=4200..7200)
    msp.add_line((4200, 0), (7200, 0), dxfattribs={"layer": "A-WALL"})
    msp.add_line((7200, 0), (7200, 3000), dxfattribs={"layer": "A-WALL"})
    msp.add_line((7200, 3000), (4200, 3000), dxfattribs={"layer": "A-WALL"})
    msp.add_line((4200, 3000), (4200, 0), dxfattribs={"layer": "A-WALL"})
    # Second parallel wall pair (200mm top exterior wall stub)
    msp.add_line((0, 3200), (4000, 3200), dxfattribs={"layer": "A-WALL"})
    msp.add_line((4200, 3200), (7200, 3200), dxfattribs={"layer": "A-WALL"})
    # Two 900mm door swing arcs on A-DOOR layer (skipped as room noise, harvested as semantic openings)
    msp.add_arc((1500, 0), radius=900, start_angle=0, end_angle=90, dxfattribs={"layer": "A-DOOR"})
    msp.add_arc((4000, 1200), radius=850, start_angle=90, end_angle=180, dxfattribs={"layer": "A-DOOR"})
    # Window lines on A-WINDOW layer (1500mm wide)
    msp.add_lwpolyline([(1200, 3000), (2700, 3000), (2700, 3200), (1200, 3200)], close=True, dxfattribs={"layer": "A-WINDOW"})
    buf = io.StringIO()
    doc.write(buf)
    return buf.getvalue().encode("utf-8")


def _unitless_inch_dxf_bytes() -> bytes:
    """Create a unitless DXF (INSUNITS=0) in inches with 6" double partition walls and 36" door swings."""
    doc = ezdxf.new("R2010")
    doc.header["$INSUNITS"] = 0
    msp = doc.modelspace()
    # Room 1: 160" x 120" with 36" doorway gap
    msp.add_line((0, 0), (60, 0), dxfattribs={"layer": "WALL"})
    msp.add_line((96, 0), (160, 0), dxfattribs={"layer": "WALL"})
    msp.add_line((160, 0), (160, 120), dxfattribs={"layer": "WALL"})
    msp.add_line((160, 120), (0, 120), dxfattribs={"layer": "WALL"})
    msp.add_line((0, 120), (0, 0), dxfattribs={"layer": "WALL"})
    # Room 2 offset by 6" partition wall (x=166..286)
    msp.add_line((166, 0), (286, 0), dxfattribs={"layer": "WALL"})
    msp.add_line((286, 0), (286, 120), dxfattribs={"layer": "WALL"})
    msp.add_line((286, 120), (166, 120), dxfattribs={"layer": "WALL"})
    msp.add_line((166, 120), (166, 0), dxfattribs={"layer": "WALL"})
    msp.add_line((0, 126), (160, 126), dxfattribs={"layer": "WALL"})
    msp.add_line((166, 126), (286, 126), dxfattribs={"layer": "WALL"})
    msp.add_arc((60, 0), radius=36, start_angle=0, end_angle=90, dxfattribs={"layer": "DOOR"})
    msp.add_arc((160, 40), radius=32, start_angle=90, end_angle=180, dxfattribs={"layer": "DOOR"})
    buf = io.StringIO()
    doc.write(buf)
    return buf.getvalue().encode("utf-8")


def _raster_two_room_png_bytes(with_leak: bool = False) -> bytes:
    """Create a crisp 800x600 architectural floorplan PNG with 2 rooms; optional open leak on room 2."""
    im = Image.new("RGB", (800, 600), (255, 255, 255))
    d = ImageDraw.Draw(im)
    # Outer rectangle wall (thick 8px black wall)
    d.rectangle((80, 80, 720, 520), outline=(20, 20, 20), width=8)
    # Dividing wall at x=400
    d.line((400, 80, 400, 520), fill=(20, 20, 20), width=8)
    if with_leak:
        # Cut a 40px wide opening in right outer wall so room 2 leaks to image border
        d.line((720, 260, 720, 310), fill=(255, 255, 255), width=16)
    buf = io.BytesIO()
    im.save(buf, format="PNG")
    return buf.getvalue()


def test_pre_cycle_unit_inference_and_manual_override(tmp_path: Path):
    client, sid, rev = _make_blank(tmp_path)

    # 1. Upload unitless mm DXF -> pre-cycle inference should detect mm & bridge the 900mm doorway!
    up = client.post(
        f"/api/poc/studies/{sid}/drawing?workspace=local",
        data={"expected_revision": str(rev)},
        files={"file": ("unitless-mm.dxf", _unitless_mm_dxf_bytes(), "application/dxf")},
    )
    assert up.status_code == 200, up.text
    rev = up.json()["study"]["revision"]

    prev = client.post(
        f"/api/poc/studies/{sid}/drawing/extract-contours?workspace=local",
        json={"expected_revision": rev, "adopt": False, "bridge_openings": True},
    )
    assert prev.status_code == 200, prev.text
    body = prev.json()
    report = body["report"]
    assert report["inferredUnit"] == "mm"
    assert report["suggestedScaleFactor"] == "0.001"
    # Billing scale MUST stay unconfirmed until user confirms!
    assert report["scaleConfirmed"] is False
    assert len(report["unitCandidates"]) == 5
    # Doorway bridging worked BEFORE manual calibration, yielding both rooms (4000x3000 + 3000x3000)
    assert len(body["contours"]) == 2
    # Semantic openings were harvested without polluting floor contours
    openings = body["openings"]
    assert any(o["kind"] == "door" for o in openings)
    assert any(o["kind"] == "window" for o in openings)

    # 2. Manual unit_override to cm recalculates doorGap (900cm = 9m > 1.2m so Room 1 stays open) and Room 2 previewAreaM2 = 900 m²
    # Billing areaM2 MUST stay None until explicitly confirmed!
    prev_cm = client.post(
        f"/api/poc/studies/{sid}/drawing/extract-contours?workspace=local",
        json={"expected_revision": rev, "adopt": False, "unit_override": "cm"},
    )
    assert prev_cm.status_code == 200, prev_cm.text
    body_cm = prev_cm.json()
    assert body_cm["report"]["activeUnit"] == "cm"
    assert body_cm["report"]["scaleConfirmed"] is False
    assert body_cm["report"]["suggestedScaleFactor"] == "0.01"
    assert all(c["areaM2"] is None for c in body_cm["contours"])
    assert any(c["previewAreaM2"] == pytest.approx(900.0, abs=1.0) for c in body_cm["contours"])

    # 2b. P0-01: Adopting unitless DXF with unit_override="cm" WITHOUT confirmed_scale MUST NOT become billable!
    adopt_unconfirmed = client.post(
        f"/api/poc/studies/{sid}/drawing/extract-contours?workspace=local",
        json={"expected_revision": rev, "adopt": True, "unit_override": "cm"},
    )
    assert adopt_unconfirmed.status_code == 200, adopt_unconfirmed.text
    assert adopt_unconfirmed.json()["study"]["scale_factor"] is None
    rev = adopt_unconfirmed.json()["study"]["revision"]

    # 2c. P1-04: Exact door arc projection onto wall (900mm door starting at 1.500m -> offsetM == "1.5")
    from server import cad_openings
    walls_mock = [{"id": "w1", "a": [0.0, 0.0], "b": [4000.0, 0.0], "thicknessM": "0.2"}]
    raw_door = [{
        "id": "op-d1", "kind": "door",
        "center": [1725.0, 225.0], "hinge": [1500.0, 0.0],
        "endpoints": [[2400.0, 0.0], [1500.0, 900.0]],
        "widthM": "0.9", "sillM": "0", "headM": "2.1",
        "interruptsSkirting": True, "source": "cad_arc", "confidence": 0.9, "layer": "DOOR",
    }]
    proj = cad_openings.project_openings_to_walls(raw_door, walls_mock, scale_factor=0.001)
    assert len(proj) == 1
    assert Decimal(proj[0]["offsetM"]) == Decimal("1.5")

    # 3. Apply explicit manual unit via /drawing/apply-unit -> persists confirmed scale!
    applied = client.post(
        f"/api/poc/studies/{sid}/drawing/apply-unit?workspace=local",
        json={"expected_revision": rev, "unit": "mm"},
    )
    assert applied.status_code == 200, applied.text
    applied_data = applied.json()
    assert applied_data["study"]["scale_factor"] == "0.001"
    assert applied_data["study"]["floorplan"]["cleanup_report"]["scaleConfirmed"] is True
    rev = applied_data["study"]["revision"]

    # 3b. P1-01: Existing mm calibration does not clobber manual unit_override="cm" preview; scaleConfirmed becomes False so UI can reconfirm
    recheck_cm = client.post(
        f"/api/poc/studies/{sid}/drawing/extract-contours?workspace=local",
        json={"expected_revision": rev, "adopt": False, "unit_override": "cm"},
    )
    assert recheck_cm.status_code == 200, recheck_cm.text
    assert recheck_cm.json()["report"]["suggestedScaleFactor"] == "0.01"
    assert recheck_cm.json()["report"]["scaleConfirmed"] is False


def test_unitless_inch_dxf_pre_inference(tmp_path: Path):
    client, sid, rev = _make_blank(tmp_path)

    up = client.post(
        f"/api/poc/studies/{sid}/drawing?workspace=local",
        data={"expected_revision": str(rev)},
        files={"file": ("unitless-inch.dxf", _unitless_inch_dxf_bytes(), "application/dxf")},
    )
    assert up.status_code == 200, up.text
    rev = up.json()["study"]["revision"]

    prev = client.post(
        f"/api/poc/studies/{sid}/drawing/extract-contours?workspace=local",
        json={"expected_revision": rev, "adopt": False, "bridge_openings": True},
    )
    assert prev.status_code == 200, prev.text
    report = prev.json()["report"]
    assert report["inferredUnit"] == "inch"
    assert report["suggestedScaleFactor"] == "0.0254"
    assert report["scaleConfirmed"] is False
    assert len(prev.json()["contours"]) >= 1


def test_magic_wand_pick_room_latency_and_manual_seal(tmp_path: Path):
    client, sid, rev = _make_blank(tmp_path)

    # Upload 2-room PNG where right room has an exterior leak
    up = client.post(
        f"/api/poc/studies/{sid}/drawing?workspace=local",
        data={"expected_revision": str(rev)},
        files={"file": ("two-rooms.png", _raster_two_room_png_bytes(with_leak=True), "image/png")},
    )
    assert up.status_code == 200, up.text
    rev = up.json()["study"]["revision"]

    # 1. Cold pick on closed left room (240, 300)
    r1 = client.post(
        f"/api/poc/studies/{sid}/drawing/pick-room?workspace=local",
        json={"expected_revision": rev, "point": [240.0, 300.0], "strength": "normal"},
    )
    assert r1.status_code == 200, r1.text
    d1 = r1.json()
    assert d1["requires_review"] is False
    assert d1["touches_border"] is False
    assert 4 <= d1["vertex_count"] <= 16
    assert d1["area_raw"] == pytest.approx(312 * 432, rel=0.12)

    # 2. Hot pick latency must stay well below 80ms!
    t0 = time.perf_counter()
    r_hot = client.post(
        f"/api/poc/studies/{sid}/drawing/pick-room?workspace=local",
        json={"expected_revision": rev, "point": [250.0, 290.0], "strength": "normal"},
    )
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    assert r_hot.status_code == 200
    assert r_hot.json()["elapsed_ms"] < 80.0
    assert elapsed_ms < 250.0

    # 3. Pick leaking right room (560, 300) WITHOUT seal -> flags border leak & requires_review!
    r_leak = client.post(
        f"/api/poc/studies/{sid}/drawing/pick-room?workspace=local",
        json={"expected_revision": rev, "point": [560.0, 300.0], "strength": "normal"},
    )
    assert r_leak.status_code == 200
    assert r_leak.json()["touches_border"] is True
    assert r_leak.json()["requires_review"] is True

    # 4. Same click WITH 1 manual seal line across the exterior gap -> clean closed room!
    r_sealed = client.post(
        f"/api/poc/studies/{sid}/drawing/pick-room?workspace=local",
        json={
            "expected_revision": rev,
            "point": [560.0, 300.0],
            "strength": "normal",
            "manual_seals": [[[720.0, 250.0], [720.0, 320.0]]],
        },
    )
    assert r_sealed.status_code == 200, r_sealed.text
    d_sealed = r_sealed.json()
    assert d_sealed["touches_border"] is False
    assert d_sealed["requires_review"] is False
    assert d_sealed["area_raw"] == pytest.approx(312 * 432, rel=0.12)

    # 5. Batch auto-rooms detects the closed left room automatically
    auto = client.post(
        f"/api/poc/studies/{sid}/drawing/auto-rooms?workspace=local",
        json={"expected_revision": rev, "strength": "normal"},
    )
    assert auto.status_code == 200
    assert auto.json()["count"] >= 1

    # 5b. P0-05: Passing the already-detected room in draft_zones skips duplicate rooms cleanly!
    first_pts = auto.json()["rooms"][0]["points"]
    auto_dedup = client.post(
        f"/api/poc/studies/{sid}/drawing/auto-rooms?workspace=local",
        json={"expected_revision": rev, "strength": "normal", "draft_zones": [first_pts]},
    )
    assert auto_dedup.status_code == 200
    assert auto_dedup.json()["count"] == 0

    # 6. P1-02: 1024x1024 4-room plan warm pick-room median latency MUST stay < 80ms
    big = Image.new("RGB", (1024, 1024), (255, 255, 255))
    bd = ImageDraw.Draw(big)
    bd.rectangle([40, 40, 984, 984], outline=(10, 10, 10), width=12)
    bd.line([(512, 40), (512, 984)], fill=(10, 10, 10), width=12)
    bd.line([(40, 512), (984, 512)], fill=(10, 10, 10), width=12)
    big_buf = io.BytesIO()
    big.save(big_buf, format="PNG")
    up_big = client.post(
        f"/api/poc/studies/{sid}/drawing?workspace=local",
        data={"expected_revision": str(rev)},
        files={"file": ("big-1024.png", big_buf.getvalue(), "image/png")},
    )
    assert up_big.status_code == 200, up_big.text
    rev = up_big.json()["study"]["revision"]
    latencies = []
    for pt in ([260.0, 260.0], [760.0, 260.0], [260.0, 760.0], [760.0, 760.0], [280.0, 280.0], [740.0, 740.0]):
        res_p = client.post(
            f"/api/poc/studies/{sid}/drawing/pick-room?workspace=local",
            json={"expected_revision": rev, "point": pt, "strength": "normal"},
        )
        assert res_p.status_code == 200, res_p.text
        latencies.append(res_p.json()["elapsed_ms"])
    latencies.sort()
    median_ms = latencies[len(latencies) // 2]
    assert median_ms < 80.0, f"1024x1024 warm pick median {median_ms}ms exceeded 80ms SLA"


def test_magic_wand_overlap_and_nested_room_guardrails(tmp_path: Path):
    client, sid, rev = _make_blank(tmp_path)

    # Draw outer room (60..740 x 60..540) with a completely nested inner room (240..560 x 180..420)
    img = Image.new("RGB", (800, 600), (255, 255, 255))
    d = ImageDraw.Draw(img)
    d.rectangle([60, 60, 740, 540], outline=(10, 10, 10), width=10)
    d.rectangle([240, 180, 560, 420], outline=(10, 10, 10), width=10)
    buf = io.BytesIO()
    img.save(buf, format="PNG")

    up = client.post(
        f"/api/poc/studies/{sid}/drawing?workspace=local",
        data={"expected_revision": str(rev)},
        files={"file": ("nested.png", buf.getvalue(), "image/png")},
    )
    assert up.status_code == 200, up.text
    rev = up.json()["study"]["revision"]

    # 1. Batch auto-rooms MUST NOT adopt both the solid outer polygon and the nested inner room (no double billing)
    auto = client.post(
        f"/api/poc/studies/{sid}/drawing/auto-rooms?workspace=local",
        json={"expected_revision": rev, "strength": "normal"},
    )
    assert auto.status_code == 200, auto.text
    assert auto.json()["count"] == 1

    # 2. Single pick inside the inner room when outer room is already in draft_zones flags overlap review
    outer_poly = [[65.0, 65.0], [735.0, 65.0], [735.0, 535.0], [65.0, 535.0]]
    r_inner = client.post(
        f"/api/poc/studies/{sid}/drawing/pick-room?workspace=local",
        json={
            "expected_revision": rev,
            "point": [400.0, 300.0],
            "strength": "normal",
            "draft_zones": [outer_poly],
        },
    )
    assert r_inner.status_code == 200, r_inner.text
    d_inner = r_inner.json()
    assert d_inner["requires_review"] is True
    assert any("重叠" in w for w in d_inner["warnings"])


def test_r3_unchecked_unit_override_clears_billing_and_apply_unit_rescales_cad_openings(tmp_path: Path):
    client, sid, rev = _make_blank(tmp_path)
    up = client.post(
        f"/api/poc/studies/{sid}/drawing?workspace=local",
        data={"expected_revision": str(rev)},
        files={"file": ("multi.dxf", _unitless_mm_dxf_bytes(), "application/dxf")},
    )
    assert up.status_code == 200, up.text
    rev = up.json()["study"]["revision"]

    # 1. Confirm mm & adopt contours + CAD openings -> billed at mm (0.001)
    adopt_mm = client.post(
        f"/api/poc/studies/{sid}/drawing/extract-contours?workspace=local",
        json={"expected_revision": rev, "adopt": True, "bridge_openings": True, "unit_override": "mm", "confirmed_scale": "0.001", "adopt_openings": True},
    )
    assert adopt_mm.status_code == 200, adopt_mm.text
    d_mm = adopt_mm.json()
    assert d_mm["cleanup_report"]["scaleConfirmed"] is True
    assert Decimal(str(d_mm["study"]["scale_factor"])) == Decimal("0.001")
    rev = d_mm["study"]["revision"]

    # 2. Switch unit_override to cm and adopt WITHOUT confirming scale -> MUST clear billing scale (no stale mm billing!)
    adopt_unconfirmed_cm = client.post(
        f"/api/poc/studies/{sid}/drawing/extract-contours?workspace=local",
        json={"expected_revision": rev, "adopt": True, "bridge_openings": True, "unit_override": "cm", "confirm_replace": True},
    )
    assert adopt_unconfirmed_cm.status_code == 200, adopt_unconfirmed_cm.text
    d_uc = adopt_unconfirmed_cm.json()
    assert d_uc["cleanup_report"]["scaleConfirmed"] is False
    assert d_uc["study"]["scale_factor"] is None
    for z in d_uc["replacement"]["board"]["zones"]:
        assert z["quantity"] is None
    rev = d_uc["study"]["revision"]

    # 3. Apply mm, confirm CAD opening, then switch unit mm -> cm via apply-unit -> CAD opening rescales 10x & resets to proposed!
    ap_mm = client.post(
        f"/api/poc/studies/{sid}/drawing/apply-unit?workspace=local",
        json={"expected_revision": rev, "unit": "mm"},
    )
    assert ap_mm.status_code == 200, ap_mm.text
    study_mm = ap_mm.json()["study"]
    rev = study_mm["revision"]
    s3d_mm = study_mm["changes"]["canvas"]["spatial3d"]
    assert s3d_mm and s3d_mm["walls"]
    w0 = s3d_mm["walls"][0]
    s3d_mm["openings"] = [{
        "id": "op-cad-1", "wallId": w0["id"], "kind": "door",
        "offsetM": "1.2", "widthM": "0.85", "sillM": "0", "headM": "2.1",
        "source": "cad_arc", "confidence": 0.9, "status": "confirmed",
        "heightSource": "default", "interruptsSkirting": True, "evidenceIds": [],
    }]
    patch_op = client.patch(
        f"/api/poc/studies/{sid}?workspace=local",
        json={"expected_revision": rev, "changes": study_mm["changes"]},
    )
    assert patch_op.status_code == 200, patch_op.text
    rev = patch_op.json()["study"]["revision"]

    ap_cm = client.post(
        f"/api/poc/studies/{sid}/drawing/apply-unit?workspace=local",
        json={"expected_revision": rev, "unit": "cm"},
    )
    assert ap_cm.status_code == 200, ap_cm.text
    ops_cm = ap_cm.json()["study"]["changes"]["canvas"]["spatial3d"]["openings"]
    assert len(ops_cm) == 1
    assert Decimal(ops_cm[0]["offsetM"]) == Decimal("12")
    assert Decimal(ops_cm[0]["widthM"]) == Decimal("8.5")
    assert ops_cm[0]["status"] == "proposed"

    # 4. R4 P1: Provisional-scale adoption (unchecked mm) -> confirm CAD opening -> apply-unit cm rescales & resets to proposed!
    client2, sid2, rev2 = _make_blank(tmp_path / "provisional")
    up2 = client2.post(
        f"/api/poc/studies/{sid2}/drawing?workspace=local",
        data={"expected_revision": str(rev2)},
        files={"file": ("prov.dxf", _unitless_mm_dxf_bytes(), "application/dxf")},
    )
    assert up2.status_code == 200, up2.text
    rev2 = up2.json()["study"]["revision"]
    adopt_prov = client2.post(
        f"/api/poc/studies/{sid2}/drawing/extract-contours?workspace=local",
        json={"expected_revision": rev2, "adopt": True, "bridge_openings": True, "unit_override": "mm"},
    )
    assert adopt_prov.status_code == 200, adopt_prov.text
    st2 = adopt_prov.json()["study"]
    assert st2["scale_factor"] is None
    s3d2 = st2["changes"]["canvas"]["spatial3d"]
    w2 = s3d2["walls"][0]
    s3d2["openings"] = [{
        "id": "op-prov-cad", "wallId": w2["id"], "kind": "door",
        "offsetM": "1.5", "widthM": "0.9", "sillM": "0", "headM": "2.1",
        "source": "cad_arc", "confidence": 0.9, "status": "confirmed",
        "heightSource": "default", "interruptsSkirting": True, "evidenceIds": [],
    }]
    p2 = client2.patch(
        f"/api/poc/studies/{sid2}?workspace=local",
        json={"expected_revision": st2["revision"], "changes": st2["changes"]},
    )
    assert p2.status_code == 200, p2.text
    ap2_cm = client2.post(
        f"/api/poc/studies/{sid2}/drawing/apply-unit?workspace=local",
        json={"expected_revision": p2.json()["study"]["revision"], "unit": "cm"},
    )
    assert ap2_cm.status_code == 200, ap2_cm.text
    ops2 = ap2_cm.json()["study"]["changes"]["canvas"]["spatial3d"]["openings"]
    assert len(ops2) == 1
    assert Decimal(ops2[0]["offsetM"]) == Decimal("15")
    assert Decimal(ops2[0]["widthM"]) == Decimal("9")
    assert ops2[0]["status"] == "proposed"


def test_apply_unit_atomically_persists_unsaved_draft_rooms(tmp_path: Path):
    """POST /drawing/apply-unit accepts unsaved draft changes (e.g. right after Magic Wand room pick) in 1 round-trip."""
    client, sid, rev = _make_blank(tmp_path)
    path = f"/api/poc/studies/{sid}"
    up = client.post(
        f"{path}/drawing?workspace=local",
        data={"expected_revision": str(rev)},
        files={"file": ("unitless-mm.dxf", _unitless_mm_dxf_bytes(), "application/dxf")},
    )
    assert up.status_code == 200, up.text
    study = up.json()["study"]
    plan_id = study["floorplan"]["id"]
    default_mat = next(iter(study["selections"].keys()))

    # Construct unsaved draft canvas with 2 picked rooms (never PATCHed yet!)
    draft_zones = [
        {"id": "z-draft-1", "name": "客厅", "drawing_id": plan_id, "drawing_revision": 1, "page": 1,
         "points": [[0.0, 0.0], [4000.0, 0.0], [4000.0, 3000.0], [0.0, 3000.0], [0.0, 0.0]]},
        {"id": "z-draft-2", "name": "书房", "drawing_id": plan_id, "drawing_revision": 1, "page": 1,
         "points": [[4000.0, 0.0], [7000.0, 0.0], [7000.0, 3000.0], [4000.0, 3000.0], [4000.0, 0.0]]},
    ]
    draft_changes = {
        **study["changes"],
        "selected_zone": "z-draft-1",
        "assignments": {"z-draft-1": default_mat, "z-draft-2": default_mat},
        "measurements": {
            "z-draft-1": {"quantity": None, "confirmed": False, "note": "待校准"},
            "z-draft-2": {"quantity": None, "confirmed": False, "note": "待校准"},
        },
        "canvas": {"zones": draft_zones, "calibration": None, "constraints": [], "spatial3d": None},
    }

    applied = client.post(
        f"{path}/drawing/apply-unit?workspace=local",
        json={"expected_revision": study["revision"], "unit": "mm", "changes": draft_changes},
    )
    assert applied.status_code == 200, applied.text
    saved = applied.json()["study"]
    assert saved["revision"] == study["revision"] + 1
    assert saved["scale_factor"] == "0.001"
    meas = saved["changes"]["measurements"]
    assert Decimal(meas["z-draft-1"]["quantity"]) == Decimal("12")
    assert Decimal(meas["z-draft-2"]["quantity"]) == Decimal("9")
    assert meas["z-draft-1"]["confirmed"] is True and meas["z-draft-2"]["confirmed"] is True
