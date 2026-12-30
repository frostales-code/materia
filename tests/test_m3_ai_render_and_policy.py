"""Checkpoint 3 tests: ai_policy, offline verified_base, mocked Gemini/OpenAI renders, verification downgrade, idempotency, and split freshness."""
from __future__ import annotations

import base64
from decimal import Decimal
import io
import json
from pathlib import Path

from fastapi.testclient import TestClient
from PIL import Image, ImageDraw
import pytest

from server import ai_policy, ai_render
from server.app import create_app
from test_stage22_projects_and_jobs import quick


def _make_pass_pngs(shift_color: tuple[int, int, int] | None = None, break_edges: bool = False) -> dict[str, bytes]:
    w, h = 256, 170
    # Base architectural room with crisp floor & wall regions
    base = Image.new("RGB", (w, h), (235, 232, 226))
    db = ImageDraw.Draw(base)
    floor_color = shift_color or (170, 155, 138)
    db.polygon([(30, 120), (226, 120), (250, 165), (6, 165)], fill=floor_color, outline=(40, 40, 40))
    db.rectangle((30, 20, 226, 120), fill=(242, 240, 236), outline=(30, 30, 30), width=2)
    db.rectangle((95, 42, 160, 92), fill=(190, 215, 232), outline=(30, 30, 30), width=2)

    edges = Image.new("RGB", (w, h), (0, 0, 0))
    de = ImageDraw.Draw(edges)
    if not break_edges:
        de.rectangle((30, 20, 226, 120), outline=(255, 255, 255), width=2)
        de.rectangle((95, 42, 160, 92), outline=(255, 255, 255), width=2)
        de.line((30, 120, 6, 165), fill=(255, 255, 255), width=2)
        de.line((226, 120, 250, 165), fill=(255, 255, 255), width=2)

    depth = Image.new("RGB", (w, h), (120, 120, 120))
    sid = Image.new("RGB", (w, h), (0, 0, 0))
    ds = ImageDraw.Draw(sid)
    ds.polygon([(30, 120), (226, 120), (250, 165), (6, 165)], fill=(200, 40, 40))
    ds.rectangle((30, 20, 226, 120), fill=(40, 180, 60))

    def enc(im: Image.Image) -> bytes:
        b = io.BytesIO()
        im.save(b, format="PNG")
        return b.getvalue()

    return {"base": enc(base), "edges": enc(edges), "depth": enc(depth), "surface_ids": enc(sid)}


def _upload_capture(client: TestClient, path: str, rev: int, passes: dict[str, bytes]) -> str:
    cam = {
        "id": "cam-1",
        "zoneId": "",
        "mode": "interior",
        "anchor": [2000.0, 1500.0],
        "eyeHeightM": "1.6",
        "yawDeg": 35.0,
        "pitchDeg": 0.0,
        "fovDeg": 60.0,
        "orthoHeightM": None,
    }
    res = client.post(
        f"{path}/spatial/captures?workspace=local",
        data={"expected_revision": str(rev), "camera_json": json.dumps(cam)},
        files={k: (f"{k}.png", v, "image/png") for k, v in passes.items()},
    )
    assert res.status_code == 200, res.text
    return res.json()["captureId"]


def test_offline_verified_base_and_strict_free_gate(tmp_path: Path, monkeypatch):
    ai_policy.reset_daily_spend_for_tests()
    monkeypatch.setenv("AURORA_STRICT_FREE", "1")
    with TestClient(create_app(tmp_path)) as client:
        path, data = quick(client)
        rev = data["study"]["revision"]
        passes = _make_pass_pngs()
        cap_id = _upload_capture(client, path, rev, passes)

        # 1. Offline verified_base succeeds even under AURORA_STRICT_FREE=1 with $0 cost
        r = client.post(
            f"{path}/spatial/renders?workspace=local",
            json={
                "expected_revision": rev,
                "capture_id": cap_id,
                "mode": "verified_base",
                "idempotency_key": "idem-offline-1",
            },
        )
        assert r.status_code == 200, r.text
        snap = r.json()
        assert snap["verification"] == "verified_base"
        assert snap["costUsd"] == "0"
        assert snap["freshness"]["imageStatus"] == "FRESH"
        assert snap["freshness"]["pricingStatus"] == "FRESH"
        asset_res = client.get(snap["assets"]["output"])
        assert asset_res.status_code == 200 and asset_res.content.startswith(b"\x89PNG")

        # 2. Cloud ai_enhance is blocked with 403 under AURORA_STRICT_FREE=1
        blocked = client.post(
            f"{path}/spatial/renders?workspace=local",
            json={
                "expected_revision": rev,
                "capture_id": cap_id,
                "mode": "ai_enhance",
                "provider": "gemini",
                "idempotency_key": "idem-cloud-blocked",
            },
        )
        assert blocked.status_code == 403


def test_mocked_gemini_reviewed_vs_concept_downgrade_idempotency_and_split_freshness(tmp_path: Path, monkeypatch):
    ai_policy.reset_daily_spend_for_tests()
    monkeypatch.delenv("AURORA_STRICT_FREE", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("AURORA_VISION_API_KEY", raising=False)
    monkeypatch.setenv("GEMINI_API_KEY", "test-fake-gemini-key")

    passes = _make_pass_pngs()
    faithful_png = passes["base"]
    # Drifted image: solid bright magenta (destroys edges & recolors every surface!)
    drifted_buf = io.BytesIO()
    Image.new("RGB", (256, 170), (255, 0, 220)).save(drifted_buf, format="PNG")
    drifted_png = drifted_buf.getvalue()

    calls = {"count": 0, "payload": faithful_png}

    class FakeResp:
        status_code = 200

        def raise_for_status(self):
            return self

        def json(self):
            return {
                "candidates": [{
                    "content": {
                        "parts": [{
                            "inlineData": {
                                "mimeType": "image/png",
                                "data": base64.b64encode(calls["payload"]).decode("ascii"),
                            }
                        }]
                    }
                }]
            }

    def fake_post(url, *args, **kwargs):
        calls["count"] += 1
        return FakeResp()

    monkeypatch.setattr(ai_render.httpx, "post", fake_post)

    with TestClient(create_app(tmp_path)) as client:
        path, data = quick(client)
        rev = data["study"]["revision"]
        cap_id = _upload_capture(client, path, rev, passes)

        # 1. Faithful render -> ai_reviewed + idempotency prevents duplicate call!
        r1 = client.post(
            f"{path}/spatial/renders?workspace=local",
            json={
                "expected_revision": rev,
                "capture_id": cap_id,
                "mode": "ai_enhance",
                "provider": "gemini",
                "idempotency_key": "idem-faithful-1",
            },
        )
        assert r1.status_code == 200, r1.text
        snap1 = r1.json()
        assert snap1["verification"] == "ai_reviewed"
        assert calls["count"] == 1

        r1_dup = client.post(
            f"{path}/spatial/renders?workspace=local",
            json={
                "expected_revision": rev,
                "capture_id": cap_id,
                "mode": "ai_enhance",
                "provider": "gemini",
                "idempotency_key": "idem-faithful-1",
            },
        )
        assert r1_dup.status_code == 200
        assert r1_dup.json()["id"] == snap1["id"]
        assert calls["count"] == 1  # ZERO duplicate charge!

        # 2. Warped / recolored AI output -> downgraded honestly to "concept"
        calls["payload"] = drifted_png
        r2 = client.post(
            f"{path}/spatial/renders?workspace=local",
            json={
                "expected_revision": rev,
                "capture_id": cap_id,
                "mode": "ai_enhance",
                "provider": "gemini",
                "idempotency_key": "idem-drifted-2",
            },
        )
        assert r2.status_code == 200, r2.text
        assert r2.json()["verification"] == "concept"

        # 3. P0-03 & P1-10: Upload a floorplan + add a calibrated room so procurementRows & knownSubtotal are real,
        #    bind an intake material stored in pool_materials dict, render ai_enhance, then change ONLY unit_price!
        plan_buf = io.BytesIO()
        Image.new("RGB", (400, 300), (255, 255, 255)).save(plan_buf, format="PNG")
        up_r = client.post(
            f"{path}/drawing?workspace=local",
            data={"expected_revision": str(rev)},
            files={"file": ("plan.png", plan_buf.getvalue(), "image/png")},
        )
        assert up_r.status_code == 200, up_r.text
        up_study = up_r.json()["study"]
        plan_id = up_study["floorplan"]["id"]
        rev_p = up_study["revision"]
        buf = io.BytesIO()
        Image.new("RGB", (128, 128), (180, 175, 165)).save(buf, format="PNG")
        intake_r = client.post(
            f"{path}/materials/intake?workspace=local",
            data={"surface": "floor", "cropped": "true"},
            files={"file": ("stone.png", buf.getvalue(), "image/png")},
        )
        assert intake_r.status_code == 200, intake_r.text
        mid = intake_r.json()["id"]

        # Add calibrated 4m x 3m = 12 m² room to study canvas using a frozen selection
        default_sel = next(iter(up_study["selections"].keys()))
        room_changes = {
            **up_study["changes"],
            "assignments": {"z-living": default_sel},
            "measurements": {"z-living": {"quantity": "12", "confirmed": True, "note": "test"}},
            "selected_zone": "z-living",
            "canvas": {
                "zones": [{
                    "id": "z-living", "name": "客厅",
                    "drawing_id": plan_id, "drawing_revision": 1, "page": 1,
                    "points": [[0.0, 0.0], [400.0, 0.0], [400.0, 300.0], [0.0, 300.0], [0.0, 0.0]],
                }],
                "calibration": {"drawing_id": plan_id, "page": 1, "points": [[0.0, 0.0], [100.0, 0.0]], "length_m": "1"},
                "constraints": [],
            },
        }
        add_r = client.patch(
            f"{path}?workspace=local",
            json={"expected_revision": rev_p, "changes": room_changes},
        )
        assert add_r.status_code == 200, add_r.text
        rev_room = add_r.json()["study"]["revision"]
        commit_r = client.post(
            f"{path}/materials?workspace=local",
            json={
                "expected_revision": rev_room,
                "changes": add_r.json()["study"]["changes"],
                "canvas": True,
                "compare": False,
                "bind_zone_id": "z-living",
                "materials": [{"material_id": mid, "unit_price": "100", "pack_size": "1.44"}],
            },
        )
        assert commit_r.status_code == 200, commit_r.text
        rev2 = commit_r.json()["study"]["revision"]
        cam_json = json.dumps({
            "id": "cam-demo", "zoneId": "z-living", "mode": "dollhouse",
            "anchor": [200.0, 150.0], "eyeHeightM": "1.6",
            "yawDeg": 35.0, "pitchDeg": 0.0, "fovDeg": 60.0, "orthoHeightM": None,
        })
        cap2 = client.post(
            f"{path}/spatial/captures?workspace=local",
            data={"expected_revision": str(rev2), "scheme": "replacement", "camera_json": cam_json},
            files={k: (f"{k}.png", v, "image/png") for k, v in passes.items()},
        )
        assert cap2.status_code == 200, cap2.text
        cap_id2 = cap2.json()["captureId"]
        calls["payload"] = passes["base"]
        r_pool = client.post(
            f"{path}/spatial/renders?workspace=local",
            json={
                "expected_revision": rev2,
                "capture_id": cap_id2,
                "mode": "ai_enhance",
                "scheme": "replacement",
                "provider": "gemini",
                "idempotency_key": "idem-pool-dict-ok",
            },
        )
        assert r_pool.status_code == 200, r_pool.text
        snap_pool = r_pool.json()
        assert len(snap_pool["evidence"]["procurementRows"]) > 0
        assert Decimal(snap_pool["evidence"]["knownSubtotal"]) > Decimal("0")

        # Change ONLY unit_price from 100 -> 135 via PATCH /materials/{mid} -> imageStatus stays FRESH, pricingStatus flips STALE!
        price_patch = client.patch(
            f"{path}/materials/{mid}?workspace=local",
            json={"expected_revision": rev2, "unit_price": "135"},
        )
        assert price_patch.status_code == 200, price_patch.text
        fresh = client.get(f"{path}/spatial/renders/{snap_pool['id']}/freshness?workspace=local").json()
        assert fresh["imageStatus"] == "FRESH"
        assert fresh["pricingStatus"] == "STALE"

        # 5. P1-12: Capture scheme mismatch is rejected with 409 Conflict
        rev3 = price_patch.json()["study"]["revision"]
        cap_base = client.post(
            f"{path}/spatial/captures?workspace=local",
            data={"expected_revision": str(rev3), "scheme": "baseline", "camera_json": cam_json},
            files={k: (f"{k}.png", v, "image/png") for k, v in passes.items()},
        )
        assert cap_base.status_code == 200, cap_base.text
        bad_scheme = client.post(
            f"{path}/spatial/renders?workspace=local",
            json={
                "expected_revision": rev3,
                "capture_id": cap_base.json()["captureId"],
                "mode": "verified_base",
                "scheme": "replacement",
                "idempotency_key": "idem-bad-scheme",
            },
        )
        assert bad_scheme.status_code == 409

        # 6. P1-11: Daily cap=0 blocks material_intake.read_label OCR
        from server import material_intake
        monkeypatch.setenv("OPENAI_API_KEY", "sk-test-dummy")
        monkeypatch.setenv("AURORA_DAILY_AI_CAP_USD", "0")
        ocr_called = {"n": 0}
        monkeypatch.setattr(material_intake.httpx, "post", lambda *a, **k: ocr_called.__setitem__("n", ocr_called["n"] + 1))
        assert material_intake.read_label(Image.new("RGB", (64, 64), (200, 200, 200))) is None
        assert ocr_called["n"] == 0


def test_r2_baseline_capture_idempotency_guard_post_provider_fallback_and_utc_day_release(tmp_path: Path, monkeypatch):
    # 1. Exact UTC-day budget release across day boundaries
    ai_policy.reset_daily_spend_for_tests()
    monkeypatch.delenv("AURORA_STRICT_FREE", raising=False)
    monkeypatch.setenv("AURORA_DAILY_AI_CAP_USD", "1.00")
    day_a = "2026-12-28"
    day_b = "2026-12-29"
    monkeypatch.setattr(ai_policy, "_today_key", lambda: day_a)
    reserved_day = ai_policy.check_and_reserve_budget(Decimal("0.40"), Decimal("1.00"))
    assert reserved_day == day_a
    # Clock crosses UTC midnight before provider error triggers release
    monkeypatch.setattr(ai_policy, "_today_key", lambda: day_b)
    ai_policy.release_budget(Decimal("0.40"), day=reserved_day)
    monkeypatch.setattr(ai_policy, "_today_key", lambda: day_a)
    assert ai_policy.current_daily_spend_usd() == Decimal("0")

    # 2. Fresh study baseline capture works without KeyError('labor') + cross-scheme idem key -> 409
    monkeypatch.setenv("GEMINI_API_KEY", "test-fake-gemini-key")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("AURORA_VISION_API_KEY", raising=False)
    passes = _make_pass_pngs()
    calls = {"count": 0}

    class FakeResp:
        status_code = 200

        def raise_for_status(self):
            return self

        def json(self):
            return {
                "candidates": [{
                    "content": {
                        "parts": [{
                            "inlineData": {
                                "mimeType": "image/png",
                                "data": base64.b64encode(passes["base"]).decode("ascii"),
                            }
                        }]
                    }
                }]
            }

    monkeypatch.setattr(ai_render.httpx, "post", lambda *a, **k: (calls.__setitem__("count", calls["count"] + 1) or FakeResp()))

    with TestClient(create_app(tmp_path)) as client:
        path, data = quick(client)
        rev = data["study"]["revision"]
        cam_json = json.dumps({
            "id": "cam-base", "zoneId": "z-1", "mode": "dollhouse",
            "anchor": [100.0, 100.0], "eyeHeightM": "1.6",
            "yawDeg": 30.0, "pitchDeg": 0.0, "fovDeg": 60.0, "orthoHeightM": None,
        })
        cap_base = client.post(
            f"{path}/spatial/captures?workspace=local",
            data={"expected_revision": str(rev), "scheme": "baseline", "camera_json": cam_json},
            files={k: (f"{k}.png", v, "image/png") for k, v in passes.items()},
        )
        assert cap_base.status_code == 200, cap_base.text
        cap_rep = client.post(
            f"{path}/spatial/captures?workspace=local",
            data={"expected_revision": str(rev), "scheme": "replacement", "camera_json": cam_json},
            files={k: (f"{k}.png", v, "image/png") for k, v in passes.items()},
        )
        assert cap_rep.status_code == 200, cap_rep.text

        # Render baseline with shared idem key
        r_base = client.post(
            f"{path}/spatial/renders?workspace=local",
            json={
                "expected_revision": rev,
                "capture_id": cap_base.json()["captureId"],
                "mode": "verified_base",
                "scheme": "baseline",
                "idempotency_key": "idem-shared-key",
            },
        )
        assert r_base.status_code == 200, r_base.text

        # Reusing same idem key for replacement -> 409 Conflict (not silently returning baseline snapshot!)
        r_cross = client.post(
            f"{path}/spatial/renders?workspace=local",
            json={
                "expected_revision": rev,
                "capture_id": cap_rep.json()["captureId"],
                "mode": "verified_base",
                "scheme": "replacement",
                "idempotency_key": "idem-shared-key",
            },
        )
        assert r_cross.status_code == 409

        # 3. Post-provider validation exception degrades to "concept" and preserves idempotency claim (no double charge!)
        def boom_verify(*args, **kwargs):
            raise RuntimeError("simulated verification crash")

        monkeypatch.setattr(ai_render, "validate_rendered_output", boom_verify)
        r_post_err = client.post(
            f"{path}/spatial/renders?workspace=local",
            json={
                "expected_revision": rev,
                "capture_id": cap_rep.json()["captureId"],
                "mode": "ai_enhance",
                "scheme": "replacement",
                "provider": "gemini",
                "idempotency_key": "idem-post-provider-boom",
            },
        )
        assert r_post_err.status_code == 200, r_post_err.text
        snap_err = r_post_err.json()
        assert snap_err["verification"] == "concept"
        assert calls["count"] == 1

        # Retry same key -> returns stored snapshot with ZERO extra provider calls!
        r_post_retry = client.post(
            f"{path}/spatial/renders?workspace=local",
            json={
                "expected_revision": rev,
                "capture_id": cap_rep.json()["captureId"],
                "mode": "ai_enhance",
                "scheme": "replacement",
                "provider": "gemini",
                "idempotency_key": "idem-post-provider-boom",
            },
        )
        assert r_post_retry.status_code == 200, r_post_retry.text
        assert r_post_retry.json()["id"] == snap_err["id"]
        assert calls["count"] == 1

        # 4. Baseline snapshot uses live effective board zone quantities (not stale measurements) when scale becomes uncalibrated
        plan_buf = io.BytesIO()
        Image.new("RGB", (400, 300), (255, 255, 255)).save(plan_buf, format="PNG")
        up1 = client.post(
            f"{path}/drawing?workspace=local",
            data={"expected_revision": str(rev)},
            files={"file": ("calibrated.png", plan_buf.getvalue(), "image/png")},
        )
        assert up1.status_code == 200, up1.text
        up1_study = up1.json()["study"]
        rev_c = up1_study["revision"]
        pid_c = up1_study["floorplan"]["id"]
        default_sel = next(iter(up1_study["selections"].keys()))
        cal_changes = {
            **up1_study["changes"],
            "assignments": {"z-base": default_sel},
            "measurements": {"z-base": {"quantity": "12", "confirmed": True, "note": "test"}},
            "selected_zone": "z-base",
            "canvas": {
                "zones": [{
                    "id": "z-base", "name": "客厅",
                    "drawing_id": pid_c, "drawing_revision": up1_study["floorplan"].get("revision", 1), "page": 1,
                    "points": [[0.0, 0.0], [400.0, 0.0], [400.0, 300.0], [0.0, 300.0], [0.0, 0.0]],
                }],
                "calibration": {"drawing_id": pid_c, "page": 1, "points": [[0.0, 0.0], [100.0, 0.0]], "length_m": "1"},
                "constraints": [],
            },
        }
        cal_patch = client.patch(
            f"{path}?workspace=local",
            json={"expected_revision": rev_c, "changes": cal_changes},
        )
        assert cal_patch.status_code == 200, cal_patch.text
        rev_cal = cal_patch.json()["study"]["revision"]
        cap_cal = client.post(
            f"{path}/spatial/captures?workspace=local",
            data={"expected_revision": str(rev_cal), "scheme": "baseline", "camera_json": cam_json},
            files={k: (f"{k}.png", v, "image/png") for k, v in passes.items()},
        )
        assert cap_cal.status_code == 200, cap_cal.text
        r_cal = client.post(
            f"{path}/spatial/renders?workspace=local",
            json={
                "expected_revision": rev_cal,
                "capture_id": cap_cal.json()["captureId"],
                "mode": "verified_base",
                "scheme": "baseline",
                "idempotency_key": "idem-baseline-calibrated",
            },
        )
        assert r_cal.status_code == 200, r_cal.text
        assert any(row.get("netQuantity") is not None for row in r_cal.json()["evidence"]["procurementRows"])

        # Upload a new uncalibrated drawing and bind z-base without calibration -> baseline board quantity becomes None while measurements still has "12"
        up2 = client.post(
            f"{path}/drawing?workspace=local",
            data={"expected_revision": str(rev_cal)},
            files={"file": ("uncalibrated.png", plan_buf.getvalue(), "image/png")},
        )
        assert up2.status_code == 200, up2.text
        up2_study = up2.json()["study"]
        pid_u = up2_study["floorplan"]["id"]
        uncal_patch = client.patch(
            f"{path}?workspace=local",
            json={
                "expected_revision": up2_study["revision"],
                "changes": {
                    **up2_study["changes"],
                    "assignments": {"z-base": default_sel},
                    "measurements": {"z-base": {"quantity": "12", "confirmed": True, "note": "stale-manual"}},
                    "selected_zone": "z-base",
                    "canvas": {
                        "zones": [{
                            "id": "z-base", "name": "客厅",
                            "drawing_id": pid_u, "drawing_revision": up2_study["floorplan"].get("revision", 1), "page": 1,
                            "points": [[0.0, 0.0], [400.0, 0.0], [400.0, 300.0], [0.0, 300.0], [0.0, 0.0]],
                        }],
                        "calibration": None,
                        "constraints": [],
                    },
                },
            },
        )
        assert uncal_patch.status_code == 200, uncal_patch.text
        fresh_base = client.get(f"{path}/spatial/renders/{r_cal.json()['id']}/freshness?workspace=local").json()
        assert fresh_base["imageStatus"] == "STALE"
        assert fresh_base["pricingStatus"] == "STALE"
        rev_uncal = uncal_patch.json()["study"]["revision"]
        cap_base2 = client.post(
            f"{path}/spatial/captures?workspace=local",
            data={"expected_revision": str(rev_uncal), "scheme": "baseline", "camera_json": cam_json},
            files={k: (f"{k}.png", v, "image/png") for k, v in passes.items()},
        )
        assert cap_base2.status_code == 200, cap_base2.text
        r_base2 = client.post(
            f"{path}/spatial/renders?workspace=local",
            json={
                "expected_revision": rev_uncal,
                "capture_id": cap_base2.json()["captureId"],
                "mode": "verified_base",
                "scheme": "baseline",
                "idempotency_key": "idem-baseline-uncal",
            },
        )
        assert r_base2.status_code == 200, r_base2.text
        for row in r_base2.json()["evidence"]["procurementRows"]:
            assert row["netQuantity"] is None
            assert row["packCount"] is None


def test_r3_post_provider_encode_failure_incomplete_meta_depth_hash_and_dxf_vision(tmp_path: Path, monkeypatch):
    ai_policy.reset_daily_spend_for_tests()
    monkeypatch.delenv("AURORA_STRICT_FREE", raising=False)
    monkeypatch.setenv("GEMINI_API_KEY", "test-fake-gemini-key")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("AURORA_VISION_API_KEY", raising=False)
    passes = _make_pass_pngs()
    calls = {"count": 0}

    class FakeBadImgResp:
        status_code = 200

        def raise_for_status(self):
            return self

        def json(self):
            return {
                "candidates": [{
                    "content": {
                        "parts": [{
                            "inlineData": {
                                "mimeType": "image/png",
                                "data": base64.b64encode(b"not-a-valid-png-bytes").decode("ascii"),
                            }
                        }]
                    }
                }]
            }

    monkeypatch.setattr(ai_render.httpx, "post", lambda *a, **k: (calls.__setitem__("count", calls["count"] + 1) or FakeBadImgResp()))

    with TestClient(create_app(tmp_path)) as client:
        path, data = quick(client)
        rev = data["study"]["revision"]
        cam_json = json.dumps({
            "id": "cam-r3", "zoneId": "z-1", "mode": "dollhouse",
            "anchor": [100.0, 100.0], "eyeHeightM": "1.6",
            "yawDeg": 30.0, "pitchDeg": 0.0, "fovDeg": 60.0, "orthoHeightM": None,
        })

        # 1. P2: Changing ONLY depth pass produces a distinct captureHash
        cap1 = client.post(
            f"{path}/spatial/captures?workspace=local",
            data={"expected_revision": str(rev), "scheme": "replacement", "camera_json": cam_json},
            files={k: (f"{k}.png", v, "image/png") for k, v in passes.items()},
        )
        assert cap1.status_code == 200, cap1.text
        alt_depth_buf = io.BytesIO()
        Image.new("RGB", (256, 170), (20, 40, 60)).save(alt_depth_buf, format="PNG")
        passes_alt = {**passes, "depth": alt_depth_buf.getvalue()}
        cap2 = client.post(
            f"{path}/spatial/captures?workspace=local",
            data={"expected_revision": str(rev), "scheme": "replacement", "camera_json": cam_json},
            files={k: (f"{k}.png", v, "image/png") for k, v in passes_alt.items()},
        )
        assert cap2.status_code == 200, cap2.text
        assert cap1.json()["captureHash"] != cap2.json()["captureHash"]

        # 2. P0: Local PNG decode/encode failure AFTER provider HTTP 200 MUST preserve claim + spend and NOT double-invoke provider!
        r_enc = client.post(
            f"{path}/spatial/renders?workspace=local",
            json={
                "expected_revision": rev,
                "capture_id": cap1.json()["captureId"],
                "mode": "ai_enhance",
                "scheme": "replacement",
                "provider": "gemini",
                "idempotency_key": "idem-encode-boom",
            },
        )
        assert r_enc.status_code == 200, r_enc.text
        assert r_enc.json()["verification"] == "concept"
        assert calls["count"] == 1
        assert ai_policy.current_daily_spend_usd() == ai_render.GEMINI_ESTIMATED_COST_USD

        r_enc_retry = client.post(
            f"{path}/spatial/renders?workspace=local",
            json={
                "expected_revision": rev,
                "capture_id": cap1.json()["captureId"],
                "mode": "ai_enhance",
                "scheme": "replacement",
                "provider": "gemini",
                "idempotency_key": "idem-encode-boom",
            },
        )
        assert r_enc_retry.status_code == 200, r_enc_retry.text
        assert r_enc_retry.json()["id"] == r_enc.json()["id"]
        assert calls["count"] == 1  # ZERO duplicate paid invocation!

        # 3. P1: Incomplete/tampered capture metadata (empty camera={}, bad captureHash, empty pass PNG) fails 409 BEFORE provider invocation
        study_id = data["study"]["id"]
        cap2_id = cap2.json()["captureId"]
        meta_file = tmp_path / "spatial-renders" / "local" / study_id / "captures" / cap2_id / "meta.json"
        orig_meta = json.loads(meta_file.read_text(encoding="utf-8"))
        for mutate_label, mutated in [
            ("empty-cam", {**orig_meta, "camera": {}}),
            ("bad-hash", {**orig_meta, "captureHash": "wronghash12345678"}),
        ]:
            meta_file.write_text(json.dumps(mutated), encoding="utf-8")
            r_bad = client.post(
                f"{path}/spatial/renders?workspace=local",
                json={
                    "expected_revision": rev,
                    "capture_id": cap2_id,
                    "mode": "ai_enhance",
                    "scheme": "replacement",
                    "provider": "gemini",
                    "idempotency_key": f"idem-{mutate_label}",
                },
            )
            assert r_bad.status_code == 409, f"{mutate_label} should fail 409, got {r_bad.status_code}"
            assert calls["count"] == 1
        meta_file.write_text(json.dumps(orig_meta), encoding="utf-8")
        # Empty PNG pass must also fail 409 before provider call
        (meta_file.parent / "depth.png").write_bytes(b"")
        r_empty_png = client.post(
            f"{path}/spatial/renders?workspace=local",
            json={
                "expected_revision": rev,
                "capture_id": cap2_id,
                "mode": "ai_enhance",
                "scheme": "replacement",
                "provider": "gemini",
                "idempotency_key": "idem-empty-png",
            },
        )
        assert r_empty_png.status_code == 409
        assert calls["count"] == 1

        # 4. P1: DXF vision hints renders visible TEXT/MTEXT annotations (two DXFs with different labels produce distinct images!)
        import ezdxf
        from server import room_segmentation
        dxf_images = []
        for label_txt in ("KITCHEN 4000 mm", "BEDROOM 3000 mm"):
            doc = ezdxf.new("R2010")
            msp = doc.modelspace()
            msp.add_lwpolyline([(0, 0), (4000, 0), (4000, 3000), (0, 3000)], close=True)
            msp.add_text(label_txt, dxfattribs={"height": 200, "insert": (1000, 1500)})
            dxf_buf = io.StringIO()
            doc.write(dxf_buf)
            p = tmp_path / f"{label_txt[:4]}.dxf"
            p.write_bytes(dxf_buf.getvalue().encode("utf-8"))
            dxf_images.append(room_segmentation.rasterize_dxf_for_vision(p, {"x_min": 0, "y_min": 0, "width": 4000, "height": 3000}))
        assert dxf_images[0] != dxf_images[1]

        # R5 P1: Chinese TEXT & MTEXT room labels MUST render distinctly (no missing-glyph tofu boxes!)
        for entity_kind in ("text", "mtext"):
            zh_pngs = []
            zh_jpegs = []
            for label_zh in ("厨房", "卧室"):
                doc_zh = ezdxf.new("R2010")
                msp_zh = doc_zh.modelspace()
                msp_zh.add_lwpolyline([(0, 0), (4000, 0), (4000, 3000), (0, 3000)], close=True)
                if entity_kind == "text":
                    msp_zh.add_text(label_zh, dxfattribs={"height": 240, "insert": (1000, 1500)})
                else:
                    mt = msp_zh.add_mtext(label_zh, dxfattribs={"char_height": 240})
                    mt.set_location((1000, 1500))
                buf_zh = io.StringIO()
                doc_zh.write(buf_zh)
                p_zh = tmp_path / f"zh_{entity_kind}_{label_zh}.dxf"
                p_zh.write_bytes(buf_zh.getvalue().encode("utf-8"))
                png_b = room_segmentation.rasterize_dxf_for_vision(p_zh, {"x_min": 0, "y_min": 0, "width": 4000, "height": 3000})
                zh_pngs.append(png_b)
                jpg_buf = io.BytesIO()
                Image.open(io.BytesIO(png_b)).convert("RGB").save(jpg_buf, format="JPEG", quality=85)
                zh_jpegs.append(jpg_buf.getvalue())
            assert zh_pngs[0] != zh_pngs[1], f"Chinese {entity_kind} PNGs must differ"
            assert zh_jpegs[0] != zh_jpegs[1], f"Chinese {entity_kind} JPEGs must differ"

        up_dxf = client.post(
            f"{path}/drawing?workspace=local",
            data={"expected_revision": str(rev)},
            files={"file": ("plan.dxf", (tmp_path / "KITC.dxf").read_bytes(), "application/dxf")},
        )
        assert up_dxf.status_code == 200, up_dxf.text
        rev_dxf = up_dxf.json()["study"]["revision"]

        class FakeVisionResp:
            status_code = 200

            def raise_for_status(self):
                return self

            def json(self):
                return {"candidates": [{"content": {"parts": [{"text": '{"labels":[{"text":"KITCHEN","nx":0.5,"ny":0.5}],"dimensions":[]}'}]}}]}

        monkeypatch.setattr(ai_render.httpx, "post", lambda *a, **k: FakeVisionResp())
        vh = client.post(f"{path}/drawing/vision-hints?workspace=local", data={"expected_revision": str(rev_dxf)})
        assert vh.status_code == 200, vh.text
        assert vh.json()["labels"][0]["text"] == "KITCHEN"


def test_wall_and_ceiling_swatch_image_changes_invalidate_material_hash():
    """Updating wall/ceiling swatch imageUrl or referenceImageUrl marks imageStatus STALE while keeping pricingStatus FRESH."""
    from server import render_snapshots

    base_study = {
        "id": "s-hash",
        "name": "Hash Check",
        "scale_factor": "0.001",
        "floorplan": {"id": "fp1", "page_index": 0},
        "selections": {},
        "pool_materials": {
            "wl-1": {"id": "wl-1", "name": "格栅护墙", "color": "#A57E56", "spec": "2400×600 mm", "imageUrl": "/swatch/wl-1-v1.png"},
            "cl-1": {"id": "cl-1", "name": "矿棉板", "color": "#F2F3F0", "spec": "600×600 mm", "imageUrl": "/swatch/cl-1-v1.png"},
        },
        "changes": {
            "budget": None,
            "assignments": {"z1": "fl-1"},
            "spatial_config": {
                "walls": {"z1": {"enabled": True, "materialId": "wl-1", "heightM": "2.8"}},
                "ceilings": {"z1": {"enabled": True, "materialId": "cl-1", "moduleSize": "600×600 mm"}},
                "splices": {},
            },
            "canvas": {"zones": [{"id": "z1", "points": [[0, 0], [4000, 0], [4000, 3000], [0, 3000], [0, 0]]}]},
        },
    }
    study_res = {"spatial": {"total": "1000.00", "knownSubtotal": "1000.00", "unpricedCount": 0, "rows": []}, "spatial_inputs": {"catalog": {}, "floorRules": {}}, "replacement": {"board": {"zones": []}}}
    h1 = render_snapshots.compute_dependency_hashes(base_study, study_res)

    updated_wall_img = {
        **base_study,
        "pool_materials": {
            **base_study["pool_materials"],
            "wl-1": {**base_study["pool_materials"]["wl-1"], "imageUrl": "/swatch/wl-1-v2.png"},
        },
    }
    h2 = render_snapshots.compute_dependency_hashes(updated_wall_img, study_res)
    assert h2["materialHash"] != h1["materialHash"]
    assert h2["geometryHash"] == h1["geometryHash"]
    assert h2["pricingHash"] == h1["pricingHash"]

    updated_ceil_ref = {
        **base_study,
        "pool_materials": {
            **base_study["pool_materials"],
            "cl-1": {**base_study["pool_materials"]["cl-1"], "referenceImageUrl": "/ref/cl-1-v2.png"},
        },
    }
    h3 = render_snapshots.compute_dependency_hashes(updated_ceil_ref, study_res)
    assert h3["materialHash"] != h1["materialHash"]
    assert h3["geometryHash"] == h1["geometryHash"]
    assert h3["pricingHash"] == h1["pricingHash"]
