"""Checkpoint 2 tests: Spatial3D shared-wall topology, structured door/window takeoff, and cross-room pooling."""
from __future__ import annotations

from decimal import Decimal
import io

from fastapi.testclient import TestClient
from PIL import Image
import pytest

from server import poc_spatial, spatial_3d
from server.app import create_app
from test_stage22_projects_and_jobs import quick


def test_shared_wall_topology_deduplicates_adjacent_rooms():
    zones = [
        {
            "id": "z-living",
            "name": "客厅",
            "drawing_id": "d1",
            "drawing_revision": 1,
            "page": 1,
            "points": [[0.0, 0.0], [4000.0, 0.0], [4000.0, 3000.0], [0.0, 3000.0], [0.0, 0.0]],
        },
        {
            "id": "z-study",
            "name": "书房",
            "drawing_id": "d1",
            "drawing_revision": 1,
            "page": 1,
            "points": [[4200.0, 0.0], [7200.0, 0.0], [7200.0, 3000.0], [4200.0, 3000.0], [4200.0, 0.0]],
        },
    ]
    topo = spatial_3d.build_spatial_topology(zones, scale_factor=0.001, drawing_id="d1")
    # 8 edges total minus 1 shared partition wall = 7 physical walls!
    assert len(topo["walls"]) == 7
    shared = [w for w in topo["walls"] if len(w["faces"]) == 2]
    assert len(shared) == 1
    assert Decimal(shared[0]["thicknessM"]) == Decimal("0.2")
    assert shared[0]["thicknessSource"] == "measured"


def test_structured_opening_takeoff_wall_and_skirting_exact_decimal():
    # 4m x 3m room, H=2.8m, perimeter = 14m, gross wall = 39.20 m²
    # 1 door 0.9m x 2.1m (sill=0, interruptsSkirting=True) -> 1.89 m²
    # 1 window 1.2m x 1.5m (sill=0.9, head=2.4, interruptsSkirting=False) -> 1.80 m²
    # Total opening deduction = 3.69 m² -> net wall = 35.51 m², skirting = 14.00 - 0.90 = 13.10 m!
    zone = {
        "id": "z1",
        "name": "客厅",
        "points": [[0.0, 0.0], [4000.0, 0.0], [4000.0, 3000.0], [0.0, 3000.0], [0.0, 0.0]],
        "waste_rate": "0.05",
    }
    topo = spatial_3d.build_spatial_topology([zone], scale_factor=0.001, drawing_id="d1")
    topo["rooms"]["z1"]["openingMode"] = "structured"
    w_bottom = topo["walls"][0]["id"]
    w_top = topo["walls"][2]["id"]
    topo["openings"] = [
        {
            "id": "op-door-1",
            "wallId": w_bottom,
            "kind": "door",
            "offsetM": "1.2",
            "widthM": "0.9",
            "sillM": "0",
            "headM": "2.1",
            "source": "manual",
            "confidence": 1.0,
            "status": "confirmed",
            "heightSource": "manual",
            "interruptsSkirting": True,
            "evidenceIds": [],
        },
        {
            "id": "op-win-1",
            "wallId": w_top,
            "kind": "window",
            "offsetM": "1.0",
            "widthM": "1.2",
            "sillM": "0.9",
            "headM": "2.4",
            "source": "manual",
            "confidence": 1.0,
            "status": "confirmed",
            "heightSource": "manual",
            "interruptsSkirting": False,
            "evidenceIds": [],
        },
    ]

    catalog = poc_spatial.catalog()
    wall_id = next(w["id"] for w in catalog["wall"] if w["id"] != "wall-none")
    detail_id = next(d["id"] for d in catalog["details"] if d["category"] == "wall_floor")
    changes = {
        "measurements": {"z1": {"quantity": "12", "confirmed": True}},
        "assignments": {"z1": "tile-a"},
        "budget": None,
        "spatial_config": {
            "walls": {"z1": {"enabled": True, "materialId": wall_id, "heightM": "2.8", "openingDeductionM2": "2.1", "detailId": detail_id}},
            "splices": {},
            "ceilings": {},
            "labor": {"enabled": False, "rates": {"floor": "0", "wall": "0", "ceiling": "0", "detail": "0"}},
        },
        "canvas": {"zones": [zone], "calibration": None, "constraints": [], "spatial3d": topo},
    }
    inputs = {
        "catalog": catalog,
        "scales": {"z1": "0.001"},
        "floorRules": {"tile-a": {"id": "tile-a", "name": "瓷砖 A", "pack": "1.44", "packUnit": "箱", "unitPrice": "100", "priceUnit": "m2", "priceTier": "formal"}},
    }
    res = poc_spatial.calculate(changes, [zone], inputs)
    assert res["rooms"]["z1"]["perimeter"] == "14"
    assert res["rooms"]["z1"]["wall"] == "35.51"
    assert res["rooms"]["z1"]["skirting"] == "13.1"

    # Legacy mode uses openingDeductionM2=2.1 -> wall=37.1, skirting=13.1 (2.1*3/7=0.9)
    topo["rooms"]["z1"]["openingMode"] = "legacy"
    res_legacy = poc_spatial.calculate(changes, [zone], inputs)
    assert res_legacy["rooms"]["z1"]["wall"] == "37.1"


def test_cross_room_pooling_aha_delta_and_aspect_reference(tmp_path):
    # Verify 12m² + 7m², 1.44 m²/box, 5% waste:
    # Same tile A @ ¥144/box (¥100/m²) -> ceil(19*1.05/1.44) = 14 boxes -> ¥2016
    # Split B in study @ ¥129/box -> 9*144 + 6*129 = 1296 + 774 = ¥2070 (+¥54!)
    zones = [
        {"id": "living", "name": "客厅", "waste_rate": "0.05"},
        {"id": "study", "name": "书房", "waste_rate": "0.05"},
    ]
    catalog = poc_spatial.catalog()
    base_cfg = {"walls": {}, "splices": {}, "ceilings": {}, "labor": {"enabled": False, "rates": {"floor": "0", "wall": "0", "ceiling": "0", "detail": "0"}}}
    inputs = {
        "catalog": catalog,
        "scales": {},
        "floorRules": {
            "tile-a": {"id": "tile-a", "name": "瓷砖 A", "pack": "1.44", "packUnit": "箱", "unitPrice": "144", "priceUnit": "pack", "priceTier": "formal"},
            "tile-b": {"id": "tile-b", "name": "瓷砖 B", "pack": "1.44", "packUnit": "箱", "unitPrice": "129", "priceUnit": "pack", "priceTier": "formal"},
        },
    }
    same = poc_spatial.calculate(
        {"measurements": {"living": {"quantity": "12", "confirmed": True}, "study": {"quantity": "7", "confirmed": True}},
         "assignments": {"living": "tile-a", "study": "tile-a"}, "budget": None, "spatial_config": base_cfg},
        zones, inputs,
    )
    split = poc_spatial.calculate(
        {"measurements": {"living": {"quantity": "12", "confirmed": True}, "study": {"quantity": "7", "confirmed": True}},
         "assignments": {"living": "tile-a", "study": "tile-b"}, "budget": None, "spatial_config": base_cfg},
        zones, inputs,
    )
    assert same["total"] == "2016.00"
    assert split["total"] == "2070.00"
    assert Decimal(split["total"]) - Decimal(same["total"]) == Decimal("54.00")

    # Verify intake preserves non-square reference PNG via /reference endpoint
    with TestClient(create_app(tmp_path)) as client:
        path, data = quick(client)
        buf = io.BytesIO()
        Image.new("RGB", (600, 150), (160, 120, 80)).save(buf, format="PNG")
        res = client.post(
            f"{path}/materials/intake?workspace=local",
            data={"surface": "floor", "cropped": "true"},
            files={"file": ("oak-plank.png", buf.getvalue(), "image/png")},
        )
        assert res.status_code == 200, res.text
        card = res.json()
        assert card["aspectRatio"] == pytest.approx(4.0, abs=0.05)
        ref_res = client.get(card["referenceImageUrl"])
        assert ref_res.status_code == 200
        ref_img = Image.open(io.BytesIO(ref_res.content))
        assert ref_img.width == 600 and ref_img.height == 150


def test_partial_shared_wall_only_deducts_facing_room_and_room_delete_prunes_topology(tmp_path: Path):
    """P0-06 & P1-06: Door on unshared portion of a 6m/2m wall deducts ONLY from Room A, and deleting Room B stays valid."""
    zones = [
        {"id": "room_a", "name": "Room A", "points": [[0.0, 0.0], [6000.0, 0.0], [6000.0, 3000.0], [0.0, 3000.0], [0.0, 0.0]]},
        {"id": "room_b", "name": "Room B", "points": [[0.0, 3000.0], [2000.0, 3000.0], [2000.0, 5000.0], [0.0, 5000.0], [0.0, 3000.0]]},
    ]
    topo = spatial_3d.build_spatial_topology(zones, 0.001, drawing_id="d1")
    shared = [w for w in topo["walls"] if len(w["faces"]) == 2]
    assert len(shared) == 1
    sw = shared[0]
    face_a = next(f for f in sw["faces"] if f["zoneId"] == "room_a")
    face_b = next(f for f in sw["faces"] if f["zoneId"] == "room_b")
    assert Decimal(face_a["endT"]) - Decimal(face_a["startT"]) == Decimal("1")
    assert Decimal(face_b["endT"]) - Decimal(face_b["startT"]) == pytest.approx(Decimal("0.333333"), abs=Decimal("0.0001"))

    # Place a 0.9x2.1m door at offset 4.0m (entirely inside Room A's [0,6], completely outside Room B's [0,2]!)
    topo["openings"].append({
        "id": "op-unshared", "wallId": sw["id"], "kind": "door",
        "offsetM": "4.0", "widthM": "0.9", "sillM": "0", "headM": "2.1",
        "source": "manual", "confidence": 1.0, "status": "confirmed",
        "heightSource": "default", "interruptsSkirting": True, "evidenceIds": [],
    })
    topo["rooms"]["room_a"]["openingMode"] = "structured"
    topo["rooms"]["room_b"]["openingMode"] = "structured"

    ded_a = spatial_3d.structured_opening_deductions(topo, "room_a", Decimal("2.8"), scale_m=Decimal("0.001"))
    ded_b = spatial_3d.structured_opening_deductions(topo, "room_b", Decimal("2.8"), scale_m=Decimal("0.001"))
    assert ded_a == (Decimal("1.89"), Decimal("0.9"))
    assert ded_b == (Decimal("0"), Decimal("0"))

    # P1-06: Deleting room_a (longer room) MUST drop the A-only door instead of shifting it onto room_b!
    sanitized_b = spatial_3d.sanitize_spatial3d_for_zones(topo, [zones[1]], {"room_b": Decimal("0.001")})
    assert sanitized_b is not None
    assert len(sanitized_b["openings"]) == 0
    spatial_3d.validate_spatial3d(sanitized_b, {"room_b": zones[1]}, {"room_b": 0.001})

    # Deleting room_b keeps room_a valid
    sanitized = spatial_3d.sanitize_spatial3d_for_zones(topo, [zones[0]], {"room_a": Decimal("0.001")})
    assert sanitized is not None
    assert "room_b" not in sanitized["rooms"]
    spatial_3d.validate_spatial3d(sanitized, {"room_a": zones[0]}, {"room_a": 0.001})


def test_r3_exact_decimal_face_intervals_clipping_split_and_validation():
    import pytest

    # 1. P0: 2x2m room sharing 6m and 6.5m wall with 0.9m door starting at 1.5m -> exact 0.5m deduction (7.5m skirting, 3 packs!)
    for shared_len_mm in (6000.0, 6500.0):
        zones = [
            {"id": "r_small", "name": "小房", "points": [[0.0, 0.0], [2000.0, 0.0], [2000.0, 2000.0], [0.0, 2000.0], [0.0, 0.0]]},
            {"id": "r_long", "name": "大房", "points": [[0.0, 2000.0], [shared_len_mm, 2000.0], [shared_len_mm, 5000.0], [0.0, 5000.0], [0.0, 2000.0]]},
        ]
        topo = spatial_3d.build_spatial_topology(zones, 0.001)
        sw = [w for w in topo["walls"] if len(w["faces"]) == 2][0]
        topo["rooms"]["r_small"]["openingMode"] = "structured"
        topo["openings"].append({
            "id": "op-straddle", "wallId": sw["id"], "kind": "door",
            "offsetM": "1.5", "widthM": "0.9", "sillM": "0", "headM": "2.1",
            "source": "manual", "confidence": 1.0, "status": "confirmed",
            "heightSource": "default", "interruptsSkirting": True, "evidenceIds": [],
        })
        area_ded, skirt_cut = spatial_3d.structured_opening_deductions(
            topo, "r_small", Decimal("2.8"), scale_m=Decimal("0.001"), canvas_zones=zones
        )
        assert skirt_cut == Decimal("0.5"), f"Expected exact 0.5 for {shared_len_mm}mm, got {skirt_cut}"
        assert Decimal("8") - skirt_cut == Decimal("7.5")
        assert area_ded == Decimal("1.05")

        # 2. P1: Deleting r_long clips 0.4m and 0.7m straddling doors to exact surviving physical overlap (never drops 0.4m or stretches 0.7m!)
        topo["openings"] = [
            {
                "id": "op-40cm", "wallId": sw["id"], "kind": "door",
                "offsetM": "1.6", "widthM": "0.9", "sillM": "0", "headM": "2.1",
                "source": "manual", "confidence": 1.0, "status": "confirmed",
                "heightSource": "default", "interruptsSkirting": True, "evidenceIds": [],
            },
            {
                "id": "op-70cm", "wallId": sw["id"], "kind": "door",
                "offsetM": "1.3", "widthM": "0.9", "sillM": "0", "headM": "2.1",
                "source": "manual", "confidence": 1.0, "status": "confirmed",
                "heightSource": "default", "interruptsSkirting": True, "evidenceIds": [],
            },
        ]
        clipped = spatial_3d.sanitize_spatial3d_for_zones(topo, [zones[0]], {"r_small": Decimal("0.001")})
        by_id = {o["id"]: o for o in clipped["openings"]}
        assert Decimal(by_id["op-40cm"]["widthM"]) == Decimal("0.4")
        assert Decimal(by_id["op-70cm"]["widthM"]) == Decimal("0.7")

    # 3. P1: Shared-wall split preserves B-only door when short room A moves away
    zones_ab = [
        {"id": "r_a", "name": "A", "points": [[0.0, 0.0], [2000.0, 0.0], [2000.0, 2000.0], [0.0, 2000.0], [0.0, 0.0]]},
        {"id": "r_b", "name": "B", "points": [[0.0, 2000.0], [6000.0, 2000.0], [6000.0, 5000.0], [0.0, 5000.0], [0.0, 2000.0]]},
    ]
    topo_ab = spatial_3d.build_spatial_topology(zones_ab, 0.001)
    sw_ab = [w for w in topo_ab["walls"] if len(w["faces"]) == 2][0]
    topo_ab["openings"].append({
        "id": "op-b-only", "wallId": sw_ab["id"], "kind": "door",
        "offsetM": "4.0", "widthM": "0.9", "sillM": "0", "headM": "2.1",
        "source": "manual", "confidence": 1.0, "status": "confirmed",
        "heightSource": "default", "interruptsSkirting": True, "evidenceIds": [],
    })
    # Move room A 1m north (y - 1000) so the shared wall splits into 2 separate walls
    zones_split = [
        {"id": "r_a", "name": "A", "points": [[0.0, -1000.0], [2000.0, -1000.0], [2000.0, 1000.0], [0.0, 1000.0], [0.0, -1000.0]]},
        zones_ab[1],
    ]
    topo_split = spatial_3d.build_spatial_topology(zones_split, 0.001, prev_spatial3d=topo_ab)
    assert len(topo_split["openings"]) == 1
    assert topo_split["openings"][0]["id"] == "op-b-only"
    assert Decimal(topo_split["openings"][0]["offsetM"]) == Decimal("4")
    assert Decimal(topo_split["openings"][0]["widthM"]) == Decimal("0.9")

    # 4. P2: Normalized interval out-of-range endT="1.5" rejected by both model and validator
    with pytest.raises(ValueError):
        spatial_3d.EdgeRef3D(zoneId="r_a", edgeIndex=0, startT="0", endT="1.5")
    bad_topo = dict(topo_ab)
    bad_w = dict(sw_ab)
    bad_w["faces"] = [{"zoneId": "r_a", "edgeIndex": 0, "startT": "0", "endT": "1.5"}]
    bad_topo["walls"] = [bad_w]
    with pytest.raises(ValueError):
        spatial_3d.validate_spatial3d(bad_topo, {z["id"]: z for z in zones_ab}, {"r_a": 0.001, "r_b": 0.001})

    # 5. R4 P0: 0.04m surviving intersection on room deletion MUST be preserved (never dropped at 5cm!)
    zones_4cm = [
        {"id": "r_small", "name": "小房", "points": [[0.0, 0.0], [2000.0, 0.0], [2000.0, 1770.0], [0.0, 1770.0], [0.0, 0.0]]},
        {"id": "r_long", "name": "大房", "points": [[0.0, 1770.0], [6000.0, 1770.0], [6000.0, 4770.0], [0.0, 4770.0], [0.0, 1770.0]]},
    ]
    topo_4cm = spatial_3d.build_spatial_topology(zones_4cm, 0.001)
    sw_4cm = [w for w in topo_4cm["walls"] if len(w["faces"]) == 2][0]
    topo_4cm["rooms"]["r_small"]["openingMode"] = "structured"
    topo_4cm["openings"].append({
        "id": "op-4cm", "wallId": sw_4cm["id"], "kind": "door",
        "offsetM": "1.96", "widthM": "0.9", "sillM": "0", "headM": "2.1",
        "source": "manual", "confidence": 1.0, "status": "confirmed",
        "heightSource": "default", "interruptsSkirting": True, "evidenceIds": [],
    })
    _, cut_before = spatial_3d.structured_opening_deductions(
        topo_4cm, "r_small", Decimal("2.8"), scale_m=Decimal("0.001"), canvas_zones=zones_4cm
    )
    san_4cm = spatial_3d.sanitize_spatial3d_for_zones(topo_4cm, [zones_4cm[0]], {"r_small": Decimal("0.001")})
    assert len(san_4cm["openings"]) == 1
    assert Decimal(san_4cm["openings"][0]["widthM"]) == Decimal("0.04")
    _, cut_after = spatial_3d.structured_opening_deductions(
        san_4cm, "r_small", Decimal("2.8"), scale_m=Decimal("0.001"), canvas_zones=[zones_4cm[0]]
    )
    assert cut_before == Decimal("0.04")
    assert cut_after == Decimal("0.04")

    # 6. R4 P1: Metre-unit coordinates (scale=1.0) moving room A by [+3m, -1m] does NOT duplicate B-only door!
    zones_m = [
        {"id": "r_a", "name": "A", "points": [[0.0, 0.0], [2.0, 0.0], [2.0, 2.0], [0.0, 2.0], [0.0, 0.0]]},
        {"id": "r_b", "name": "B", "points": [[0.0, 2.0], [6.0, 2.0], [6.0, 5.0], [0.0, 5.0], [0.0, 2.0]]},
    ]
    topo_m = spatial_3d.build_spatial_topology(zones_m, 1.0)
    sw_m = [w for w in topo_m["walls"] if len(w["faces"]) == 2][0]
    topo_m["openings"].append({
        "id": "op-b-m", "wallId": sw_m["id"], "kind": "door",
        "offsetM": "4.0", "widthM": "0.9", "sillM": "0", "headM": "2.1",
        "source": "manual", "confidence": 1.0, "status": "confirmed",
        "heightSource": "default", "interruptsSkirting": True, "evidenceIds": [],
    })
    zones_m_moved = [
        {"id": "r_a", "name": "A", "points": [[3.0, -1.0], [5.0, -1.0], [5.0, 1.0], [3.0, 1.0], [3.0, -1.0]]},
        zones_m[1],
    ]
    topo_m_split = spatial_3d.build_spatial_topology(zones_m_moved, 1.0, prev_spatial3d=topo_m)
    assert len(topo_m_split["openings"]) == 1
    assert topo_m_split["openings"][0]["id"] == "op-b-m"

    # 7. R5 P0: Exact Decimal clipping at 2.77m / 1000px (0.00277) preserves 0.03994m deduction (7.5m skirting, 3 packs, ¥510!)
    scale_r5 = Decimal("0.00277")
    zones_r5 = [
        {"id": "r_a", "name": "A", "points": [[0, 0], [722, 0], [722, 639], [0, 639], [0, 0]]},
        {"id": "r_b", "name": "B", "points": [[0, 639], [2166, 639], [2166, 1500], [0, 1500], [0, 639]]},
    ]
    topo_r5 = spatial_3d.build_spatial_topology(zones_r5, scale_r5)
    sw_r5 = [w for w in topo_r5["walls"] if len(w["faces"]) == 2][0]
    topo_r5["rooms"]["r_a"]["openingMode"] = "structured"
    topo_r5["openings"].append({
        "id": "op-r5", "wallId": sw_r5["id"], "kind": "door",
        "offsetM": "1.96", "widthM": "0.9", "sillM": "0", "headM": "2.1",
        "source": "manual", "confidence": 1.0, "status": "confirmed",
        "heightSource": "default", "interruptsSkirting": True, "evidenceIds": [],
    })
    _, cut_r5_before = spatial_3d.structured_opening_deductions(
        topo_r5, "r_a", Decimal("2.8"), scale_m=scale_r5, canvas_zones=zones_r5
    )
    san_r5 = spatial_3d.sanitize_spatial3d_for_zones(topo_r5, [zones_r5[0]], {"r_a": str(scale_r5)})
    assert len(san_r5["openings"]) == 1
    assert Decimal(san_r5["openings"][0]["widthM"]) == Decimal("0.03994")
    _, cut_r5_after = spatial_3d.structured_opening_deductions(
        san_r5, "r_a", Decimal("2.8"), scale_m=scale_r5, canvas_zones=[zones_r5[0]]
    )
    assert cut_r5_before == Decimal("0.03994")
    assert cut_r5_after == Decimal("0.03994")
    perim_a = Decimal(2 * (722 + 639)) * scale_r5
    assert perim_a - cut_r5_after == Decimal("7.5")


def test_bugfixes_recalibration_shrink_vertex_edit_staggered_wall_and_specimen_tier(tmp_path):
    """Regression coverage for Step 1 latent bugs: calibration shrink, vertex edits, staggered walls, and specimen tier."""
    # 1. Staggered adjacent rooms (0.8m overlap on two 2.0m walls = 40% < old 45%) MUST pair into 1 shared wall
    staggered = [
        {"id": "r1", "name": "R1", "points": [[0.0, 0.0], [2000.0, 0.0], [2000.0, 2000.0], [0.0, 2000.0], [0.0, 0.0]]},
        {"id": "r2", "name": "R2", "points": [[1200.0, 2000.0], [3200.0, 2000.0], [3200.0, 4000.0], [1200.0, 4000.0], [1200.0, 2000.0]]},
    ]
    topo_stagger = spatial_3d.build_spatial_topology(staggered, 0.001, drawing_id="d1")
    assert len(topo_stagger["walls"]) == 7
    assert len([w for w in topo_stagger["walls"] if len(w["faces"]) == 2]) == 1

    # Corner-touching rooms (0m overlap) MUST NOT merge
    corner_only = [
        {"id": "r1", "name": "R1", "points": [[0.0, 0.0], [2000.0, 0.0], [2000.0, 2000.0], [0.0, 2000.0], [0.0, 0.0]]},
        {"id": "r2", "name": "R2", "points": [[2000.0, 2000.0], [4000.0, 2000.0], [4000.0, 4000.0], [2000.0, 4000.0], [2000.0, 2000.0]]},
    ]
    topo_corner = spatial_3d.build_spatial_topology(corner_only, 0.001, drawing_id="d1")
    assert len(topo_corner["walls"]) == 8
    assert len([w for w in topo_corner["walls"] if len(w["faces"]) == 2]) == 0

    # 2. HTTP PATCH downward calibration shrink + polygon vertex edits (6->4 edges & 4m->2.5m) + specimen CSV tier/color!
    with TestClient(create_app(tmp_path)) as client:
        path, data = quick(client)
        study = data["study"]

        # (a) Specimen CSV import with '公开参考' and '参考估算' + '颜色' MUST stay priceTier == 'public' and keep hex color!
        csv_body = (
            "\ufeff材料名称,品牌,部位,种类,规格尺寸,厚度,单价(元/m²),报价类型,地区,含税口径,有效期,每箱面积(m²),包装单位,防火等级,防滑等级,吸声NRC,型号,颜色,备注\r\n"
            "暖灰哑光通体砖 600×600,样板库 · 试算参考,地面,哑光瓷砖,600×600 mm,9.5 mm,98,公开参考,上海,含税,2027-12-31,1.44,箱,A1,R10,,SP-FL-6060G,#B7B5AE,空间验收试算参考价\r\n"
            "阻燃橡木格栅吸音护墙板,样板库 · 试算参考,墙面,木饰面格栅,2400×600×21 mm,21 mm,230,公开参考,上海,含税,2027-12-31,2.88,箱,B1,—,,SP-WL-FL03,#A57E56,空间验收试算参考价\r\n"
            "细砂质感微水泥墙面,样板库 · 试算参考,墙面,艺术微水泥,无缝批刮,2.5 mm,145,参考估算,上海,含税,2027-12-31,15,套,A1,—,,SP-WL-MC02,#CFCBC2,空间验收试算参考价\r\n"
        ).encode("utf-8")
        imp = client.post(
            f"{path}/materials/import-batch?workspace=local",
            data={"surface": "floor"},
            files={"file": ("specimens.csv", csv_body, "text/csv")},
        )
        assert imp.status_code == 200, imp.text
        items = imp.json().get("items") or imp.json().get("cards") or []
        assert len(items) == 3
        by_sku = {c["sku"]: c for c in items}
        assert by_sku["SP-FL-6060G"]["priceTier"] == "public"
        assert by_sku["SP-FL-6060G"]["color"].upper() == "#B7B5AE"
        assert by_sku["SP-WL-FL03"]["priceTier"] == "public"
        assert by_sku["SP-WL-FL03"]["color"].upper() == "#A57E56"
        assert by_sku["SP-WL-MC02"]["priceTier"] == "public"
        assert by_sku["SP-WL-MC02"]["color"].upper() == "#CFCBC2"

        # Commit floor specimen to study so it is a valid frozen assignment option
        commit = client.post(
            f"{path}/materials?workspace=local",
            json={
                "expected_revision": study["revision"],
                "changes": study["changes"],
                "canvas": True,
                "compare": False,
                "materials": [{"material_id": by_sku["SP-FL-6060G"]["id"]}],
            },
        )
        assert commit.status_code == 200, commit.text
        study = commit.json()["study"]
        default_mat = by_sku["SP-FL-6060G"]["applyToken"]

        # Upload a blank PNG floorplan so canvas zones + calibration work end-to-end
        buf = io.BytesIO()
        Image.new("RGB", (600, 400), (245, 245, 245)).save(buf, format="PNG")
        up = client.post(
            f"{path}/drawing?workspace=local",
            data={"expected_revision": str(study["revision"])},
            files={"file": ("plan.png", buf.getvalue(), "image/png")},
        )
        assert up.status_code == 200, up.text
        study = up.json()["study"]
        plan_id = study["floorplan"]["id"]

        # Create 4000x3000 room at scale 0.001 (4m x 3m) with 2 confirmed doors:
        # op-partial at offset 2.4m (width 0.9m -> [2.4, 3.3]) on bottom wall, op-outside at offset 3.0m on top wall
        room_pts = [[0.0, 0.0], [4000.0, 0.0], [4000.0, 3000.0], [0.0, 3000.0], [0.0, 0.0]]
        zone = {"id": "z-cal", "name": "客厅", "drawing_id": plan_id, "drawing_revision": 1, "page": 1, "points": room_pts}
        topo = spatial_3d.build_spatial_topology([zone], 0.001, drawing_id=plan_id)
        topo["rooms"]["z-cal"]["openingMode"] = "structured"
        w_bot = next(w for w in topo["walls"] if w["faces"][0]["edgeIndex"] == 0)
        w_top = next(w for w in topo["walls"] if w["faces"][0]["edgeIndex"] == 2)
        topo["openings"] = [
            {
                "id": "op-partial", "wallId": w_bot["id"], "kind": "door",
                "offsetM": "2.4", "widthM": "0.9", "sillM": "0", "headM": "2.1",
                "source": "manual", "confidence": 1.0, "status": "confirmed",
                "heightSource": "default", "interruptsSkirting": True, "evidenceIds": [],
            },
            {
                "id": "op-outside", "wallId": w_top["id"], "kind": "door",
                "offsetM": "3.0", "widthM": "0.9", "sillM": "0", "headM": "2.1",
                "source": "manual", "confidence": 1.0, "status": "confirmed",
                "heightSource": "default", "interruptsSkirting": True, "evidenceIds": [],
            },
        ]
        base_ch = {
            **study["changes"],
            "selected_zone": "z-cal",
            "assignments": {"z-cal": default_mat},
            "measurements": {"z-cal": {"quantity": "12", "confirmed": True, "note": ""}},
            "canvas": {
                "zones": [zone],
                "calibration": {"drawing_id": plan_id, "page": 1, "points": [[0.0, 0.0], [4000.0, 0.0]], "length_m": "4"},
                "constraints": [],
                "spatial3d": topo,
            },
        }
        p1 = client.patch(f"{path}?workspace=local", json={"expected_revision": study["revision"], "changes": base_ch})
        assert p1.status_code == 200, p1.text
        study = p1.json()["study"]

        # (b) Re-calibrate 4000px down to 2.8m (scale=0.0007) WITHOUT modifying spatial3d -> must return 200, clip op-partial to 0.4m, drop op-outside!
        shrink_ch = {
            **study["changes"],
            "canvas": {
                **study["changes"]["canvas"],
                "calibration": {"drawing_id": plan_id, "page": 1, "points": [[0.0, 0.0], [4000.0, 0.0]], "length_m": "2.8"},
            },
        }
        p2 = client.patch(f"{path}?workspace=local", json={"expected_revision": study["revision"], "changes": shrink_ch})
        assert p2.status_code == 200, p2.text
        study = p2.json()["study"]
        ops_after_shrink = {o["id"]: o for o in study["changes"]["canvas"]["spatial3d"]["openings"]}
        assert "op-outside" not in ops_after_shrink
        assert "op-partial" in ops_after_shrink
        assert Decimal(ops_after_shrink["op-partial"]["widthM"]) == Decimal("0.4")

        # (c) Edit polygon to 6-edge L-shape then delete 2 vertices back to 4 edges & shorten wall from 4000px to 2500px
        l_pts = [[0.0, 0.0], [4000.0, 0.0], [4000.0, 1500.0], [2500.0, 1500.0], [2500.0, 3000.0], [0.0, 3000.0], [0.0, 0.0]]
        l_ch = {
            **study["changes"],
            "canvas": {
                **study["changes"]["canvas"],
                "zones": [{**zone, "points": l_pts}],
                "calibration": {"drawing_id": plan_id, "page": 1, "points": [[0.0, 0.0], [4000.0, 0.0]], "length_m": "4"},
            },
        }
        p3 = client.patch(f"{path}?workspace=local", json={"expected_revision": study["revision"], "changes": l_ch})
        assert p3.status_code == 200, p3.text
        study = p3.json()["study"]
        assert len(study["changes"]["canvas"]["spatial3d"]["walls"]) == 6

        # Delete 2 vertices (6 -> 4 edges) and shorten wall from 4000 to 2500 without manually rebuilding spatial3d!
        short_pts = [[0.0, 0.0], [2500.0, 0.0], [2500.0, 3000.0], [0.0, 3000.0], [0.0, 0.0]]
        short_ch = {
            **study["changes"],
            "canvas": {
                **study["changes"]["canvas"],
                "zones": [{**zone, "points": short_pts}],
            },
        }
        p4 = client.patch(f"{path}?workspace=local", json={"expected_revision": study["revision"], "changes": short_ch})
        assert p4.status_code == 200, p4.text
        study = p4.json()["study"]
        s3d_short = study["changes"]["canvas"]["spatial3d"]
        assert len(s3d_short["walls"]) == 4
        # op-partial (offset 2.4, width 0.4) gets clipped to 2.5 - 2.4 = 0.1m cleanly!
        assert len(s3d_short["openings"]) == 1
        assert Decimal(s3d_short["openings"][0]["widthM"]) == Decimal("0.1")
