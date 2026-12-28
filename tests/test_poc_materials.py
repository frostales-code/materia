"""M3 discovery, source attribution, restart and browser-kernel parity."""
import base64
import hashlib
from decimal import Decimal, ROUND_CEILING, ROUND_HALF_UP
from io import BytesIO
from time import perf_counter

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from server.app import create_app
from test_poc import seed
from test_poc_studies import seed_case, create_payload
from test_poc_spatial import check_js


@pytest.fixture(autouse=True)
def offline(monkeypatch):
    for key in (
        "OPENAI_API_KEY",
        "GEMINI_API_KEY",
        "AURORA_VISION_API_KEY",
        "TAVILY_API_KEY",
        "BAIDU_SEARCH_API_KEY",
        "QIANFAN_API_KEY",
        "QIANFAN_BEARER_TOKEN",
        "SERPER_API_KEY",
        "BAIDU_OCR_API_KEY",
        "BAIDU_OCR_SECRET_KEY",
    ):
        monkeypatch.delenv(key, raising=False)


def opened(root, confirmed=False):
    app = create_app(root)
    client = TestClient(app)
    if confirmed:
        board, _ = seed_case(app.state.store)
        data = client.post("/api/poc/studies", json=create_payload(board)).json()
        return client, "/api/poc/studies/" + data["study"]["id"], data
    seed(app.state.store)
    return client, "/api/poc", client.post("/api/poc").json()


def picture():
    buf = BytesIO()
    Image.new("RGB", (80, 60), "#476c89").save(buf, format="PNG")
    return buf.getvalue()


def post(client, path, **kwargs):
    res = client.post(path, **kwargs)
    assert res.status_code == 200, res.text
    return res.json()


def test_discovery_constraints_batch_and_conflicts(tmp_path):
    client, path, data = opened(tmp_path)
    def search(surface, **fields):
        return post(client, path + "/materials/discover", json=dict(brief="", surface=surface, **fields))["items"]
    walls = search("wall", max_price=170, fire_class="B1", min_nrc=".8")
    assert walls[0]["id"] == "wall-acoustic" and walls[0]["matchTier"] == "exact"
    assert walls[0]["sourceKind"] == "wall_library"
    tighter = search("wall", max_price=100, fire_class="B1", min_nrc=".8")
    assert tighter and all(c["matchTier"] != "exact" for c in tighter)
    slip = search("floor", slip_grade="R11")
    assert any(c["id"] == "poc-tile-04" and c["matchTier"] == "exact" for c in slip)
    text_match = post(client, path + "/materials/discover", json={"surface":"ceiling", "brief":"铝格栅"})
    assert [c["id"] for c in text_match["items"]] == ["ceil-grid"]
    floors = search("floor", limit=100)
    assert len(floors) == len(set(c["id"] for c in floors)) > 3
    assert all(c["domain"] == "floor" for c in floors)
    assert any("Heradesign" in c["name"] for c in search("ceiling", limit=100))
    ids = [c["id"] for c in floors[:3]]
    zid = data["study"]["changes"]["selected_zone"]
    payload = {"materials":[{"material_id":mid} for mid in ids], "expected_revision":1, "bind_zone_id":zid, "compare":True}
    saved = post(client, path + "/materials", json=payload)
    assert saved["study"]["compare_ids"] == ids
    assert saved["study"]["changes"]["assignments"][zid] == ids[0]
    assert set(saved["study"]["pool_materials"]) == set(ids)
    assert saved["study"]["source"] == data["study"]["source"]
    assert client.post(path + "/materials", json=payload).status_code == 409
    assert client.delete(path + f"/materials/{ids[0]}?expected_revision=2").status_code == 409
    removed = client.delete(path + f"/materials/{ids[1]}?expected_revision=2").json()
    assert ids[1] not in removed["study"]["pool_materials"]
    assert ids[1] not in removed["spatial_inputs"]["floorRules"]


@pytest.mark.parametrize("confirmed", [False, True])
def test_floor_discovery_presets_and_ranked_fallback(tmp_path, confirmed):
    client, path, _ = opened(tmp_path, confirmed)
    briefs = [
        "80元以内 · 浅灰哑光防滑平替", "微水泥 / 石材感 · A级防火",
        "门厅 · 颗粒面 R11 防滑升级", "大规格 600×1200 浅暖灰", "80元以内 R11 防滑 A级防火",
    ]
    for brief in briefs:
        result = post(client, path + "/materials/discover", json={"brief": brief, "surface": "floor"})
        cards = result["items"]
        assert len({c["id"] for c in cards}) >= 3
        assert all(c["name"] and c["domain"] == "floor" for c in cards)
        tiers = [["exact", "quote", "alternative"].index(c["matchTier"]) for c in cards]
        assert tiers == sorted(tiers)
        assert bool(result["note"]) == any(tiers)
        if "80元" in brief:
            assert 0 < cards[0]["unitPrice"] <= 80
        if "600×1200" in brief:
            assert "600×1200" in cards[0]["spec"]
        if brief == briefs[1]:
            assert any("水泥" in c.get("familyName", "") or "石感" in c["materialType"] for c in cards)
        if "R11" in brief:
            assert any(c["slipGrade"] in ("R11", "R12") for c in cards)
    result = post(client, path + "/materials/discover", json={"surface":"floor", "brief":"100元以内 R11"})
    assert [(c["id"], c["matchTier"]) for c in result["items"][:2]] == [
        ("poc-tile-04", "exact"), ("pub-floor-trz01t-600x600", "quote")]
    assert result["items"][1]["unitPrice"] is None
    assert post(client, path + "/materials/discover", json={"surface":"floor", "brief":"80元以内", "limit":1})["items"][0]["matchTier"] == "exact"


@pytest.mark.parametrize("confirmed", [False, True])
def test_non_floor_discovery_presets(tmp_path, confirmed):
    client, path, _ = opened(tmp_path, confirmed)
    briefs = {
        "wall": [
            "40元以内 · 哑光乳胶漆平替", "微水泥 / 艺术涂料 · A级防火",
            "木饰面护墙板 · 暖木质感", "600×1200 浅灰墙砖 · 防潮易洁",
        ],
        "ceiling": [
            "60元以内 · 矿棉吸音板平替", "高吸声 NRC ≥ 0.70 · A级防火",
            "穿孔石膏吸音板 · 暗架模块", "金属铝扣板 · 600×600 模数",
        ],
    }
    for surface, presets in briefs.items():
        for brief in presets:
            cards = post(client, path + "/materials/discover", json={"brief": brief, "surface": surface})["items"]
            assert len({c["id"] for c in cards}) >= 3, (surface, brief, [c["id"] for c in cards])
            assert all(c["name"] and c["domain"] == surface for c in cards)
            if brief.startswith("金属铝扣板"):
                assert cards[0]["id"] == "ceil-aluminum"


@pytest.mark.parametrize("surface", ["floor", "wall", "ceiling"])
def test_catalog_browse_skips_live_sources(tmp_path, monkeypatch, surface):
    from server import poc_materials

    client, path, _ = opened(tmp_path)

    called = []

    def lookup(card):
        called.append(card["id"])
        return []

    monkeypatch.setattr(poc_materials, "live_sources", lookup)
    # Write the initial local candidate manifests before timing steady-state browsing.
    post(client, path + "/materials/discover", json={"surface": surface, "brief": ""})
    for brief in ("", "  "):
        start = perf_counter()
        result = post(client, path + "/materials/discover", json={"surface": surface, "brief": brief})
        # Allow for CI scheduling. The 50 ms target is measured over HTTP.
        assert perf_counter() - start < 0.5
        assert len(result["items"]) >= 3
    assert called == []


@pytest.mark.parametrize("confirmed", [False, True])
def test_discovered_study_tile_can_be_pinned_without_replacing_native_rules(tmp_path, confirmed):
    client, path, initial = opened(tmp_path, confirmed)
    response = post(client, path + "/materials/discover", json={"surface":"floor", "brief":"80元以内 浅灰哑光"})
    tile = response["items"][0]
    assert tile["id"] == "poc-tile-01" and tile["unitPrice"] == 80
    saved = post(client, path + "/materials", json={"expected_revision":1, "compare":True,
                 "materials":[{"material_id":tile["id"]}]})
    assert saved["study"]["compare_ids"] == [tile["id"]]
    assert saved["study"]["changes"]["assignments"] == initial["study"]["changes"]["assignments"]
    if confirmed:
        assert saved["spatial_inputs"]["floorRules"][tile["id"]]["unitPrice"] is None
    else:
        assert saved["spatial_inputs"]["floorRules"] == initial["spatial_inputs"]["floorRules"]


@pytest.mark.parametrize("confirmed", [False, True])
def test_intake_compare_then_explicit_apply(tmp_path, confirmed):
    client, path, initial = opened(tmp_path, confirmed)
    study = initial["study"]
    draft = post(client, path + "/materials/intake", files={"file":("terrazzo_tile_R11.png", picture(), "image/png")})
    mid = draft["id"]
    assert draft["unitPrice"] is None and draft["provenance"]["unitPrice"]["state"] == "pending"
    assert draft["referenceBasis"] and draft["fireClass"] == "unknown"
    for field in ("spec", "thickness", "fireRating", "packSizeM2"):
        assert draft["provenance"][field]["state"] == "pending"
        assert draft["categoryReference"][field] not in (None, "待补充")
        assert draft[field] in (None, "待补充")
    request = {"materials":[{"material_id":mid}], "expected_revision":study["revision"],
               "changes":study["changes"], "compare":True}
    saved = post(client, path + "/materials", json=request)["study"]
    assert mid in saved["pool_materials"] and saved["compare_ids"] == [mid]
    original = study["changes"]["assignments"]
    assert client.get(path).json()["study"]["changes"]["assignments"] == original
    zid = study["changes"]["selected_zone"]
    applied = post(client, path + "/materials", json={"expected_revision":saved["revision"],
                   "materials":[{"material_id":mid}], "bind_zone_id":zid})["study"]
    assert applied["changes"]["assignments"] == {**original, zid:mid}


@pytest.mark.parametrize("confirmed", [False, True])
@pytest.mark.parametrize("surface", ["floor", "wall", "ceiling"])
def test_swatch_binding_reopens_with_exact_parity(tmp_path, surface, confirmed):
    client, path, data = opened(tmp_path, confirmed)
    raw = picture()
    c = post(client, path + "/materials/intake", files={"file":("sample.png", raw, "image/png")},
             data={"surface":surface})
    assert c["color"] == "#476c89" and c["provenance"]["color"]["state"] == "vision"
    assert c["provenance"]["fireRating"]["state"] == "pending" and c["unitPrice"] is None
    zid = data["study"]["changes"]["selected_zone"]
    ref = {"material_id":c["id"], "name":"评审小样", "pack_size":"2.75", "unit_price":"19.95"}
    saved = post(client, path + "/materials", json={"expected_revision":1, "materials":[ref], "bind_zone_id":zid})
    row = next(r for r in saved["spatial"]["rows"] if r["id"] == c["applyToken"])
    assert zid in row["zoneIds"]
    count = (Decimal(row["requiredQuantity"]) / Decimal("2.75")).to_integral_value(rounding=ROUND_CEILING)
    assert Decimal(row["packCount"]) == count
    if not confirmed or surface != "floor":
        assert Decimal(row["amount"]) == (count * Decimal("2.75") * Decimal("19.95")).quantize(
            Decimal(".01"), rounding=ROUND_HALF_UP)
    else:
        # The frozen study only admits project quotes. A typed trial price cannot qualify.
        assert row["amount"] is None
    with TestClient(create_app(tmp_path)) as restarted:
        fresh = restarted.get(path).json()
        assert fresh["study"]["pool_materials"] == saved["study"]["pool_materials"]
        assert fresh["study"]["changes"] == saved["study"]["changes"]
        assert fresh["spatial"] == saved["spatial"]
        img = restarted.get(c["imageUrl"])
        assert img.headers["x-content-type-options"] == "nosniff"
        assert img.headers["content-type"] == "image/png"
        assert Image.open(BytesIO(img.content)).getpixel((0, 0)) == (71, 108, 137)
        check_js(fresh)


@pytest.mark.parametrize("surface", ["floor", "wall", "ceiling"])
def test_blank_price_and_unknown_pack_stay_pending(tmp_path, surface):
    client, path, data = opened(tmp_path)
    c = post(client, path + "/materials/intake", json={"filename":"anon.png", "surface":surface,
             "image":base64.b64encode(picture()).decode()})
    saved = post(client, path + "/materials", json={"materials":[{"material_id":c["id"]}],
             "expected_revision":1, "bind_zone_id":data["study"]["changes"]["selected_zone"]})
    row = next(r for r in saved["spatial"]["rows"] if r["id"] == c["id"])
    assert (row["unitPrice"], row["amount"], row["packCount"], row["status"]) == (None, None, None, "unpriced")
    assert saved["spatial"]["total"] is None
    assert "待补价" in client.get(path + "/export?expected_revision=2&spatial=true").content.decode("utf-8-sig")
    assert client.post(path + "/materials/intake", files={"file":("fake.png", b"invalid", "image/png")}).status_code == 422


def test_canvas_batch_binds_only_active_projection_and_preserves_source(tmp_path):
    client, path, original = opened(tmp_path, confirmed=True)
    study = original["study"]
    changes = study["changes"]
    zid = changes["selected_zone"]
    fields = ("id", "name", "points", "drawing_id", "drawing_revision", "page")
    zones = [{k:z[k] for k in fields} for z in original["replacement"]["board"]["zones"]]
    changes["canvas"] = {"zones":zones, "calibration":None}
    c = post(client, path + "/materials/discover", json={"surface":"floor", "brief":"iQ Optima", "limit":1})["items"][0]
    saved = post(client, path + "/materials", json={"expected_revision":1, "materials":[{"material_id":c["id"]}],
                 "changes":changes, "bind_zone_id":zid, "canvas":True})
    assert saved["study"]["source_sha256"] == study["source_sha256"]
    assert saved["study"]["source"] == study["source"]
    assert saved["study"]["changes"]["assignments"][zid] == c["id"]
    assert client.get(path).json()["study"]["changes"]["assignments"][zid] != c["id"]
    assert client.get(path + "?canvas=true").json()["spatial"] == saved["spatial"]
    assert client.get(path + f'/materials/{c["id"]}/swatch?workspace=demo').status_code == 404
    check_js(saved)


def test_label_recognition_and_matched_catalog_sources(tmp_path, monkeypatch):
    from server import material_intake
    client, path, _ = opened(tmp_path)
    monkeypatch.setattr(material_intake, "read_label", lambda image: "knauf-standard-12_5 2.75m²/箱 R11")
    c = post(client, path + "/materials/intake", files={"file":("sample.png", picture(), "image/png")}, data={"surface":"ceiling"})
    assert c["sourceUrl"].startswith("https://")
    assert c["provenance"]["sourceUrl"]["state"] == "researched"
    assert c["provenance"]["thickness"]["state"] == "researched"
    assert c["packSizeM2"] == 2.75 and c["provenance"]["packSizeM2"]["state"] == "vision"
    assert c["slipGrade"] == "R11" and c["provenance"]["slipGrade"]["state"] == "vision"
    assert c["unitPrice"] is None


def test_live_citation_and_provider_failure_fallback(tmp_path, monkeypatch):
    import httpx
    from server import material_discovery
    client, path, _ = opened(tmp_path)
    monkeypatch.setenv("TAVILY_API_KEY", "test-key")
    req = httpx.Request("POST", "https://api.tavily.com/search")
    result_url = "https://manufacturer.example/product-sheet"
    calls = []

    def lookup(*args, **kwargs):
        calls.append(kwargs["json"]["query"])
        assert kwargs["timeout"] == 3.5
        return httpx.Response(200, request=req, json={"results":[{"url":result_url, "title":"Product sheet"}]})

    monkeypatch.setattr(material_discovery.httpx, "post", lookup)
    floor_query = {"surface": "floor", "brief": "iQ Optima", "limit": 1}
    result = post(client, path + "/materials/discover", json=floor_query)
    c = result["items"][0]
    assert result["source"] == "联网目录" and c["sources"][-1]["url"] == result_url
    assert post(client, path + "/materials/discover", json=floor_query) == result
    assert len(calls) == 1
    saved = post(client, path + "/materials", json={"expected_revision":1, "materials":[{"material_id":c["id"]}]})
    assert saved["study"]["pool_materials"][c["id"]]["sources"] == c["sources"]

    def unavailable(*args, **kwargs):
        calls.append(kwargs["json"]["query"])
        return httpx.Response(503, request=req)

    monkeypatch.setattr(material_discovery.httpx, "post", unavailable)
    ceiling_query = {"surface": "ceiling", "brief": "Heradesign", "limit": 1}
    fallback = post(client, path + "/materials/discover", json=ceiling_query)
    assert fallback["source"] == "公开参考" and fallback["items"][0]["sourceUrl"]
    assert post(client, path + "/materials/discover", json=ceiling_query) == fallback
    assert len(calls) == 2


def test_provider_ocr_distinguishes_label_price_from_missing_price(tmp_path, monkeypatch):
    import httpx
    from server import material_intake

    client, path, _ = opened(tmp_path)
    monkeypatch.setenv("AURORA_VISION_API_KEY", "test-vision")
    def recognize(url, *, json, **kwargs):
        image = json["messages"][0]["content"][1]["image_url"]["url"]
        assert image.startswith("data:image/jpeg;base64,")
        return httpx.Response(200, request=httpx.Request("POST", url), json={"choices":[{"message":{
            "content":"墙面 2.75m²/桶 ¥19.95/m² B1 NRC 0.85"}}]})
    monkeypatch.setattr(material_intake.httpx, "post", recognize)
    c = post(client, path + "/materials/intake", files={"file":("label.png", picture(), "image/png")})
    assert c["domain"] == "wall" and c["provenance"]["domain"]["state"] == "vision"
    assert (c["unitPrice"], c["packSizeM2"], c["packUnit"], c["nrc"]) == (19.95, 2.75, "桶", "0.85")
    assert c["provenance"]["unitPrice"]["state"] == "vision"
    other = client.get(c["imageUrl"].replace("workspace=demo", "workspace=local"))
    assert other.status_code == 404


def test_patch_material_persists_and_recalculates(tmp_path):
    client, path, data = opened(tmp_path)
    rev = data["study"]["revision"]
    initial_total = Decimal(data["spatial"]["total"])

    res = client.patch(path + "/materials/poc-tile-01", json={
        "expected_revision": rev,
        "name": "浅灰哑光砖 · 工程定制版",
        "brand": "诺贝尔瓷砖",
        "material_type": "仿古瓷砖",
        "unit_price": "100",
        "fire_class": "A",
        "slip_grade": "R11",
    })
    assert res.status_code == 200
    body = res.json()
    assert body["material"]["name"] == "浅灰哑光砖 · 工程定制版"
    assert body["material"]["brand"] == "诺贝尔瓷砖"
    assert body["material"]["materialType"] == "仿古瓷砖"
    assert body["material"]["slipGrade"] == "R11"
    assert Decimal(body["spatial"]["total"]) > initial_total

    # Persisted on fresh GET and reflected in /discover
    fresh = client.get(path).json()
    assert fresh["study"]["pool_materials"]["poc-tile-01"]["brand"] == "诺贝尔瓷砖"
    discovered = post(client, path + "/materials/discover", json={"surface": "floor", "brief": ""})["items"]
    edited = next(item for item in discovered if item["id"] == "poc-tile-01")
    assert edited["name"] == "浅灰哑光砖 · 工程定制版"
    assert edited["unitPrice"] == 100.0

    # Clearing price sets 待补价 and marks spatial total as None
    rev2 = fresh["study"]["revision"]
    unpriced = client.patch(path + "/materials/poc-tile-01", json={
        "expected_revision": rev2,
        "unit_price": None,
    })
    assert unpriced.status_code == 200
    u_body = unpriced.json()
    assert u_body["material"]["unitPrice"] is None
    assert u_body["material"]["priceBasis"] == "待补价"
    assert u_body["spatial"]["total"] is None


def test_manufacturer_aliases_and_cross_surface_hints(tmp_path):
    client, path, _ = opened(tmp_path)

    # Bilingual aliases hit local official catalog entries in L1 local_only mode
    marco = post(client, path + "/materials/discover", json={"surface": "floor", "brief": "marcopolo", "local_only": True})
    assert marco["items"] and any("马可波罗" in c["brand"] for c in marco["items"])
    assert marco["detectedBrand"]["id"] == "marcopolo"
    assert marco["detectedBrand"]["inLocalCatalog"] is True

    interface = post(client, path + "/materials/discover", json={"surface": "floor", "brief": "英特飞", "local_only": True})
    assert interface["items"] and any(c["brand"] == "Interface" for c in interface["items"])

    egger = post(client, path + "/materials/discover", json={"surface": "wall", "brief": "爱格", "local_only": True})
    assert egger["items"] and any(c["brand"] == "EGGER" for c in egger["items"])

    # Searching a wall/ceiling manufacturer under "floor" yields cross-surface hints instead of a dead end
    nippon_on_floor = post(client, path + "/materials/discover", json={"surface": "floor", "brief": "nippon", "local_only": True})
    assert nippon_on_floor["items"] == []
    assert nippon_on_floor["detectedBrand"]["id"] == "nippon"
    assert any(h["surface"] == "wall" and h["count"] >= 1 for h in nippon_on_floor["crossSurfaceHits"])

    knauf_on_floor = post(client, path + "/materials/discover", json={"surface": "floor", "brief": "knauf", "local_only": True})
    assert knauf_on_floor["items"] == []
    assert {h["surface"] for h in knauf_on_floor["crossSurfaceHits"]} >= {"wall", "ceiling"}


def test_live_manufacturer_verified_urls_fire_cites_and_enrich(tmp_path, monkeypatch):
    import json as _json
    import httpx
    from server import manufacturer_search

    client, path, data = opened(tmp_path)
    monkeypatch.setenv("OPENAI_API_KEY", "test-openai")
    monkeypatch.setenv("GEMINI_API_KEY", "test-gemini")

    # Mock URL reachability: real PDF + nabel + yoyucn homepage = 200; hallucinated deep link = 404!
    def fake_verify(urls):
        out = {}
        for u in urls:
            if "dead-404" in u or "/product/spc/2101.html" in u:
                out[u] = {"ok": False, "status": 404, "finalUrl": u, "isPdf": False}
            else:
                out[u] = {"ok": True, "status": 200, "finalUrl": u, "isPdf": u.lower().endswith(".pdf")}
        return out

    monkeypatch.setattr(manufacturer_search, "verify_urls", fake_verify)

    calls = []

    def fake_post(url, **kwargs):
        calls.append(url)
        req = httpx.Request("POST", url)
        if "api.openai.com" in url:
            body_text = kwargs["json"]["input"]
            assert "site:yoyucn.com" in body_text or "永裕" in body_text
            items_json = _json.dumps([
                {
                    "name": "高耐重竹地板",
                    "brand": "永裕家居 YOYU",
                    "sku": "YOYU-B01",
                    "materialType": "重竹地板",
                    "materialComposition": "高密度碳化重竹纤维压制",
                    "spec": "1850×135 mm",
                    "thickness": "14 mm",
                    "packSizeM2": 1.498,
                    "packUnit": "箱",
                    "unitPrice": None,
                    "priceRangeNote": "¥165–240/m²",
                    "priceCite": "广材网公开参考",
                    "priceSourceUrl": "https://www.gldjc.com/scj/bamboo",
                    "fireRating": "B1级",
                    "fireStandard": "GB 8624-2012",
                    "fireCite": "GB 8624-2012 B1级，引自永裕官方技术手册 PDF",
                    "fireCiteUrl": "https://www.yoyucn.com/docs/bamboo-tds.pdf",
                    "slipGrade": "优（应被过滤）",
                    "colorHex": "#9E7E5D",
                    "finishes": [
                        {"label": "原色本竹", "code": "YY-01", "color": "#C9AD82", "grain": "wood", "feelNote": "哑光竹纹"},
                        {"label": "中碳暖棕", "code": "YY-02", "color": "#9E7E5D", "grain": "wood", "feelNote": "碳化重竹"},
                        {"label": "深碳咖啡", "code": "YY-03", "color": "#5C4532", "grain": "wood", "feelNote": "深碳高耐"},
                    ],
                    "brochureUrl": "https://www.yoyucn.com/docs/bamboo-tds.pdf",
                    "brochureTitle": "永裕竹地板官方样本册 PDF",
                    "url": "https://www.yoyucn.com/product/spc/2101.html",  # Hallucinated 404! Must be dropped!
                },
                {
                    "name": "未引证样板",
                    "brand": "永裕家居 YOYU",
                    "spec": "1220×180 mm",
                    "fireRating": "B1级",  # No standard / no cite -> must be downgraded to unverified!
                    "url": "https://www.yoyucn.com/",
                },
            ], ensure_ascii=False)
            return httpx.Response(200, request=req, json={
                "output": [{
                    "content": [{
                        "type": "output_text",
                        "text": f"```json\n{items_json}\n```",
                        "annotations": [
                            {"type": "url_citation", "url": "https://www.yoyucn.com/docs/bamboo-tds.pdf?utm_source=openai", "title": "永裕手册 PDF"},
                            {"type": "url_citation", "url": "https://www.gldjc.com/scj/bamboo", "title": "广材网"},
                        ],
                    }]
                }]
            })
        raise AssertionError(f"Unexpected URL: {url}")

    monkeypatch.setattr(manufacturer_search.httpx, "post", fake_post)

    # L1 local_only does NOT trigger live search
    l1 = post(client, path + "/materials/discover", json={"surface": "floor", "brief": "永裕", "local_only": True})
    assert l1["items"] == [] and len(calls) == 0
    assert l1["detectedBrand"]["officialDomain"] == "yoyucn.com"

    # L2 live: OpenAI primary + URL verifier drops 404 link + preserves PDF brochure + explicit fire cite + colorways + price range
    l2 = post(client, path + "/materials/discover", json={"surface": "floor", "brief": "永裕", "live": True})
    assert len(calls) == 1
    assert l2["liveMeta"]["provider"] == "openai" and l2["liveMeta"]["cacheHit"] is False
    assert l2["liveMeta"]["droppedUrlCount"] >= 1
    card = l2["items"][0]
    assert card["sourceKind"] == "web_manufacturer"
    assert all("/product/spc/2101.html" not in s["url"] for s in card["sources"])
    assert card["brochureUrl"] == "https://www.yoyucn.com/docs/bamboo-tds.pdf"
    assert card["priceRangeNote"] == "¥165–240/m²"
    assert card["unitPrice"] is None  # Still honest for exact BOQ math!
    assert card["fireEvidence"] == "cited" and "GB 8624-2012" in card["fireRating"]
    assert card["provenance"]["fireRating"]["state"] == "researched"
    assert card["slipGrade"] == "unknown"  # Garbage text rejected
    assert len(card["finishes"]) == 3

    # Uncited fire rating must be honestly flagged unverified/pending!
    uncited = l2["items"][1]
    assert uncited["fireEvidence"] == "unverified"
    assert uncited["provenance"]["fireRating"]["state"] == "pending"

    # Second L2 call hits disk cache (0 additional calls)
    l2_cached = post(client, path + "/materials/discover", json={"surface": "floor", "brief": "永裕", "live": True})
    assert len(calls) == 1 and l2_cached["liveMeta"]["cacheHit"] is True

    # Commit web_manufacturer card into study pool and bind to a room
    zid = data["study"]["changes"]["selected_zone"]
    saved = post(client, path + "/materials", json={
        "expected_revision": data["study"]["revision"],
        "materials": [{"material_id": card["id"]}],
        "bind_zone_id": zid,
        "compare": True,
    })
    assert card["id"] in saved["study"]["pool_materials"]
    assert saved["study"]["changes"]["assignments"][zid] == card["id"]

    # After restart, L1 local_only immediately finds persisted v2 web card offline
    with TestClient(create_app(tmp_path)) as restarted:
        offline_l1 = post(restarted, path + "/materials/discover", json={"surface": "floor", "brief": "yoyu", "local_only": True})
        assert any(c["id"] == card["id"] for c in offline_l1["items"])
        assert len(calls) == 1

    # OpenAI 503 -> Gemini fallback + /enrich fills missing boxes on a local catalog card
    def openai_fail_gemini_ok(url, **kwargs):
        calls.append(url)
        req = httpx.Request("POST", url)
        if "api.openai.com" in url:
            return httpx.Response(503, request=req)
        payload_json = _json.dumps({
            "priceRangeNote": "¥130–185/m²",
            "priceCite": "造价通参考价",
            "priceSourceUrl": "https://www.zjtcn.com/tile",
            "fireRating": "A1fl",
            "fireStandard": "GB 8624-2012",
            "fireCite": "GB 8624-2012 A1级不燃",
            "fireCiteUrl": "https://1295.marcopolo.com.cn/tds.pdf",
            "brochureUrl": "https://1295.marcopolo.com.cn/tds.pdf",
            "brochureTitle": "马可波罗产品参数手册 PDF",
            "finishes": [
                {"label": "浅灰水泥", "code": "PT-01", "color": "#B8B8B2", "grain": "matte"},
                {"label": "中灰水泥", "code": "PT-02", "color": "#808388", "grain": "matte"},
            ],
        }, ensure_ascii=False)
        return httpx.Response(200, request=req, json={
            "candidates": [{"content": {"parts": [{"text": payload_json}]}}]
        })

    monkeypatch.setattr(manufacturer_search.httpx, "post", openai_fail_gemini_ok)
    enrich_res = post(client, path + "/materials/pub-floor-rebirth-600-600/enrich")
    assert enrich_res["meta"]["ok"] is True
    assert enrich_res["meta"]["provider"] == "gemini"
    assert enrich_res["material"]["priceRangeNote"] == "¥130–185/m²"
    assert enrich_res["material"]["fireEvidence"] == "cited"
    assert enrich_res["material"]["brochureUrl"] == "https://1295.marcopolo.com.cn/tds.pdf"
    # Enriched fields persist in subsequent L1 /discover!
    after_enrich = post(client, path + "/materials/discover", json={"surface": "floor", "brief": "Rebirth", "local_only": True})
    hit = next(i for i in after_enrich["items"] if i["id"] == "pub-floor-rebirth-600-600")
    assert hit["priceRangeNote"] == "¥130–185/m²" and hit["fireEvidence"] == "cited"


def test_direct_url_pdf_import_and_verbatim_pdf_verifier(tmp_path, monkeypatch):
    """Direct URL/PDF brochure import + verbatim pdfplumber fire/slip/pack upgrade + SSRF block."""
    from server import manufacturer_search

    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    monkeypatch.delenv("AURORA_SKIP_URL_VERIFY", raising=False)

    client, path, _ = opened(tmp_path)

    # 1. SSRF / localhost URL must be rejected cleanly with 422
    bad = client.post(path + "/materials/import-url", json={"url": "http://127.0.0.1:8767/secret", "surface": "floor"})
    assert bad.status_code == 422

    # 2. Direct PDF brochure import (even offline without LLM key!) extracts verbatim fire/slip/pack facts
    pdf_url = "https://www.moso-bamboo.com/wp-content/uploads/TDS_Bamboo_Floor.pdf"
    sample_pdf_text = (
        "MOSO High Density Bamboo Flooring Technical Data Sheet\n"
        "Dimensions: 1850 x 137 x 14 mm\n"
        "Reaction to fire: EN 13501-1 Bfl-s1\n"
        "Slip resistance: DIN 51130 R10\n"
        "Packaging: 1.52 m2/box\n"
    )
    monkeypatch.setattr(
        manufacturer_search,
        "_probe_url",
        lambda u: {"ok": True, "status": 200, "finalUrl": u, "isPdf": u.endswith(".pdf")},
    )
    monkeypatch.setattr(manufacturer_search, "extract_pdf_text_snippet", lambda u, max_pages=6: sample_pdf_text)

    imported = post(client, path + "/materials/import-url", json={"url": pdf_url, "surface": "floor"})
    assert imported["meta"]["ok"] is True and imported["meta"]["isPdf"] is True
    card = imported["material"]
    assert card["brochureUrl"] == pdf_url
    assert card["fireEvidence"] == "cited" and "Bfl-s1" in card["fireRating"] and "EN 13501-1" in card["fireRating"]
    assert card["slipGrade"] == "R10" and card["slipEvidence"] == "cited"
    assert card["packSizeM2"] == 1.52
    assert card["provenance"]["fireRating"]["state"] == "researched"

    # 3. verify_pdf_facts_on_card directly upgrades an uncited card backed by a verified PDF brochure
    uncited_card = {
        "id": "web-floor-test123",
        "domain": "floor",
        "brochureUrl": pdf_url,
        "sources": [{"url": pdf_url, "isPdf": True}],
        "fireClass": "B1",
        "fireRating": "B1",
        "fireEvidence": "unverified",
        "slipGrade": "unknown",
        "slipEvidence": "unknown",
        "packSizeM2": None,
        "packUnit": "待补充",
        "provenance": {},
    }
    upgraded = manufacturer_search.verify_pdf_facts_on_card(uncited_card)
    assert "防火等级(原文核验)" in upgraded
    assert uncited_card["fireEvidence"] == "cited"
    assert uncited_card["slipGrade"] == "R10" and uncited_card["slipEvidence"] == "cited"
    assert uncited_card["packSizeM2"] == 1.52


def test_unified_pdf_and_oekobaudat_knowledge_base_integration(tmp_path, monkeypatch):
    """Verify official PDF brochure KB + ÖKOBAUDAT EN 15804 EPD KB + bSDD stats + live open-epd route."""
    from server import poc_materials

    client, path, data = opened(tmp_path)

    # 1. Knowledge base stats endpoint reports both PDF & Open EPD stores + bSDD URIs
    stats_res = client.get(path + "/materials/knowledge/stats")
    assert stats_res.status_code == 200, stats_res.text
    stats = stats_res.json()
    assert stats["pdfKnowledge"]["total"] >= 10
    assert stats["openKnowledge"]["total"] >= 30
    assert stats["openKnowledge"]["withEpdCount"] >= 25
    assert "FireRating" in stats["bsddProperties"]["fireRating"]["uri"]

    # 2. L1 local_only browse across all 3 surfaces returns unified catalog + PDF KB + Open EPD cards
    for surface in ("floor", "wall", "ceiling"):
        res = post(client, path + "/materials/discover", json={"surface": surface, "brief": "", "limit": 100, "local_only": True})
        kinds = {i["sourceKind"] for i in res["items"]}
        assert "pdf_knowledge" in kinds, (surface, kinds)
        assert "open_epd" in kinds, (surface, kinds)
        # Every PDF KB card has a real brochure PDF link and bSDD alignment
        pdf_cards = [i for i in res["items"] if i["sourceKind"] == "pdf_knowledge"]
        assert all(c.get("brochureUrl", "").startswith("https://") for c in pdf_cards)
        assert all(c["unitPrice"] is None for c in pdf_cards)

    # 3. Committing an open_epd or pdf_knowledge card into the study pool works cleanly
    floor_items = post(client, path + "/materials/discover", json={"surface": "floor", "brief": "", "limit": 100, "local_only": True})["items"]
    pdf_card = next(i for i in floor_items if i["sourceKind"] == "pdf_knowledge")
    epd_card = next(i for i in floor_items if i["sourceKind"] == "open_epd")
    committed = post(client, path + "/materials", json={
        "expected_revision": data["study"]["revision"],
        "materials": [{"material_id": pdf_card["id"]}, {"material_id": epd_card["id"]}],
        "compare": True,
    })
    assert pdf_card["id"] in committed["study"]["pool_materials"]
    assert epd_card["id"] in committed["study"]["pool_materials"]

    # 4. Live /open-epd/search route returns normalized cards and remembers manifests
    monkeypatch.setattr(poc_materials, "search_oekobaudat_live", lambda q, surface, limit=6: [epd_card])
    live_epd = client.get(path + "/materials/open-epd/search", params={"q": "parquet", "surface": "floor", "limit": 3})
    assert live_epd.status_code == 200, live_epd.text
    assert live_epd.json()["count"] == 1 and live_epd.json()["items"][0]["id"] == epd_card["id"]


def test_bilingual_epd_search_sends_english_terms_to_nodes(tmp_path, monkeypatch):
    from server import knowledge_base

    assert knowledge_base.translate_epd_query("矿棉板") == ("mineral ceiling", True)
    assert knowledge_base.translate_epd_query("PVC") == ("vinyl floor", True)
    assert knowledge_base.translate_epd_query("parquet") == ("parquet", False)
    assert knowledge_base.translate_epd_query("未知饰面") == ("未知饰面", False)
    calls = []

    def node_search(node, q, surface, **kwargs):
        calls.append((node, q, surface))
        return []

    monkeypatch.setattr(knowledge_base, "_query_single_epd_node", node_search)
    client, path, _ = opened(tmp_path)
    response = client.get(path + "/materials/open-epd/search", params={"q": "矿棉板", "surface": "ceiling"})
    assert response.status_code == 200
    assert response.json()["translatedQuery"] == "mineral ceiling"
    assert set(calls) == {(node, "mineral ceiling", "ceiling") for node in knowledge_base.EPD_NODES}


def test_team_private_library_batch_import_xlsx_csv_and_local_pdf(tmp_path):
    """Verify template download, .xlsx/.csv price sheet import, local supplier PDF parsing, L1 discovery, pricing & delete."""
    import openpyxl
    from reportlab.pdfgen.canvas import Canvas

    client, path, data = opened(tmp_path)

    # 1. Template CSV download works and opens cleanly as UTF-8-SIG
    tpl = client.get(path + "/materials/team/template")
    assert tpl.status_code == 200
    assert tpl.content.startswith(b"\xef\xbb\xbf")
    assert "诺贝尔" in tpl.content.decode("utf-8-sig")

    # 2. Build an .xlsx price sheet in memory (Chinese headers + mixed surfaces)
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(["材料名称", "品牌", "部位", "规格尺寸", "厚度", "单价(元/m²)", "每箱面积(m²)", "包装单位", "防火等级", "防滑等级", "备注"])
    ws.append(["马可波罗 华东集采哑光砖", "马可波罗", "地面", "600×1200 mm", "10", "118", "1.44", "箱", "A1fl", "R10", "2026年度框架价"])
    ws.append(["多乐士 臻彩墙面哑光漆", "多乐士", "墙面", "18L/桶", "0.15 mm", "28", "80", "桶", "A级", "", "协议价含税"])
    xlsx_buf = BytesIO()
    wb.save(xlsx_buf)
    xlsx_bytes = xlsx_buf.getvalue()

    # 3. Build a realistic local supplier PDF datasheet in memory
    pdf_buf = BytesIO()
    c = Canvas(pdf_buf)
    c.drawString(72, 740, "Nobel Porcelain Tile Technical Datasheet")
    c.drawString(72, 710, "Dimensions: 600x1200 mm  Thickness: 9.5 mm")
    c.drawString(72, 680, "Fire reaction: EN 13501-1 A1fl  Slip resistance: DIN 51130 R11")
    c.drawString(72, 650, "Packaging: 1.44 m2/box")
    c.save()
    pdf_bytes = pdf_buf.getvalue()

    # 4. Dry-run preview parses both .xlsx and .pdf without persisting
    preview = client.post(
        path + "/materials/import-batch",
        data={"surface": "floor", "dry_run": "true"},
        files=[
            ("files", ("vendor-2026.xlsx", xlsx_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")),
            ("files", ("Nobel_R11_TDS.pdf", pdf_bytes, "application/pdf")),
        ],
    )
    assert preview.status_code == 200, preview.text
    pjson = preview.json()
    assert pjson["dryRun"] is True
    assert pjson["summary"]["parsedCount"] == 3
    assert client.get(path + "/materials/knowledge/stats").json()["teamPrivate"]["total"] == 0

    docs = tmp_path / "team_library" / "docs"
    assert not docs.exists()
    invalid_batch = client.post(path + "/materials/import-batch", files=[
        ("files", ("supplier.pdf", pdf_bytes, "application/pdf")),
        ("files", ("invalid.pdf", b"not a PDF", "application/pdf")),
    ])
    assert invalid_batch.status_code == 422
    assert not docs.exists()

    # 5. Real import persists all 3 items into team private library
    saved = client.post(
        path + "/materials/import-batch",
        data={"surface": "floor", "dry_run": "false"},
        files=[
            ("files", ("vendor-2026.xlsx", xlsx_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")),
            ("files", ("Nobel_R11_TDS.pdf", pdf_bytes, "application/pdf")),
        ],
    )
    assert saved.status_code == 200, saved.text
    sjson = saved.json()
    assert sjson["summary"]["saved"]["added"] == 3
    assert client.get(path + "/materials/knowledge/stats").json()["teamPrivate"]["total"] == 3

    # Verify PDF card extracted verbatim fire/slip/pack facts
    pdf_card = next(it for it in sjson["items"] if "Nobel" in it["name"])
    assert pdf_card["fireEvidence"] == "cited" and "A1fl" in pdf_card["fireRating"]
    assert pdf_card["slipGrade"] == "R11" and pdf_card["slipEvidence"] == "cited"
    assert pdf_card["packSizeM2"] == 1.44
    doc_id = hashlib.sha256(pdf_bytes).hexdigest()[:16]
    url = f"/api/poc/materials/team/docs/{doc_id}.pdf"
    assert pdf_card["brochureUrl"] == pdf_card["sourceUrl"] == pdf_card["sources"][0]["url"] == url
    assert pdf_card["sources"][0]["isPdf"] is True
    assert (docs / f"{doc_id}.pdf").read_bytes() == pdf_bytes
    reopened = TestClient(create_app(tmp_path))
    pdf_response = reopened.get(url)
    assert pdf_response.status_code == 200
    assert pdf_response.headers["content-type"] == "application/pdf"
    assert pdf_response.headers["x-content-type-options"] == "nosniff"
    assert pdf_response.content == pdf_bytes
    discover = post(reopened, path + "/materials/discover",
                    json={"surface": "floor", "brief": pdf_card["name"], "local_only": True})
    stored_card = next(item for item in discover["items"] if item["id"] == pdf_card["id"])
    assert stored_card["brochureUrl"] == url
    from server.team_library import merge_team_cards
    price_row = {**pdf_card, "sources": [{"title": "更新报价表"}], "sourceUrl": None, "brochureUrl": None}
    merged, = merge_team_cards([pdf_card, price_row])
    assert merged["brochureUrl"] == merged["sourceUrl"] == merged["sources"][0]["url"] == url
    for invalid in ("abc", doc_id.upper(), "0" * 16, "%2e%2e%2fmaterials", "%2e%2e%5cmaterials"):
        assert reopened.get(f"/api/poc/materials/team/docs/{invalid}.pdf").status_code == 404

    # 6. L1 discovery immediately returns team_private cards & supports exact room pricing!
    floor_disc = post(client, path + "/materials/discover", json={"surface": "floor", "brief": "马可波罗 华东集采", "local_only": True})
    team_tile = next(it for it in floor_disc["items"] if it["sourceKind"] == "team_private" and "华东集采" in it["name"])
    assert team_tile["unitPrice"] == 118.0 and team_tile["packSizeM2"] == 1.44

    zid = data["study"]["changes"]["selected_zone"]
    bound = post(client, path + "/materials", json={
        "expected_revision": data["study"]["revision"],
        "materials": [{"material_id": team_tile["id"]}],
        "bind_zone_id": zid,
    })
    row = next(r for r in bound["spatial"]["rows"] if r["id"] == team_tile["id"])
    assert row["unitPrice"] == "118" and row["amount"] is not None

    # 7. Delete a team item and confirm count drops
    del_res = client.delete(path + f"/materials/team/{pdf_card['id']}")
    assert del_res.status_code == 200
    assert del_res.json()["teamPrivate"]["total"] == 2
    assert client.get(path + "/materials/knowledge/stats").json()["teamPrivate"]["total"] == 2
    assert client.delete(path + f"/materials/team/{pdf_card['id']}").status_code == 404


def test_codex_review_regressions_workspace_isolation_security_parsing_and_patch_contracts(tmp_path):
    """Lock in all Codex P0/P1/P2 review fixes for team_library, poc_materials, and knowledge_base."""
    from server import knowledge_base, team_library

    app = create_app(tmp_path)
    with TestClient(app) as client:
        # Open BOTH a confirmed local study and a demo study against the same store.root
        board, _ = seed_case(app.state.store)
        local_study = client.post("/api/poc/studies", json=create_payload(board)).json()
        local_path = f"/api/poc/studies/{local_study['study']['id']}"
        seed(app.state.store)
        demo_study = client.post("/api/poc").json()
        demo_path = "/api/poc"

        # P2-9 + P1-12: English Name/PackSizeM2, Chinese 材料单价/材料类型, and strict money parsing (.75, -8.5, 80-120, USD/box)
        csv_en = (
            "Name,Brand,PackSizeM2,UnitPrice\n"
            "Alpha Tile,Nobel,1.44,.75\n"
            "Beta Tile,Nobel,1.44,-8.50\n"
            "Gamma Tile,Nobel,1.44,80-120\n"
            "Delta Tile,Nobel,1.44,USD 8/box\n"
        ).encode("utf-8")
        csv_zh = "材料名称,材料类型,材料单价\n塞尚灰砖,哑光瓷砖,128元/m²\n".encode("utf-8")

        imp = client.post(
            local_path + "/materials/import-batch?workspace=local",
            data={"surface": "floor", "dry_run": "false"},
            files=[
                ("files", ("en-prices.csv", csv_en, "text/csv")),
                ("files", ("zh-prices.csv", csv_zh, "text/csv")),
            ],
        )
        assert imp.status_code == 200, imp.text
        ij = imp.json()
        by_name = {it["name"]: it for it in ij["items"]}
        assert by_name["Alpha Tile"]["unitPrice"] == 0.75 and by_name["Alpha Tile"]["packSizeM2"] == 1.44
        assert by_name["Beta Tile"]["unitPrice"] is None
        assert by_name["Gamma Tile"]["unitPrice"] is None
        assert by_name["Delta Tile"]["unitPrice"] is None
        assert by_name["塞尚灰砖"]["unitPrice"] == 128.0 and by_name["塞尚灰砖"]["materialType"] == "哑光瓷砖"
        assert len(ij["warnings"]) >= 3

        # P0-1: Workspace isolation (local vs demo)
        assert client.get(local_path + "/materials/knowledge/stats?workspace=local").json()["teamPrivate"]["total"] == 5
        assert client.get(demo_path + "/materials/knowledge/stats?workspace=demo").json()["teamPrivate"]["total"] == 0
        demo_items = post(client, demo_path + "/materials/discover", json={"surface": "floor", "brief": "塞尚灰砖", "local_only": True})["items"]
        assert not any(it["sourceKind"] == "team_private" for it in demo_items)
        zh_id = by_name["塞尚灰砖"]["id"]
        assert client.delete(demo_path + f"/materials/team/{zh_id}?workspace=demo").status_code == 404

        # P2-11: Corrupt .xlsx returns clean 422 instead of 500 BadZipFile
        bad_xlsx = client.post(
            demo_path + "/materials/import-batch",
            data={"surface": "floor", "dry_run": "true"},
            files=[("files", ("broken.xlsx", b"not-a-zip-file", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"))],
        )
        assert bad_xlsx.status_code == 422

        # P1-1: Path traversal material IDs rejected on PATCH and enrich
        assert client.patch(demo_path + "/materials/..%5Cescape", json={"expected_revision": 1, "name": "x"}).status_code == 422
        assert client.post(demo_path + "/materials/..%5Cescape/enrich").status_code == 422

        # P1-15 + P1-16 + P1-2: PATCH nrc stays string, slip_grade=None normalizes to "unknown",
        # name-only PATCH preserves priceBasis, changing slip clears old citation, and 409 writes no side effects
        ceil_res = post(client, demo_path + "/materials/discover", json={"surface": "ceiling", "brief": "", "local_only": True})["items"]
        ceil_card = ceil_res[0]
        patched_ceil = client.patch(
            demo_path + f"/materials/{ceil_card['id']}",
            json={"expected_revision": demo_study["study"]["revision"], "nrc": "0.75"},
        )
        assert patched_ceil.status_code == 200, patched_ceil.text
        assert patched_ceil.json()["material"]["nrc"] == "0.75"
        assert isinstance(patched_ceil.json()["material"]["nrc"], str)

        # Cited R10 card -> change slip_grade to R12 invalidates citation; null normalizes safely
        cited_floor = "pub-floor-trz01n-600x1200"
        rev = patched_ceil.json()["study"]["revision"]
        p_slip = client.patch(demo_path + f"/materials/{cited_floor}", json={"expected_revision": rev, "slip_grade": "R12"})
        assert p_slip.status_code == 200, p_slip.text
        assert p_slip.json()["material"]["slipEvidence"] == "unknown"
        assert p_slip.json()["material"]["slipCite"] is None
        rev = p_slip.json()["study"]["revision"]
        p_null = client.patch(demo_path + f"/materials/{cited_floor}", json={"expected_revision": rev, "slip_grade": None})
        assert p_null.status_code == 200, p_null.text
        assert p_null.json()["material"]["slipGrade"] == "unknown"
        # Discovery with R10 constraint must not crash on normalized card
        post(client, demo_path + "/materials/discover", json={"surface": "floor", "brief": "R10", "local_only": True})

        # Name-only edit on team card preserves priceBasis; stale revision 409 does not mutate team_library
        loc_rev = local_study["study"]["revision"]
        assert client.patch(
            local_path + f"/materials/{zh_id}?workspace=local",
            json={"expected_revision": loc_rev + 99, "name": "Should Not Persist"},
        ).status_code == 409
        assert any(it["name"] == "塞尚灰砖" for it in team_library.load_team_materials(tmp_path, "local"))
        p_name = client.patch(
            local_path + f"/materials/{zh_id}?workspace=local",
            json={"expected_revision": loc_rev, "name": "塞尚灰砖 升级版"},
        )
        assert p_name.status_code == 200, p_name.text
        assert p_name.json()["material"]["priceBasis"] == "团队报价表"

        # P1-4: Corrupt materials.json fails closed instead of silently wiping library
        team_library._team_file(tmp_path, "local").write_text("{corrupt-json", encoding="utf-8")
        fail_save = client.post(
            local_path + "/materials/import-batch?workspace=local",
            data={"surface": "floor", "dry_run": "false"},
            files=[("files", ("zh-prices.csv", csv_zh, "text/csv"))],
        )
        assert fail_save.status_code == 422

    # P1-21: ÖKOBAUDAT EPD parser prefers A1-A3 over A1 alone and ignores incomplete A1-only module
    def _mock_epd(anies):
        return {
            "processInformation": {"dataSetInformation": {"name": {"baseName": [{"lang": "en", "value": "Ceramic Floor Tile"}]}}},
            "exchanges": {"exchange": [{"referenceFlow": True, "meanAmount": 1, "flowProperties": [{"referenceFlowProperty": True, "referenceUnit": "m2"}]}]},
            "LCIAResults": {"LCIAResult": [{"referenceToLCIAMethodDataSet": {"shortDescription": [{"lang": "en", "value": "GWP-total"}]}, "other": {"anies": anies}}]},
        }

    c_both = knowledge_base._parse_oekobaudat_detail(
        _mock_epd([{"module": "A1", "value": "3.0"}, {"module": "A1-A3", "value": "7.5"}]),
        uuid="u-both", surface="floor", category_zh="瓷砖", swatch_hex="#AAA099", grain="matte",
    )
    assert c_both["epdGwpA1A3"] == 7.5
    c_only_a1 = knowledge_base._parse_oekobaudat_detail(
        _mock_epd([{"module": "A1", "value": "3.0"}]),
        uuid="u-a1", surface="floor", category_zh="瓷砖", swatch_hex="#AAA099", grain="matte",
    )
    assert c_only_a1["epdGwpA1A3"] is None
    c_sum = knowledge_base._parse_oekobaudat_detail(
        _mock_epd([{"module": "A1", "value": "1.5"}, {"module": "A2", "value": "2.0"}, {"module": "A3", "value": "2.5"}]),
        uuid="u-sum", surface="floor", category_zh="瓷砖", swatch_hex="#AAA099", grain="matte",
    )
    assert c_sum["epdGwpA1A3"] == 6.0
    c_nan = knowledge_base._parse_oekobaudat_detail(
        _mock_epd([{"module": "A1-A3", "value": "NaN"}]),
        uuid="u-nan", surface="floor", category_zh="瓷砖", swatch_hex="#AAA099", grain="matte",
    )
    assert c_nan["epdGwpA1A3"] is None


def test_codex_round2_rename_preserves_quotes_ceiling_packs_header_units_and_preflight(tmp_path):
    """Lock in Codex Round-2 fixes: rename preserves frozen pack quotes & ceiling modules, header units, SKU IDs, preflight."""
    from server import team_library

    app = create_app(tmp_path)
    with TestClient(app) as client:
        # 1. Confirmed floor selection rename preserves frozen quote identity & amount
        board, _ = seed_case(app.state.store)
        created = client.post("/api/poc/studies", json=create_payload(board)).json()
        sid = created["study"]["id"]
        loc_path = f"/api/poc/studies/{sid}"
        sel_key = next(iter(created["study"]["selections"]))
        orig_sel = created["study"]["selections"][sel_key]
        orig_total = created["spatial"]["total"]
        renamed = client.patch(
            loc_path + f"/materials/{sel_key}?workspace=local",
            json={"expected_revision": created["study"]["revision"], "name": "重命名冻结主材"},
        )
        assert renamed.status_code == 200, renamed.text
        rj = renamed.json()
        assert rj["study"]["selections"][sel_key]["identity"] == orig_sel["identity"]
        assert rj["study"]["selections"][sel_key]["quote"] == orig_sel["quote"]
        assert rj["spatial"]["total"] == orig_total

        # 2. Native ceiling rename preserves panelsPerPack for 600x1200 module
        seed(app.state.store)
        demo = client.post("/api/poc").json()
        zid = demo["study"]["changes"]["selected_zone"]
        cfg = demo["study"]["changes"]["spatial_config"]
        cfg["ceilings"][zid]["moduleSize"] = "600×1200 mm"
        updated_mod = client.patch("/api/poc", json={"expected_revision": demo["study"]["revision"], "changes": demo["study"]["changes"]}).json()
        orig_ceil_row = next(r for r in updated_mod["spatial"]["rows"] if r["surface"] == "ceiling" and r["layer"] == "material")
        renamed_ceil = client.patch(
            f"/api/poc/materials/{orig_ceil_row['id']}",
            json={"expected_revision": updated_mod["study"]["revision"], "name": "矿棉板重命名"},
        )
        assert renamed_ceil.status_code == 200, renamed_ceil.text
        new_ceil_row = next(r for r in renamed_ceil.json()["spatial"]["rows"] if r["surface"] == "ceiling" and r["layer"] == "material")
        assert new_ceil_row["packCount"] == orig_ceil_row["packCount"]
        assert new_ceil_row["amount"] == orig_ceil_row["amount"]

        # 3. Fire-class-only PATCH invalidates fireRating provenance too
        rev = renamed_ceil.json()["study"]["revision"]
        p_fire = client.patch("/api/poc/materials/pub-floor-trz01n-600x1200", json={"expected_revision": rev, "fire_class": "B1"})
        assert p_fire.status_code == 200, p_fire.text
        assert p_fire.json()["material"]["provenance"]["fireRating"]["state"] == "pending"

        # 4. Header-level USD/box & 元/箱, comma decimal 1,25 vs 1,250.50, distinct SKUs with same name
        csv_usd = "Name,SKU,Price (USD/box)\nTile A,SKU-1,128\nTile A,SKU-2,128\n".encode("utf-8")
        csv_box = "材料名称,型号,单价(元/箱)\n哑光砖,M-01,240\n".encode("utf-8")
        csv_comma = "Name,SKU,UnitPrice\nEuro Dec,E-1,\"1,25\"\nValid Thou,E-2,\"1,250.50\"\n".encode("utf-8")
        imp = client.post(
            "/api/poc/materials/import-batch",
            data={"surface": "floor", "dry_run": "false"},
            files=[
                ("files", ("usd.csv", csv_usd, "text/csv")),
                ("files", ("box.csv", csv_box, "text/csv")),
                ("files", ("comma.csv", csv_comma, "text/csv")),
            ],
        )
        assert imp.status_code == 200, imp.text
        items = imp.json()["items"]
        assert len([i for i in items if i["name"] == "Tile A"]) == 2
        assert all(i["unitPrice"] is None for i in items if i["name"] in ("Tile A", "哑光砖", "Euro Dec"))
        assert next(i for i in items if i["name"] == "Valid Thou")["unitPrice"] == 1250.5

        # 5. Corrupt {} materials.json fails preflight BEFORE advancing study revision
        team_id = next(i["id"] for i in items if i["name"] == "Valid Thou")
        cur_rev = p_fire.json()["study"]["revision"]
        team_library._team_file(tmp_path, "demo").write_text("{}", encoding="utf-8")
        bad_patch = client.patch(f"/api/poc/materials/{team_id}", json={"expected_revision": cur_rev, "name": "No Advance"})
        assert bad_patch.status_code == 422
        assert client.get("/api/poc").json()["study"]["revision"] == cur_rev


def test_option_b_evidence_guards_source_registry_router_and_price_ledger(tmp_path, monkeypatch):
    import httpx
    from server import manufacturer_registry, manufacturer_search, team_library

    # 1. Verbatim fact guards: anti-backtracking ("32 kg", "12片"), same-clause derived m2, paint coverage, fire standard mismatch, NRC range & conflict downgrade
    f_pcs_only = manufacturer_search._extract_verbatim_facts("包装规格：每箱 4 片，包装面积：32 kg，每箱面积：12片，GB/T 4100。")
    assert f_pcs_only.get("packSizeM2") is None
    assert f_pcs_only.get("packPiecesPerBox") == 4

    f_cross_sku = manufacturer_search._extract_verbatim_facts("A 款 600×600 mm。B 款每箱 4 片。")
    assert f_cross_sku.get("packSizeM2") is None
    assert f_cross_sku.get("packPiecesPerBox") == 4

    f_derived = manufacturer_search._extract_verbatim_facts(
        "产品规格：600×600 mm，厚度 9.5 mm，装箱资料：每箱 4 片。",
        pages=[(2, "产品规格：600×600 mm，厚度 9.5 mm，装箱资料：每箱 4 片。")],
        method="pdfplumber",
    )
    assert f_derived["packSizeM2"] == 1.44
    assert f_derived["packSizeDerived"] is True
    assert "600×600mm" in f_derived["packSizeFormula"]
    assert any(ev["field"] == "packSizeM2" and ev["page"] == 2 and ev["derived"] is True for ev in f_derived["evidenceItems"])

    f_paint = manufacturer_search._extract_verbatim_facts("立邦内墙漆理论涂布率 13–14 m²/L/单遍，30 μm干膜，18L/桶。")
    assert f_paint.get("packSizeM2") is None
    assert "13–14 m²/L/单遍" in (f_paint.get("coverage") or "")

    # Cross-line EN 13501 vs GB 8624 must NEVER splice into "EN 13501-1 Class A"
    f_fire_lines = manufacturer_search._extract_verbatim_facts("EN 13501-1\nClass A (GB 8624-2012)")
    assert f_fire_lines.get("fireStandard") == "GB 8624-2012"
    assert f_fire_lines.get("fireRating") == "Class A"

    # NRC range (0.50–0.70) AND existing NRC downgraded on conflict!
    f_nrc_range = manufacturer_search._extract_verbatim_facts("吸声系数 NRC 0.50–0.70。")
    assert f_nrc_range.get("nrc") is None
    assert any(c["field"] == "nrc" and set(c["values"]) == {"0.5", "0.7"} for c in f_nrc_range.get("evidenceConflicts") or [])
    card_with_nrc = {"nrc": "0.7", "provenance": {k: {"state": "researched", "basis": "old"} for k in manufacturer_search.FIELDS}}
    manufacturer_search._apply_verbatim_facts(card_with_nrc, f_nrc_range, "https://example.com/tds.pdf", is_pdf=True)
    assert card_with_nrc["nrc"] is None and card_with_nrc["provenance"]["nrc"]["state"] == "pending"

    # 1b. Codex R4 regression guards: ASTM E84 != non-combustible A, EN13501-1 (no space), 克/cross-model/English-period packSize, NRC em-dash/'to'/cross-source conflict, enrich prompt includes fire+price!
    assert manufacturer_search._parse_fire("Class A", "ASTM E84")[0] == "unknown"
    assert manufacturer_search._extract_verbatim_facts("EN13501-1 Class A").get("fireRating") is None
    assert manufacturer_search._extract_verbatim_facts("每箱面积：32 克").get("packSizeM2") is None
    assert manufacturer_search._extract_verbatim_facts("A型 600×600 mm，B型每箱4片").get("packSizeM2") is None
    assert manufacturer_search._extract_verbatim_facts("Model A 600x600 mm. Model B 4 pcs/box.").get("packSizeM2") is None
    f_nrc_em = manufacturer_search._extract_verbatim_facts("NRC 0.50—0.70")
    f_nrc_to = manufacturer_search._extract_verbatim_facts("NRC 0.50 to 0.70")
    assert f_nrc_em.get("nrc") is None and f_nrc_to.get("nrc") is None
    # Applying single NRC 0.80 onto a card that already has an NRC conflict must keep nrc=None!
    manufacturer_search._apply_verbatim_facts(card_with_nrc, {"nrc": "0.8"}, "https://example.com/b.pdf", is_pdf=True)
    assert card_with_nrc["nrc"] is None and "0.8" in card_with_nrc["evidenceConflicts"][0]["values"]

    # ASTM E84 Class A card must NOT pass GB 8624 A-level non-combustible filter
    from server import material_discovery
    e84_card = {
        "name": "Test Ceiling", "brand": "Armstrong", "spec": "600x600", "materialType": "ceiling",
        "sku": "", "notes": "", "familyName": "", "slipGrade": "unknown", "unitPrice": None,
        "fireClass": "A", "fireStandard": "ASTM E84", "fireRating": "Class A (ASTM E84)",
        "nrc": "0.8", "evidenceConflicts": [{"field": "nrc", "values": ["0.5", "0.8"]}],
    }
    _, e84_gaps, _ = material_discovery.evaluate_card_gaps(
        e84_card,
        material_discovery._parse_constraints(
            material_discovery.Discovery(surface="ceiling", brief="A级防火", min_nrc=Decimal("0.7"))
        ),
    )
    assert "A级防火" in e84_gaps and "NRC ≥ 0.7" in e84_gaps

    # Enrich prompt must include BOTH fireRating (GB 8624) and unitPrice queries (not truncated by [:3])
    keding_card = {"domain": "wall", "brand": "科定", "name": "K6101PE", "sku": "K6101PE", "packSizeM2": None, "fireEvidence": "unknown", "unitPrice": None}
    enrich_prompt = manufacturer_search._build_enrich_prompt(keding_card)
    assert "GB 8624" in enrich_prompt and ("价格" in enrich_prompt or "报价" in enrich_prompt or "牌价" in enrich_prompt)

    # 2. Official source registry + field-targeted GB standard queries + domain lookup
    keding = manufacturer_registry.lookup_brand_by_name("https://www.cnkeding.com/zh-CN/download_list.php")
    assert keding is not None and keding.id == "keding" and keding.price_list_urls
    armstrong = manufacturer_registry.lookup_brand_by_name("knaufceilingsolutions.cn")
    assert armstrong is not None and armstrong.id in ("knauf", "armstrong")
    fqs = manufacturer_registry.build_field_queries(keding, "科定 K6101PE", "wall", ("packSizeM2", "fireRating", "unitPrice"))
    assert any("GB 8624" in q["query"] for q in fqs)
    assert any("site:cnkeding.com" in q["query"] for q in fqs)

    # 3. SPA embedded __NEXT_DATA__ preserved even when body nav is > 20,000 chars!
    long_nav = "导航菜单 " * 4500
    spa_html = (
        f'<html><head><title>简一大理石瓷砖</title>'
        f'<script id="__NEXT_DATA__" type="application/json">'
        '{"props":{"spec":"900x1800 mm","pack":"每箱面积 1.62 m²","fire":"GB 8624 A1级"}}'
        f'</script></head><body><nav>{long_nav}</nav></body></html>'
    ).encode("utf-8")
    monkeypatch.setattr(manufacturer_search, "_fetch_url_bytes", lambda url, **kw: (spa_html, "text/html", "utf-8"))
    title, extracted = manufacturer_search.extract_html_text_snippet("https://www.gani.com.cn/product/1")
    assert title == "简一大理石瓷砖" and "1.62" in extracted
    spa_facts = manufacturer_search._extract_verbatim_facts(extracted)
    assert spa_facts.get("packSizeM2") == 1.62 and spa_facts.get("fireStandard") == "GB 8624"

    # 4. Zero paid third-party providers in free mode + EPD declared quantity normalization (1,000 kg + small 0.00049/0.001 + missing qty!)
    from server import knowledge_base
    epd_card = knowledge_base._parse_oekobaudat_detail(
        {
            "processInformation": {"dataSetInformation": {"name": {"baseName": [{"lang": "en", "value": "Test Tile"}]}}},
            "exchanges": {"exchange": [{"referenceFlow": True, "meanAmount": 1000, "flowProperties": [{"referenceFlowProperty": True, "referenceUnit": "kg"}]}]},
            "LCIAResults": {"LCIAResult": [{"referenceToLCIAMethodDataSet": {"shortDescription": [{"lang": "en", "value": "GWP-total"}]}, "other": {"anies": [{"module": "A1-A3", "value": 183}]}}]},
        },
        uuid="00000000-0000-0000-0000-000000000001",
        surface="floor",
        category_zh="测试",
        swatch_hex="#AAAAAA",
        grain="matte",
    )
    assert epd_card is not None and epd_card["epdDeclaredQty"] == 1000.0 and epd_card["epdGwpA1A3"] == 0.183

    epd_small = knowledge_base._parse_oekobaudat_detail(
        {
            "processInformation": {"dataSetInformation": {"name": {"baseName": [{"lang": "en", "value": "Small Qty Tile"}]}}},
            "exchanges": {"exchange": [{"referenceFlow": True, "meanAmount": 0.001, "flowProperties": [{"referenceFlowProperty": True, "referenceUnit": "m2"}]}]},
            "LCIAResults": {"LCIAResult": [{"referenceToLCIAMethodDataSet": {"shortDescription": [{"lang": "en", "value": "GWP-total"}]}, "other": {"anies": [{"module": "A1-A3", "value": 0.00049}]}}]},
        },
        uuid="00000000-0000-0000-0000-000000000002",
        surface="floor",
        category_zh="测试",
        swatch_hex="#AAAAAA",
        grain="matte",
    )
    assert epd_small is not None and epd_small["epdGwpA1A3"] == 0.49

    epd_no_qty = knowledge_base._parse_oekobaudat_detail(
        {
            "processInformation": {"dataSetInformation": {"name": {"baseName": [{"lang": "en", "value": "No Qty Tile"}]}}},
            "exchanges": {"exchange": [{"referenceFlow": True, "flowProperties": [{"referenceFlowProperty": True, "referenceUnit": "m2"}]}]},
            "LCIAResults": {"LCIAResult": [{"referenceToLCIAMethodDataSet": {"shortDescription": [{"lang": "en", "value": "GWP-total"}]}, "other": {"anies": [{"module": "A1-A3", "value": 12.5}]}}]},
        },
        uuid="00000000-0000-0000-0000-000000000003",
        surface="floor",
        category_zh="测试",
        swatch_hex="#AAAAAA",
        grain="matte",
    )
    assert epd_no_qty is not None and epd_no_qty["epdDeclaredQty"] is None and epd_no_qty["epdGwpA1A3"] is None

    # Slow EPD node must respect overall deadline without blocking pool teardown
    import time
    monkeypatch.setattr(knowledge_base, "_query_single_epd_node", lambda *a, **k: (time.sleep(1.5), [])[1])
    t0 = time.monotonic()
    assert knowledge_base.search_oekobaudat_live("tile", "floor", timeout=0.15, nodes=("oekobaudat",)) == []
    assert time.monotonic() - t0 < 0.8

    client, path, _ = opened(tmp_path)
    monkeypatch.setenv("AURORA_STRICT_FREE", "1")
    status = client.get(path + "/materials/providers/status")
    assert status.status_code == 200
    st_json = status.json()
    assert st_json["freeZeroKeyMode"] is True and st_json["zeroCostLibraryReady"] is True and st_json["sourceRegistry"]["downloadCenterCount"] >= 4
    assert "baidu" not in st_json["searchProviders"] and "serper" not in st_json["searchProviders"]
    monkeypatch.delenv("AURORA_STRICT_FREE", raising=False)

    # 5. Multi-record price ledger: rejects lot/kg/USD/negative into unitPrice AND merges same-material multi-city quotes!
    csv_ledger = (
        "材料名称,品牌,部位,单价(元/m²),报价类型,地区,含税口径,有效期,每箱面积(m²)\n"
        "简一卡拉拉白,简一,地面,168,供应商报价,上海,含税,2026-12-31,1.62\n"
        "简一卡拉拉白,简一,地面,158,供应商报价,广州,含税,2026-12-31,1.62\n"
        "北新PVC卷材,北新建材,地面,263980 元/批,中标,福州,含税,2026-12,\n"
        "科定K6101PE,科定,墙面,¥1560/张,厂家价表,全国,含税,2026-12,\n"
        "外币地砖,进口,地面,USD 50/m2,零售,海外,未知,2026-12,\n"
        "负价测试,测试,地面,-180,供应商报价,上海,含税,2026-12,\n"
    ).encode("utf-8")
    csv_lot_hdr = "材料名称,单价（元/批）\n批次货,180\n".encode("utf-8")
    csv_kg_hdr = "材料名称,单价（元/kg）\n按重货,180\n".encode("utf-8")
    imp = client.post(
        path + "/materials/import-batch",
        data={"surface": "floor", "dry_run": "false"},
        files=[
            ("files", ("ledger.csv", csv_ledger, "text/csv")),
            ("files", ("lot.csv", csv_lot_hdr, "text/csv")),
            ("files", ("kg.csv", csv_kg_hdr, "text/csv")),
        ],
    )
    assert imp.status_code == 200, imp.text
    by_name = {i["name"]: i for i in imp.json()["items"]}
    # Same material two-city quotes merged, not overwritten!
    gani_quotes = by_name["简一卡拉拉白"]["priceQuotes"]
    assert len(gani_quotes) == 2 and {q["region"] for q in gani_quotes} == {"上海", "广州"}
    assert by_name["批次货"]["unitPrice"] is None and by_name["批次货"]["priceQuotes"][0]["priceUnit"] == "lot"
    assert by_name["按重货"]["unitPrice"] is None and by_name["按重货"]["priceQuotes"][0]["priceUnit"] == "kg"
    assert by_name["外币地砖"]["unitPrice"] is None
    assert by_name["外币地砖"]["priceQuotes"][0]["currency"] == "USD"
    assert by_name["外币地砖"]["priceQuotes"][0]["amount"] == 50.0 and by_name["外币地砖"]["priceQuotes"][0]["priceLow"] is None
    assert by_name["负价测试"]["unitPrice"] is None and by_name["负价测试"]["priceQuotes"] == []

    # 5b. Codex R4 money/quote & registration guards: m³, m²/day, 吨->ton, ¥-180, HK$, 12,34, renewal dedupe, expired/cross-city register()!
    csv_r4_edge = (
        "材料名称,单价（元/m³）\n立方货,180\n"
    ).encode("utf-8")
    csv_r4_day = (
        "材料名称,单价（元/m²/天）\n日租货,180\n"
    ).encode("utf-8")
    csv_r4_misc = (
        "材料名称,品牌,部位,单价(元/m²),报价类型,地区,含税口径,报价日期,有效期\n"
        "按吨石材,测试,地面,180 元/吨,供应商报价,广州,含税,2026-01-01,2026-12-31\n"
        "港币砖,测试,地面,HK$ 50/m²,供应商报价,香港,含税,2026-01-01,2026-12-31\n"
        "带符号负价,测试,地面,¥-180/m²,供应商报价,上海,含税,2026-01-01,2026-12-31\n"
        '坏千分位,测试,地面,"12,34",供应商报价,上海,含税,2026-01-01,2026-12-31\n'
        "过期广州价,测试,地面,160,供应商报价,广州,除税,2024-01-02,2024-01-31\n"
        "过期广州价,测试,地面,160,供应商报价,广州,除税,2024-01-02,2026-12-31\n"
    ).encode("utf-8")
    imp_r4 = client.post(
        path + "/materials/import-batch",
        data={"surface": "floor", "dry_run": "true"},
        files=[
            ("files", ("m3.csv", csv_r4_edge, "text/csv")),
            ("files", ("day.csv", csv_r4_day, "text/csv")),
            ("files", ("misc.csv", csv_r4_misc, "text/csv")),
        ],
    )
    assert imp_r4.status_code == 200, imp_r4.text
    r4_by_name = {i["name"]: i for i in imp_r4.json()["items"]}
    assert r4_by_name["立方货"]["unitPrice"] is None and r4_by_name["立方货"]["priceQuotes"][0]["priceUnit"] == "m3"
    assert r4_by_name["日租货"]["unitPrice"] is None and r4_by_name["日租货"]["priceQuotes"][0]["priceUnit"] == "m2/day"
    assert r4_by_name["按吨石材"]["unitPrice"] is None and r4_by_name["按吨石材"]["priceQuotes"][0]["priceUnit"] == "ton"
    assert r4_by_name["港币砖"]["unitPrice"] is None and r4_by_name["港币砖"]["priceQuotes"][0]["currency"] == "HKD"
    assert r4_by_name["带符号负价"]["unitPrice"] is None and r4_by_name["带符号负价"]["priceQuotes"] == []
    assert r4_by_name["坏千分位"]["unitPrice"] is None and r4_by_name["坏千分位"]["priceQuotes"] == []
    # Renewal quote with different validUntil must NOT be deduplicated away!
    assert len(r4_by_name["过期广州价"]["priceQuotes"]) == 2
    assert {q["validUntil"] for q in r4_by_name["过期广州价"]["priceQuotes"]} == {"2024-01-31", "2026-12-31"}

    # Registering an expired, untaxed Guangzhou quote into a Shanghai study must preserve region/tax/valid_until and mark status='pending'!
    from server import poc_materials
    exp_cards, _ = team_library.parse_spreadsheet_bytes(
        "材料名称,品牌,部位,单价(元/m²),报价类型,地区,含税口径,报价日期,有效期,起订量\n"
        "过期砖,测试,地面,160,供应商报价,广州,未税,2024-01-02,2024-01-31,100\n".encode("utf-8"),
        "exp.csv",
        default_surface="floor",
    )
    # Single expired row must NOT set active unitPrice, while preserving quote in priceQuotes & moq on register()
    assert exp_cards[0]["unitPrice"] is None and len(exp_cards[0]["priceQuotes"]) == 1
    fake_study = {"source": {"as_of": "2026-11-26", "region": "上海", "materials": []}, "selections": {}}
    poc_materials.register(fake_study, exp_cards[0])
    reg_q = fake_study["selections"][exp_cards[0]["id"]]["quote"]
    assert reg_q["region"] == "广州" and reg_q["tax_mode"] == "excluded" and reg_q["moq"] == "100"
    assert reg_q["quoted_on"] == "2024-01-02" and reg_q["valid_until"] == "2024-01-31"
    assert reg_q["status"] == "pending"

    # R5 regression guards: YYYY-MM dates normalize cleanly for engine, explicit future quote date is NOT rewritten, Chinese full unit/currency headers, packSize=32克, NRC range in CSV, EPD non-referenceFlow, purpose-keyed enrich prompt!
    ym_cards, _ = team_library.parse_spreadsheet_bytes(
        "材料名称,品牌,部位,单价(元/m²),地区,含税口径,报价日期,有效期,箱规,防火等级,NRC\n"
        "月度价砖,测试,地面,180,上海,含税,2025-09,2025-10,32 克,EN13501-1 Class A,0.50–0.70\n"
        "未来报价砖,测试,地面,180,广州,含税,2026-11-26,,1.44,,\n".encode("utf-8"),
        "r5.csv",
        default_surface="floor",
    )
    ym_by_name = {c["name"]: c for c in ym_cards}
    assert ym_by_name["月度价砖"]["packSizeM2"] is None
    assert ym_by_name["月度价砖"]["fireClass"] == "unknown"
    assert ym_by_name["月度价砖"]["nrc"] is None and ym_by_name["月度价砖"].get("evidenceConflicts")
    # Explicit 2026-11-26 quote registered into 2025-09-30 Guangzhou study must stay 2026-11-26 & status='pending'!
    hist_study = {"source": {"as_of": "2025-09-30", "region": "广州", "materials": []}, "selections": {}}
    poc_materials.register(hist_study, ym_by_name["未来报价砖"])
    fut_q = hist_study["selections"][ym_by_name["未来报价砖"]["id"]]["quote"]
    assert fut_q["quoted_on"] == "2026-11-26" and fut_q["status"] == "pending"
    poc_materials.register(hist_study, ym_by_name["月度价砖"])
    ym_q = hist_study["selections"][ym_by_name["月度价砖"]["id"]]["quote"]
    assert ym_q["quoted_on"] == "2025-09-01" and ym_q["valid_until"] == "2025-10-31"

    # Chinese full unit / currency headers rejected from comparable m² unitPrice
    for hdr, expected_cur, expected_unit in (
        ("单价(元/立方米)", "CNY", "m3"),
        ("单价(美元/平方米)", "USD", "m2"),
        ("单价(元/平方米/小时)", "CNY", "m2/hour"),
    ):
        c_hdr, _ = team_library.parse_spreadsheet_bytes(f"材料名称,{hdr}\n测试品,180\n".encode("utf-8"), "h.csv", default_surface="floor")
        assert c_hdr[0]["unitPrice"] is None and c_hdr[0]["priceQuotes"][0]["currency"] == expected_cur and c_hdr[0]["priceQuotes"][0]["priceUnit"] == expected_unit

    # EPD without referenceFlow=True must NOT fall back to exchanges[0]
    epd_noref = knowledge_base._parse_oekobaudat_detail(
        {
            "processInformation": {"dataSetInformation": {"name": {"baseName": [{"lang": "en", "value": "No RefFlow"}]}}},
            "exchanges": {"exchange": [{"referenceFlow": False, "meanAmount": 4, "flowProperties": [{"referenceFlowProperty": True, "referenceUnit": "m2"}]}]},
            "LCIAResults": {"LCIAResult": [{"referenceToLCIAMethodDataSet": {"shortDescription": [{"lang": "en", "value": "GWP-total"}]}, "other": {"anies": [{"module": "A1-A3", "value": 8}]}}]},
        },
        uuid="00000000-0000-0000-0000-000000000004",
        surface="floor",
        category_zh="测试",
        swatch_hex="#AAAAAA",
        grain="matte",
    )
    assert epd_noref is not None and epd_noref["epdDeclaredQty"] is None and epd_noref["epdGwpA1A3"] is None

    # Enrich prompt for Tarkett iQ must retain BOTH fire report AND price/bid query via `purpose` key!
    tarkett_prompt = manufacturer_search._build_enrich_prompt(
        {"domain": "floor", "brand": "Tarkett", "name": "iQ Granit", "sku": "iQ", "packSizeM2": None, "fireEvidence": "unknown", "slipEvidence": "unknown", "unitPrice": None}
    )
    assert "检测报告" in tarkett_prompt and ("中标" in tarkett_prompt or "价格表" in tarkett_prompt)

    # Pack coverage guard: m²/kg must NOT enter packSizeM2; digit-ended English sentence must split cleanly
    f_m2kg = manufacturer_search._extract_verbatim_facts("每箱面积 3 m²/kg")
    assert f_m2kg.get("packSizeM2") is None and f_m2kg.get("coverage")
    f_eng_num = manufacturer_search._extract_verbatim_facts("600×600 mm for product 123. 4 pieces/box")
    assert f_eng_num.get("packSizeM2") is None

    # 6. Scanned local PDF stays strictly local (no paid cloud OCR) with clear warning
    pdf_buf = BytesIO()
    Image.new("RGB", (200, 200), "white").save(pdf_buf, format="PDF")
    blank_pdf = pdf_buf.getvalue()
    ocr_cards, ocr_warns = team_library.parse_local_pdf_bytes(blank_pdf, "scanned_nabel.pdf", default_surface="floor")
    assert len(ocr_cards) == 1 and any("扫描图 PDF" in w for w in ocr_warns)

    # 7. Zero-cost free knowledge endpoints: 4-node EPD stats, domestic official seed, GZ gov info prices, CC0 textures
    kb_res = client.get(path + "/materials/knowledge/stats")
    assert kb_res.status_code == 200
    kb_j = kb_res.json()
    assert kb_j["domesticOfficial"]["total"] >= 20
    assert kb_j["openKnowledge"]["total"] >= 30
    assert len(kb_j["epdNodes"]) == 4
    assert kb_j["govInfoPrices"]["total"] >= 40
    assert kb_j["freeTextures"]["total"] >= 20

    gov_res = client.get(path + "/materials/gov-info-prices?surface=ceiling")
    assert gov_res.status_code == 200 and gov_res.json()["count"] >= 10 and gov_res.json()["total"] >= gov_res.json()["count"]
    assert all(it["priceKind"] == "gov_info" and it["taxMode"] == "excluded" for it in gov_res.json()["items"])

    gov_gen = client.get(path + "/materials/gov-info-prices?surface=general&limit=20&offset=0")
    assert gov_gen.status_code == 200 and gov_gen.json()["total"] == 59 and gov_gen.json()["hasMore"] is True
    gov_gen_p2 = client.get(path + "/materials/gov-info-prices?surface=general&limit=20&offset=20")
    assert gov_gen_p2.status_code == 200 and gov_gen_p2.json()["count"] == 20 and gov_gen_p2.json()["items"][0]["id"] != gov_gen.json()["items"][0]["id"]

    tex_res = client.get(path + "/materials/free-textures?surface=floor")
    assert tex_res.status_code == 200 and tex_res.json()["count"] >= 10 and tex_res.json()["total"] >= tex_res.json()["count"]
    assert all(it["previewUrl"].startswith("https://") for it in tex_res.json()["items"])






