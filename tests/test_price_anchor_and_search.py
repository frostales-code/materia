"""Tests for B+C universal price anchors, SQLite price_evidence ledger, unit conversions, scene search, and substitutes."""
from __future__ import annotations

import json
import os
import httpx
from fastapi.testclient import TestClient

from server.app import create_app
from test_poc import seed
from test_poc_studies import create_payload, seed_case


def _opened(tmp_path):
    app = create_app(tmp_path)
    client = TestClient(app)
    seed(app.state.store)
    data = client.post("/api/poc").json()
    return app, client, "/api/poc", data


def test_100_percent_price_anchor_coverage_and_accounting_honesty(tmp_path):
    _, client, path, _ = _opened(tmp_path)
    cal = client.get(path + "/materials/price-calibration").json()
    assert len(cal["regions"]) == 6
    assert len(cal["costLenses"]) == 2
    cov = cal["coverage"]
    assert cov["totalCards"] >= 174
    assert cov["anchoredCards"] == cov["totalCards"]
    assert cov["evidencedRatio"] >= 0.55

    for surface in ("floor", "wall", "ceiling"):
        res = client.post(path + "/materials/discover", json={"surface": surface, "brief": "", "limit": 100}).json()
        assert len(res["items"]) >= 40
        for item in res["items"]:
            pa = item.get("priceAnchor")
            assert pa is not None, item["id"]
            assert 0 < pa["lowM2"] <= pa["anchorM2"] <= pa["highM2"], (item["id"], pa)
            assert pa["anchorTier"] in (
                "sku_verified",
                "sku_converted",
                "market_quote",
                "gov_info",
                "category_baseline",
                "surface_reserve",
            )

    # Hard regression guard: unquoted official/PDF cards MUST keep unitPrice=None!
    floors = {i["id"]: i for i in client.post(path + "/materials/discover", json={"surface": "floor", "brief": "", "limit": 100}).json()["items"]}
    walls = {i["id"]: i for i in client.post(path + "/materials/discover", json={"surface": "wall", "brief": "", "limit": 100}).json()["items"]}
    assert floors["pub-floor-trz01t-600x600"]["unitPrice"] is None
    assert walls["cn-wall-keding-k6101pe"]["unitPrice"] is None


def test_unit_conversion_and_premortem_guards():
    from server.price_ledger import attach_price_anchor, convert_quote_to_m2

    # 1. Keding sheet conversion: ¥1560 / (1.22 * 2.44 m²) ≈ ¥524.05/m²
    kd_card = {
        "id": "cn-wall-keding-k6101pe",
        "domain": "wall",
        "name": "科定 K6101PE 枫木涂装木皮板",
        "brand": "科定木饰面 KD",
        "materialType": "涂装木皮板",
        "spec": "1220×2440 mm",
        "unitPrice": None,
        "priceQuotes": [
            {
                "priceKind": "manufacturer_list",
                "amount": 1560.0,
                "priceUnit": "sheet",
                "currency": "CNY",
                "note": "品号 K6101PE 木皮板 1220×2440mm",
                "sourceUrl": "https://www.cnkeding.com/data/goods/series/file/pricelist/1793337538588539623.pdf",
            }
        ],
    }
    attach_price_anchor(kd_card)
    assert kd_card["priceAnchor"]["anchorTier"] == "sku_converted"
    assert 523.0 <= kd_card["priceAnchor"]["anchorM2"] <= 525.0
    assert "1220×2440" in (kd_card["priceAnchor"]["formulaNote"] or "")

    # 2. Pre-Mortem Guard #2: Single-coat paint theoretical coverage uses 2 coats + 10% loss (not 2x underestimate)
    paint_card = {
        "id": "cn-wall-nippon-1854",
        "domain": "wall",
        "name": "立邦魔术漆小羊皮",
        "brand": "立邦",
        "materialType": "内墙乳胶漆",
        "spec": "包装 4.5L",
        "coverage": "13-14平方米/升/单遍（干膜30微米计）",
        "unitPrice": None,
        "priceQuotes": [{"priceKind": "manufacturer_list", "amount": 1858.0, "priceUnit": "bucket", "currency": "CNY"}],
    }
    attach_price_anchor(paint_card)
    assert paint_card["priceAnchor"]["anchorTier"] == "sku_converted"
    assert 60.0 <= paint_card["priceAnchor"]["anchorM2"] <= 72.0
    assert "2遍" in (paint_card["priceAnchor"]["formulaNote"] or "")

    # Missing coverage must refuse bucket conversion cleanly
    no_cov = dict(paint_card, id="cn-wall-nippon-1711", coverage=None)
    assert convert_quote_to_m2(no_cov["priceQuotes"][0], no_cov) is None

    # 3. Pre-Mortem Guard #3: Sample bait & spec conflict rejected
    tile_card = {"domain": "floor", "name": "东鹏岩板", "materialType": "岩板", "spec": "900×1800 mm"}
    assert convert_quote_to_m2({"amount": 1.0, "priceUnit": "piece", "currency": "CNY", "verbatimLine": "岩板小样专拍 1元"}, tile_card) is None
    assert convert_quote_to_m2({"amount": 3.0, "priceUnit": "m2", "currency": "CNY", "verbatimLine": "¥3/m²"}, tile_card) is None
    assert convert_quote_to_m2({"amount": 88.0, "priceUnit": "m2", "currency": "CNY", "verbatimLine": "600×600mm 特价 ¥88/m²"}, tile_card) is None
    assert convert_quote_to_m2({"amount": 50.0, "priceUnit": "m2", "currency": "USD", "verbatimLine": "$50/m²"}, tile_card) is None

    # 4. Pre-Mortem Guard #1: Guangzhou municipal info price with subframe preserves scope="with_subframe" & taxMode="excluded"
    ceil_card = {"id": "test-alu-clip", "domain": "ceiling", "name": "方形铝合金扣板吊顶", "materialType": "铝扣板", "spec": "300×300 mm"}
    attach_price_anchor(ceil_card)
    assert ceil_card["priceAnchor"]["anchorTier"] == "gov_info"
    assert ceil_card["priceAnchor"]["scope"] == "with_subframe"
    assert ceil_card["priceAnchor"]["taxMode"] == "excluded"


def test_designer_scene_search_and_value_engineered_substitutes(tmp_path):
    _, client, path, _ = _opened(tmp_path)

    r_kitchen = client.post(path + "/materials/discover", json={"surface": "floor", "brief": "餐饮后厨防滑耐污"}).json()
    assert r_kitchen["parsedIntent"]["chips"]
    assert any("餐饮后厨" in c["label"] for c in r_kitchen["parsedIntent"]["chips"])
    assert len(r_kitchen["items"]) >= 3

    r_office = client.post(path + "/materials/discover", json={"surface": "ceiling", "brief": "开放办公降噪吸音"}).json()
    assert any("声学" in c["label"] for c in r_office["parsedIntent"]["chips"])
    assert len(r_office["items"]) >= 5

    subs = client.post(path + "/materials/substitutes", json={"material_id": "cn-wall-keding-k6101pe", "limit": 5}).json()
    assert subs["target"]["id"] == "cn-wall-keding-k6101pe"
    assert subs["targetNormM2"] > 500
    assert len(subs["items"]) >= 2
    for cand in subs["items"]:
        meta = cand["substituteMeta"]
        assert meta["savingPerM2"] > 100
        assert meta["safetyParity"] in ("kept", "verify", "downgrade")
        assert meta["tradeoffNote"]


def test_live_hunt_prices_persists_to_sqlite_with_workspace_isolation(tmp_path, monkeypatch):
    from server import manufacturer_search

    app, client, demo_path, _ = _opened(tmp_path)
    board, _ = seed_case(app.state.store)
    local_study = client.post("/api/poc/studies", json=create_payload(board)).json()
    local_path = f"/api/poc/studies/{local_study['study']['id']}"

    monkeypatch.setenv("OPENAI_API_KEY", "test-key")
    monkeypatch.setattr(
        manufacturer_search,
        "verify_urls",
        lambda urls: {u: {"ok": True, "status": 200, "finalUrl": u, "isPdf": False} for u in urls},
    )

    def fake_post(url, **kwargs):
        req = httpx.Request("POST", url)
        rows = [
            {
                "brand": "Johnson Tiles",
                "name": "Terrazzo Light Stone · 600×600",
                "sku": "TRZ01T",
                "spec": "600×600 mm",
                "rawAmount": 158.0,
                "rawUnit": "m2",
                "currency": "CNY",
                "priceLowM2": 145.0,
                "priceHighM2": 172.0,
                "scope": "material_only",
                "taxMode": "included",
                "region": "上海",
                "sourceLabel": "公开工程材价参考",
                "sourceUrl": "https://www.kinpan.com/material/trz01t",
                "verbatimPriceLine": "Johnson Tiles TRZ01T 600×600 mm 含税主材价 ¥158/m²（区间 ¥145-172/m²）",
            },
            # Bait row that must be rejected!
            {
                "brand": "Johnson Tiles",
                "name": "Terrazzo Light Stone · 600×600",
                "sku": "TRZ01T",
                "spec": "600×600 mm",
                "rawAmount": 1.0,
                "rawUnit": "piece",
                "currency": "CNY",
                "scope": "material_only",
                "taxMode": "included",
                "sourceLabel": "小样引流",
                "sourceUrl": "https://www.kinpan.com/material/trz01t-sample",
                "verbatimPriceLine": "TRZ01T 600×600 mm 色卡小样专拍 ¥1/片",
            },
        ]
        return httpx.Response(
            200,
            request=req,
            json={"output": [{"content": [{"type": "output_text", "text": json.dumps(rows, ensure_ascii=False)}]}]},
        )

    monkeypatch.setattr(manufacturer_search.httpx, "post", fake_post)

    res = client.post(f"{local_path}/materials/pub-floor-trz01t-600x600/hunt-prices?workspace=local")
    assert res.status_code == 200, res.text
    body = res.json()
    assert len(body["quotes"]) == 1  # Sample bait dropped!
    assert body["addedCount"] == 1
    assert body["material"]["unitPrice"] is None  # Exact BOQ quote stays None!
    assert body["material"]["priceAnchor"]["anchorM2"] == 158.0
    assert body["material"]["priceAnchor"]["lowM2"] == 145.0
    assert body["material"]["priceAnchor"]["highM2"] == 172.0

    # Workspace demo must NOT see workspace local's SQLite price_evidence!
    demo_disc = client.post(
        f"{demo_path}/materials/discover",
        json={"surface": "floor", "brief": "TRZ01T", "local_only": True},
    ).json()
    trz_demo = next(i for i in demo_disc["items"] if i["id"] == "pub-floor-trz01t-600x600")
    assert trz_demo["priceAnchor"]["anchorM2"] != 158.0
