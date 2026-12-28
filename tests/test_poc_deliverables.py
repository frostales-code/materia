"""M4 export and persisted version contracts through the public study APIs."""

import csv
import io
from copy import deepcopy
from decimal import Decimal

import pytest
from fastapi.testclient import TestClient

from server.app import create_app
from test_poc import seed
from test_poc_canvas import image_bytes
from test_poc_spatial import draft
from test_poc_studies import create_payload, seed_case


@pytest.fixture(autouse=True)
def offline(monkeypatch):
    for key in ("OPENAI_API_KEY", "GEMINI_API_KEY", "AURORA_VISION_API_KEY", "TAVILY_API_KEY"):
        monkeypatch.delenv(key, raising=False)


def ok(response):
    assert response.status_code == 200, response.text
    return response.json()


def open_study(client, confirmed=False):
    store = client.app.state.store
    if confirmed:
        board, _ = seed_case(store)
        opened = ok(client.post("/api/poc/studies", json=create_payload(board)))
        return f'/api/poc/studies/{opened["study"]["id"]}', "local", opened
    seed(store)
    return "/api/poc", "demo", ok(client.post("/api/poc"))


@pytest.mark.parametrize("labor", [False, True])
@pytest.mark.parametrize("confirmed", [False, True])
def test_full_spatial_boq(tmp_path, confirmed, labor):
    with TestClient(create_app(tmp_path)) as client:
        path, workspace, opened = open_study(client, confirmed)
        update = draft(opened, "confirmed" if confirmed else "legacy", unpriced=confirmed, labor=labor)
        nrc = "待核" if confirmed and labor else "0.72"
        if nrc == "待核":
            settings = update["changes"]["spatial_config"]["ceilings"][update["changes"]["selected_zone"]]
            settings.update(materialId="ceil-gypsum", nrc=None, moduleSize="1200×2400 mm 整板")
        data = ok(client.patch(path, params={"workspace": workspace}, json=update))
        spatial = data["spatial"]
        response = client.get(path + "/export", params={
            "workspace": workspace, "spatial": True, "expected_revision": data["study"]["revision"],
        })
        assert response.status_code == 200, response.text
        assert response.content.startswith(b"\xef\xbb\xbf")
        rows = list(csv.DictReader(io.StringIO(response.content.decode("utf-8-sig"))))
        items, total = rows[:-1], rows[-1]
        assert len(items) == len(spatial["rows"])
        assert all(None not in row for row in rows)
        assert {r["部位"] for r in items} == {"地面", "墙面", "吊顶", "构造节点"}
        assert {r["费用层"] for r in items} == {"主材", "延米节点"} | ({"人工辅料"} if labor else set())
        assert {"dt-wl-02", "dt-fl-01", "dt-cl-03" if confirmed else "dt-cl-01"}.issubset(
            {row["id"] for row in spatial["rows"]})
        assert all(r["声学NRC"] == (nrc if r["部位"] == "吊顶" else "") for r in items)
        assert any(r["来源链接"].startswith("https://") for r in items)
        assert any(not r["来源链接"] for r in items)
        if confirmed:
            assert all(r["来源链接"].startswith("https://") for r in items if r["部位"] == "地面" and r["费用层"] == "主材")
        assert sum(r["状态"] == "待补价" for r in items) == spatial["unpricedCount"]
        for row in items:
            if row["状态"] == "待补价":
                assert row["单价_CNY"] == "待补价"
                assert row["金额_CNY"] == row["已知金额_CNY"] == ""
        assert total["费用层"] == "合计"
        assert total["金额_CNY"] == (spatial["total"] or "")
        assert total["已知金额_CNY"] == spatial["knownSubtotal"]
        assert Decimal(total["已知金额_CNY"]) - Decimal(spatial["knownSubtotal"]) == Decimal("0.00")
        if confirmed:
            assert spatial["total"] is None
            assert total["状态"] == f'含 {spatial["unpricedCount"]} 项待补价'
        else:
            assert Decimal(total["金额_CNY"]) - Decimal(spatial["total"]) == Decimal("0.00")
            assert Decimal(total["金额_CNY"]).as_tuple().exponent == -2


def replace_drawing(client, path, data, room_name, material, length, labor):
    uploaded = ok(client.post(path + "/drawing", data={"expected_revision": data["study"]["revision"]},
                              files={"file": (room_name + ".png", image_bytes("PNG"))}))
    plan = uploaded["study"]["floorplan"]
    changes = deepcopy(uploaded["study"]["changes"])
    changes["canvas"] = {
        "zones": [{"id": "room", "name": room_name, "drawing_id": plan["id"], "drawing_revision": 1, "page": 1,
                   "points": [[10, 10], [310, 10], [310, 210], [10, 210], [10, 10]]}],
        "calibration": {"drawing_id": plan["id"], "page": 1, "points": [[10, 10], [310, 10]], "length_m": length},
    }
    changes["assignments"] = {"room": material}
    changes["selected_zone"] = "room"
    changes["spatial_config"]["labor"]["enabled"] = labor
    return ok(client.patch(path, json={"expected_revision": uploaded["study"]["revision"], "changes": changes}))


@pytest.mark.parametrize("confirmed", [False, True])
def test_snapshot_lifecycle_survives_restart(tmp_path, confirmed):
    with TestClient(create_app(tmp_path)) as client:
        path, workspace, original = open_study(client, confirmed)
        snapshots = path + "/snapshots"
        query = {"workspace": workspace}
        assert original["study"]["snapshots"] == ok(client.get(snapshots, params=query))["snapshots"] == []
        materials = list(original["study"]["selections"]) if confirmed else ["poc-tile-01", "poc-tile-02"]
        first = replace_drawing(client, path, original, "Hall A", materials[0], "3", True)
        tile = ok(client.post(path + "/materials/intake", files={"file": ("tile.png", image_bytes("PNG"))}))
        first = ok(client.post(path + "/materials", json={
            "expected_revision": first["study"]["revision"], "compare": True, "canvas": True,
            "bind_zone_id": "room", "materials": [{"material_id": tile["id"], "unit_price": "37.10", "pack_size": "1.44"}],
        }))
        stale_revision = first["study"]["revision"]
        first_save = ok(client.post(snapshots, params=query, json={
            "expected_revision": stale_revision, "label": "原设计方案 v1", "note": "校准底图", "canvas": True,
        }))
        first_snapshot = first_save["snapshot"]
        assert first_save["study"]["revision"] == stale_revision + 1
        assert first_snapshot["source_revision"] == stale_revision
        assert first_snapshot["summary"] == first["spatial_summary"]
        assert first_snapshot["summary"]["zone_count"] == 1
        assert first_snapshot["summary"]["zones"][0]["area_m2"] == "6"
        assert first_snapshot["summary"]["labor_enabled"]
        assert first_snapshot["state"]["canvas_changes"]["assignments"]["room"] == tile["id"]
        assert set(first_snapshot["summary"]["surfaces"]) == {"floor", "wall", "ceiling", "detail"}
        assert client.post(snapshots, params=query, json={"expected_revision": stale_revision, "label": "stale"}).status_code == 409

        second = replace_drawing(client, path, first_save, "Hall B", materials[1], "4.5", False)
        second = ok(client.delete(path + "/materials/" + tile["id"],
                                  params={"expected_revision": second["study"]["revision"], "canvas": True}))
        assert tile["id"] not in second["study"]["pool_materials"]
        second_save = ok(client.post(snapshots, params=query, json={
            "expected_revision": second["study"]["revision"], "label": "降本平替方案 v2", "canvas": True,
        }))
        second_snapshot = second_save["snapshot"]
        assert second_snapshot["summary"] == second["spatial_summary"]
        assert not second_snapshot["summary"]["labor_enabled"]
        assert second_snapshot["summary"]["grand_total"] != first_snapshot["summary"]["grand_total"] or (
            second_snapshot["summary"]["known_subtotal"] != first_snapshot["summary"]["known_subtotal"])
        assert second_snapshot["summary"]["zones"][0]["area_m2"] == "13.5"

    with TestClient(create_app(tmp_path)) as client:
        reopened = ok(client.get(path, params={**query, "canvas": True}))
        archive = ok(client.get(snapshots, params=query))["snapshots"]
        assert reopened["study"]["snapshots"] == archive
        assert [item["label"] for item in archive] == ["降本平替方案 v2", "原设计方案 v1"]
        assert all("state" not in item for item in archive)
        if confirmed:
            assert client.get(snapshots, params={"workspace": "demo"}).status_code == 404

        restore = snapshots + "/" + first_snapshot["id"] + "/restore"
        delete = snapshots + "/" + second_snapshot["id"]
        assert client.post(restore, params=query, json={"expected_revision": stale_revision}).status_code == 409
        assert client.delete(delete, params={**query, "expected_revision": stale_revision}).status_code == 409
        revision = reopened["study"]["revision"]
        assert client.post(snapshots + "/snap-missing/restore", params=query,
                           json={"expected_revision": revision}).status_code == 404
        restored = ok(client.post(restore, params=query, json={"expected_revision": revision, "canvas": True}))
        assert restored["study"]["revision"] == revision + 1
        assert restored["study"]["snapshots"] == archive
        for field in ("changes", "canvas_changes", "floorplan", "scale_factor", "pool_materials", "compare_ids"):
            assert restored["study"][field] == first["study"][field]
        assert restored["spatial"] == first["spatial"]
        assert restored["spatial_summary"] == first["spatial_summary"]
        assert client.get(path + "/drawing/" + restored["study"]["floorplan"]["id"] + "/preview").content == image_bytes("PNG")
        deleted = ok(client.delete(delete, params={**query, "expected_revision": revision + 1, "canvas": True}))
        assert deleted["study"]["revision"] == revision + 2
        assert deleted["study"]["snapshots"] == archive[1:]
        assert ok(client.get(snapshots, params=query))["snapshots"] == archive[1:]


def test_archive_retains_latest_25_and_rejects_oversized_fields(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        path, _, data = open_study(client)
        path += "/snapshots"
        for label, note in (("", None), (" ", None), ("x" * 81, None), ("valid", "x" * 301)):
            assert client.post(path, json={"expected_revision": 1, "label": label, "note": note}).status_code == 422
        for index in range(26):
            revision = data["study"]["revision"]
            data = ok(client.post(path, json={"expected_revision": revision, "label": str(index)}))
        assert [item["label"] for item in ok(client.get(path))["snapshots"]] == [str(i) for i in range(25, 0, -1)]


def test_snapshot_restore_reverts_native_tile_price_edits(tmp_path):
    """Round-2 P1-2: Restoring a snapshot must revert native tile quote edits back to the archived grand total."""
    with TestClient(create_app(tmp_path)) as client:
        path, _, original = open_study(client)
        archived_total = original["spatial"]["total"]
        snap = ok(client.post(
            path + "/snapshots",
            json={"expected_revision": original["study"]["revision"], "label": "原价基线"},
        ))
        snap_id = snap["snapshot"]["id"]
        # Double native poc-tile-01 price from 80 to 160
        edited = ok(client.patch(
            path + "/materials/poc-tile-01",
            json={"expected_revision": snap["study"]["revision"], "unit_price": "160"},
        ))
        assert edited["spatial"]["total"] != archived_total

    with TestClient(create_app(tmp_path)) as restarted:
        cur = ok(restarted.get(path))
        restored = ok(restarted.post(
            f"{path}/snapshots/{snap_id}/restore",
            json={"expected_revision": cur["study"]["revision"]},
        ))
        assert restored["spatial"]["total"] == archived_total
        assert restored["spatial_summary"]["grand_total"] == snap["snapshot"]["summary"]["grand_total"]

