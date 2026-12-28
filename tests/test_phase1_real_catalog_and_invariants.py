"""Deterministic regression tests for Phase 1 real-catalog ingestion, 4-tier price isolation, and STALE_FROZEN."""
from __future__ import annotations

from copy import deepcopy
from decimal import Decimal
import json
from pathlib import Path

from fastapi.testclient import TestClient

from server.adapters.merchant_adapter import ingest_merchant_csv_bytes, parse_tier_spec
from server.adapters.pdf_llm_extractor import extract_pdf_skus_with_llm, verify_citation_against_page
from server.app import create_app
from server import poc_catalog
from test_poc import seed
from test_poc_spatial import check_js

ROOT = Path(__file__).resolve().parents[1]
PDF_DIR = ROOT / "verification" / "phase1_samples" / "pdfs"
CSV_PATH = ROOT / "verification" / "phase1_samples" / "tile_stone_merchant_quotes_v1.csv"


def _seed_shanghai_two_zone(store):
    """Create a real confirmed 2-zone Shanghai study board backed by a confirmed drawing."""
    from server.drawings import geometry_area

    project = store.write("local", "projects", {"name": "Phase 1 上海双区实材验算", "lines": []})
    document = store.write("local", "documents", {"filename": "shanghai-floorplan.pdf", "sha256": "0" * 64})
    pts_a = [[0, 0], [500, 0], [500, 370], [0, 370], [0, 0]]
    pts_b = [[600, 0], [1400, 0], [1400, 400], [600, 400], [600, 0]]
    regions = [
        {"id": "a", "name": "前厅", "points": pts_a, "area": geometry_area(pts_a, "0.01"), "confirmed": True, "page": 1},
        {"id": "b", "name": "通廊", "points": pts_b, "area": geometry_area(pts_b, "0.01"), "confirmed": True, "page": 1},
    ]
    drawing = store.write(
        "local",
        "drawings",
        {
            "project_id": project["id"],
            "document_id": document["id"],
            "source_kind": "pdf",
            "page_count": 1,
            "width": 1600,
            "height": 900,
            "scale_confirmed": True,
            "scale_factor": "0.01",
            "regions": regions,
        },
    )
    mat = store.write(
        "local",
        "materials",
        {
            "name": "基准试算哑光瓷砖",
            "category": "tile",
            "unit": "m2",
            "sku": "BASE-600",
            "spec": "600×600 mm",
            "pack_size": "1.44",
            "pack_unit": "箱",
            "synthetic": False,
            "color": "#788da8",
            "uses": ["floor"],
        },
    )
    board = {
        "name": "Phase 1 上海双区真实瓷砖石材验算",
        "project_id": project["id"],
        "project_revision": 1,
        "as_of": "2026-12-14",
        "region": "上海",
        "budget": "25000.00",
        "estimate_mode": "reference",
        "cost_boundary": "material",
        "synthetic": False,
        "materials": [mat],
        "quotes": [],
        "suppliers": [],
        "attributes": [],
        "requirements": [],
        "finishes": [
            {"id": "fin-a", "code": "FL-A", "name": "前厅地面", "material_id": mat["id"], "material_revision": 1, "quote_id": None, "quote_revision": None},
            {"id": "fin-b", "code": "FL-B", "name": "通廊地面", "material_id": mat["id"], "material_revision": 1, "quote_id": None, "quote_revision": None},
        ],
        "zones": [
            {"id": "zone-a", "name": "前厅", "surface_type": "floor", "unit": "m2", "quantity": regions[0]["area"], "waste_rate": "0.08",
             "finish_id": "fin-a", "locked": False, "points": pts_a, "drawing_id": drawing["id"], "drawing_revision": 1, "region_id": "a", "page": 1},
            {"id": "zone-b", "name": "通廊", "surface_type": "floor", "unit": "m2", "quantity": regions[1]["area"], "waste_rate": "0.08",
             "finish_id": "fin-b", "locked": False, "points": pts_b, "drawing_id": drawing["id"], "drawing_revision": 1, "region_id": "b", "page": 1},
        ],
    }
    saved_board = store.write("local", "workbenches", board)
    payload = {
        "name": saved_board["name"],
        "workbench_id": saved_board["id"],
        "expected_workbench_revision": saved_board["revision"],
        "zone_ids": ["zone-a", "zone-b"],
        "baseline": {
            "zone-a": {"material_id": mat["id"], "material_revision": 1, "quote_id": None, "quote_revision": None},
            "zone-b": {"material_id": mat["id"], "material_revision": 1, "quote_id": None, "quote_revision": None},
        },
        "alternatives": [],
    }
    return payload, "zone-a", "zone-b"


def test_parse_tier_spec_and_merchant_csv_four_tiers():
    tiers = parse_tier_spec("50:138; 120:126")
    assert tiers == [
        {"min_quantity": "50", "unit_price": "138"},
        {"min_quantity": "120", "unit_price": "126"},
    ]
    res = ingest_merchant_csv_bytes(CSV_PATH.read_bytes(), CSV_PATH.name, default_surface="floor")
    cards = {c["sku"]: c for c in res["cards"]}
    assert res["telemetry"]["cardCount"] == 10
    assert res["telemetry"]["tierCounts"] == {"formal": 4, "public": 2, "range": 2, "unpriced": 2, "trial": 0}
    assert cards["DP-ZS-6012W"]["priceTier"] == "formal"
    assert cards["DP-ZS-6012W"]["priceQuotes"][0]["tiers"] == tiers
    assert cards["GN-SAL-9015"]["priceTier"] == "public"
    assert cards["WY-MB-6090W"]["priceTier"] == "range"
    assert cards["WY-MB-6090W"]["unitPrice"] is None
    assert (cards["WY-MB-6090W"]["priceRangeLow"], cards["WY-MB-6090W"]["priceRangeHigh"]) == (320.0, 480.0)
    assert cards["GN-KL-6012W"]["priceTier"] is None
    assert cards["GN-KL-6012W"]["unitPrice"] is None


def test_pdf_llm_citation_verifier_and_hallucination_block():
    marazzi_pdf = PDF_DIR / "marazzi_it_packing.pdf"
    if not marazzi_pdf.is_file():
        return

    def fake_llm(_sys, _usr, _pages):
        return (
            {
                "documentMeta": {"title": "Concept", "docKind": "brand_catalog", "region": None, "quotedOn": None, "taxMode": "unknown"},
                "items": [
                    {
                        "sku": "R284",
                        "name": "Concept Bianco 60x60",
                        "brand": "Marazzi",
                        "surface": "floor",
                        "materialType": "瓷质砖",
                        "spec": "60x60cm",
                        "thickness": "9.5 mm",
                        "packSizeM2": 1.08,
                        "packPiecesPerBox": 3,
                        "packUnit": "箱",
                        "slipGrade": "R10",
                        "unitPrice": 188.0,  # Intentional hallucinated price NOT printed on page 3!
                        "priceUnit": "m2",
                        "currency": "CNY",
                        "priceTierKind": "public",
                        "citations": {
                            "sku": {"page": 3, "quote": "R284 Concept Bianco 60x60"},
                            "packSizeM2": {"page": 3, "quote": "3 1,08 23,10"},
                            "unitPrice": {"page": 3, "quote": "¥188.00/m2 促销价"},
                        },
                    },
                    {
                        "sku": "CURB-BLOCK",
                        "name": "麻石花岗岩路侧石",
                        "brand": "广州信息价",
                        "surface": "floor",
                        "materialType": "花岗岩",
                        "spec": "500×200×600 mm",
                        "unitPrice": 23.10,
                        "priceUnit": "块",  # Non-m² unit MUST stay out of unitPrice!
                        "currency": "CNY",
                        "priceTierKind": "public",
                        "citations": {
                            "unitPrice": {"page": 3, "quote": "3 1,08 23,10"},
                        },
                    },
                ],
            },
            {"promptTokens": 800, "completionTokens": 200, "totalTokens": 1000},
            123.4,
        )

    out = extract_pdf_skus_with_llm(
        marazzi_pdf.read_bytes(),
        marazzi_pdf.name,
        page_numbers=[3],
        doc_kind="brand_catalog",
        llm_runner=fake_llm,
    )
    assert out["telemetry"]["unverifiedPriceBlockedCount"] == 1
    c0, c1 = out["cards"]
    # Hallucinated price was deterministically blocked!
    assert c0["unitPrice"] is None
    assert c0["pdfEvidence"]["fieldCitations"]["sku"]["verified"] is True
    assert c0["pdfEvidence"]["fieldCitations"]["packSizeM2"]["verified"] is True
    assert c0["pdfEvidence"]["fieldCitations"]["unitPrice"]["verified"] is False
    # Non-m² unit price ('块') never leaked into CNY/m² unitPrice!
    assert c1["unitPrice"] is None
    assert c1["priceQuotes"][0]["priceUnit"] == "piece"
    assert c1["priceQuotes"][0]["comparableM2"] is False
    assert verify_citation_against_page("not-present-anywhere", 3, {3: "hello world"})["verified"] is False


def test_gov_info_pdf_brand_falls_back_to_publishing_agency():
    gz_pdf = PDF_DIR / "gz_gov_info_2025_09.pdf"
    if not gz_pdf.is_file():
        return

    def fake_gov_llm(_sys, _usr, _pages):
        return (
            {
                "documentMeta": {
                    "title": "广州市建设工程材料信息价",
                    "docKind": "gov_info_price",
                    "region": "广州",
                    "quotedOn": "2025-09",
                    "taxMode": "excluded",
                },
                "items": [
                    {
                        "sku": "360500710010010051",
                        "name": "仿花岗岩人行道砖",
                        "brand": None,
                        "surface": "floor",
                        "materialType": "仿花岗岩人行道砖",
                        "spec": "100×200×50 C35",
                        "thickness": "50 mm",
                        "unitPrice": 77.77,
                        "priceUnit": "m2",
                        "currency": "CNY",
                        "priceTierKind": "public",
                        "citations": {
                            "unitPrice": {"page": 49, "quote": "77.77"},
                        },
                    }
                ],
            },
            {"promptTokens": 400, "completionTokens": 120, "totalTokens": 520},
            45.0,
        )

    out = extract_pdf_skus_with_llm(
        gz_pdf.read_bytes(),
        gz_pdf.name,
        page_numbers=[49],
        doc_kind="gov_info_price",
        source_label="广州市建设工程造价管理站 2025-09 信息价(穗建造价〔2025〕131号)",
        source_url="https://zfcj.gz.gov.cn/attachment/7/7915/7915462/10497230.pdf",
        llm_runner=fake_gov_llm,
    )
    card = out["cards"][0]
    assert card["brand"] == "广州市建设工程造价管理站"
    assert card["brand"] != "团队私有供应商"
    assert card["sources"][0]["title"].startswith("广州市建设工程造价管理站 · ")
    assert card["sources"][0]["kind"] == "政府信息价"

    # Without source_label, falls back to docMeta.title / region rather than "团队私有供应商".
    out_no_label = extract_pdf_skus_with_llm(
        gz_pdf.read_bytes(),
        gz_pdf.name,
        page_numbers=[49],
        doc_kind="gov_info_price",
        llm_runner=fake_gov_llm,
    )
    assert out_no_label["cards"][0]["brand"] == "广州市建设工程材料信息价"


def test_four_tier_isolation_moq_tiers_and_stale_frozen_e2e(tmp_path):
    app = create_app(tmp_path / "phase1")
    create_req, z1, z2 = _seed_shanghai_two_zone(app.state.store)
    with TestClient(app) as client:
        opened_resp = client.post("/api/poc/studies", json=create_req)
        assert opened_resp.status_code == 200, opened_resp.text
        opened = opened_resp.json()
        sid = opened["study"]["id"]
        path = f"/api/poc/studies/{sid}"
        rev = opened["study"]["revision"]

        batch = client.post(
            f"{path}/materials/import-batch",
            files={"files": (CSV_PATH.name, CSV_PATH.read_bytes(), "text/csv")},
            data={"surface": "floor"},
        )
        assert batch.status_code == 200, batch.text
        by_sku = {c["sku"]: c for c in batch.json()["items"]}
        f1, f2 = by_sku["DP-ZS-6012W"], by_sku["NB-CS-6012G"]
        pub, rng, nul = by_sku["GN-SAL-9015"], by_sku["WY-MB-6090W"], by_sku["GN-KL-6012W"]

        for chunk in ([f1, f2, pub], [rng, nul]):
            r = client.post(f"{path}/materials", json={"expected_revision": rev, "materials": [{"material_id": c["id"]} for c in chunk]})
            assert r.status_code == 200, r.text
            rev = r.json()["study"]["revision"]

        def run_preview(m1, m2, q1="18.5", q2="32.0"):
            cur = client.get(path).json()
            ch = deepcopy(cur["study"]["changes"])
            ch["assignments"][z1] = m1
            ch["assignments"][z2] = m2
            ch["measurements"][z1].update(quantity=q1, confirmed=True)
            ch["measurements"][z2].update(quantity=q2, confirmed=True)
            for z in (z1, z2):
                for section in ("walls", "ceilings", "splices"):
                    if z in ch["spatial_config"][section]:
                        ch["spatial_config"][section][z]["enabled"] = False
            ch["spatial_config"]["labor"]["enabled"] = False
            res = client.post(f"{path}/preview", json={"expected_revision": cur["study"]["revision"], "changes": ch})
            assert res.status_code == 200, res.text
            body = res.json()
            check_js(body)
            return body, ch

        # Tier 1 pure formal -> formalTotal unlocked + MOQ bump (18.5*1.08=19.98 -> MOQ 30 -> 21 boxes = 30.24m² * 148 = 4475.52)
        p_a, ch_a = run_preview(f1["id"], f2["id"])
        assert p_a["spatial"]["formalTotal"] == "10281.60"
        assert p_a["spatial"]["formalBlockedReasons"] == []
        assert p_a["spatial"]["tierSubtotals"] == {"formal": "10281.60", "public": "0.00", "trial": "0.00"}

        # Tier 1 + Tier 2 public -> formalTotal BLOCKED, subtotals isolated
        p_b, _ = run_preview(f1["id"], pub["id"])
        assert p_b["spatial"]["formalTotal"] is None
        assert "HAS_PUBLIC_REFERENCE_PRICES" in p_b["spatial"]["formalBlockedReasons"]
        assert p_b["spatial"]["tierSubtotals"]["formal"] == "4475.52"
        assert Decimal(p_b["spatial"]["tierSubtotals"]["public"]) > 0

        # Tier 1 + Tier 3 range -> total & formalTotal BOTH blocked, range bounds preserved
        p_c, _ = run_preview(f1["id"], rng["id"])
        assert p_c["spatial"]["total"] is None and p_c["spatial"]["formalTotal"] is None
        assert p_c["spatial"]["rangeOnlyCount"] == 1
        r_row = next(r for r in p_c["spatial"]["rows"] if r["id"] == rng["id"])
        assert (r_row["status"], r_row["unitPrice"], r_row["amount"]) == ("range_only", None, None)
        assert (r_row["rangeAmountLow"], r_row["rangeAmountHigh"]) == ("11404.80", "17107.20")

        # Tier 1 + Tier 4 null -> total & formalTotal BOTH blocked, never ¥0
        p_d, _ = run_preview(f1["id"], nul["id"])
        assert p_d["spatial"]["total"] is None and p_d["spatial"]["formalTotal"] is None
        assert p_d["spatial"]["unpricedCount"] == 1
        n_row = next(r for r in p_d["spatial"]["rows"] if r["id"] == nul["id"])
        assert (n_row["status"], n_row["unitPrice"], n_row["amount"], n_row["knownAmount"]) == ("unpriced", None, None, None)

        # Commit, Freeze, Resize -> tier break (51.84m² >= 50 -> ¥138) + STALE_FROZEN
        saved = client.patch(path, json={"expected_revision": rev, "changes": ch_a}).json()
        rev = saved["study"]["revision"]
        rpt = client.post(
            f"{path}/reports",
            json={
                "expected_revision": rev,
                "canvas": False,
                "zone_id": z1,
                "surface": "floor",
                "candidate_ids": [f2["id"]],
                "region_key": "national",
                "cost_lens": "material_only",
                "anchor_fill_enabled": False,
            },
        ).json()
        rid = rpt["reportId"]
        assert client.get(f"{path}/reports/{rid}/freshness").json()["freshnessStatus"] == "FRESH"

        ch_big = deepcopy(ch_a)
        ch_big["measurements"][z1].update(quantity="48.0", confirmed=True)
        resized = client.patch(path, json={"expected_revision": rev, "changes": ch_big}).json()
        rev = resized["study"]["revision"]
        check_js(resized)
        row_big = next(r for r in resized["spatial"]["rows"] if r["id"] == f1["id"])
        assert (row_big["packCount"], row_big["unitPrice"], row_big["amount"]) == ("36", "138", "7153.92")

        fresh = client.get(f"{path}/reports/{rid}/freshness").json()
        assert fresh["freshnessStatus"] == "STALE_FROZEN"
        assert "ZONE_MEASUREMENT_CHANGED" in fresh["staleReasons"]
        assert client.get(f"{path}/reports").json()["reports"][0]["freshnessStatus"] == "STALE_FROZEN"
        # Immutable frozen replay MUST stay identical!
        assert client.get(f"{path}/reports/{rid}").json() == rpt


def test_poc_catalog_freeze_selection_preserves_moq_and_tiers():
    data = poc_catalog.load_catalog()
    cfg = deepcopy(data["configurations"][0])
    cfg["id"] = "cfg-moq-tier"
    cfg["uses"] = ["floor"]
    cfg["unit"] = "m2"
    cfg["packSize"] = "1.44"
    cfg["packUnit"] = "箱"
    cfg["packEvidenceSourceId"] = data["sources"][0]["id"]
    data["configurations"].append(cfg)
    data["quotes"].append({
        "id": "q-moq-tier",
        "revision": 1,
        "configurationId": "cfg-moq-tier",
        "appearanceIds": [cfg["appearances"][0]["id"]],
        "unitPrice": "148",
        "priceUnit": "m2",
        "currency": "CNY",
        "scope": "material",
        "taxMode": "included",
        "freightMode": "excluded",
        "laborMode": "excluded",
        "region": "上海",
        "quotedOn": "2026-12-01",
        "validUntil": "2027-06-30",
        "status": "reviewed",
        "priceKind": "project_quote",
        "moq": "30",
        "tiers": [{"min_quantity": "50", "unit_price": "138"}],
        "sourceId": data["sources"][0]["id"],
    })
    token = poc_catalog.selection_token(data["catalogVersion"], "cfg-moq-tier", cfg["appearances"][0]["id"], "q-moq-tier")
    snap = poc_catalog.freeze_selection(
        token,
        {"surface_type": "floor", "unit": "m2"},
        {"id": "base-m", "revision": 1},
        {"id": "base-q", "revision": 1},
        "2026-12-14",
        data=data,
        region="上海",
    )
    eq = snap["engineQuote"]
    assert eq["moq"] == "30"
    assert eq["tiers"] == [{"min_quantity": "50", "unit_price": "138"}]
    assert eq["price_kind"] == "project_quote"
    assert eq["source_kind"] == "formal"


def test_p0_1_multi_quote_csv_row_order_never_escalates_public_to_formal(tmp_path):
    """P0-1: Permuting CSV rows for the same SKU (older formal + newer public) MUST stay row-order independent."""
    header = "材料名称,品牌,部位,种类,规格尺寸,厚度,单价(元/m²),报价类型,地区,含税口径,报价日期,有效期,起订量,阶梯价,每箱面积(m²),包装单位,防火等级,防滑等级,型号,来源链接,备注"
    row_formal_old = "东鹏 尊石卡拉拉白哑光通体砖,东鹏,地面,哑光瓷砖,600×1200 mm,10 mm,148,已核验正式报价,上海,含税,2026-10-01,2027-06-30,30 m²,50:138;120:126,1.44,箱,A1,R10,DP-ZS-6012W,https://www.dongpeng.net/,老正式报价"
    row_public_new = "东鹏 尊石卡拉拉白哑光通体砖,东鹏,地面,哑光瓷砖,600×1200 mm,10 mm,119,公开批发参考价,上海,含税,2026-12-01,2027-06-30,30 m²,,1.44,箱,A1,R10,DP-ZS-6012W,https://www.dongpeng.net/,新公开批发参考"

    results = []
    for idx, rows in enumerate(([row_public_new, row_formal_old], [row_formal_old, row_public_new])):
        app = create_app(tmp_path / f"p01_{idx}")
        create_req, z1, z2 = _seed_shanghai_two_zone(app.state.store)
        with TestClient(app) as client:
            opened = client.post("/api/poc/studies", json=create_req).json()
            sid = opened["study"]["id"]
            rev = opened["study"]["revision"]
            path = f"/api/poc/studies/{sid}"
            csv_bytes = ("\n".join([header, *rows]) + "\n").encode("utf-8")
            batch = client.post(
                f"{path}/materials/import-batch",
                files={"files": ("perm.csv", csv_bytes, "text/csv")},
                data={"surface": "floor"},
            )
            assert batch.status_code == 200, batch.text
            card = batch.json()["items"][0]
            assert card["unitPrice"] == 119.0
            assert card["priceTier"] == "public"

            added = client.post(f"{path}/materials", json={"expected_revision": rev, "materials": [{"material_id": card["id"]}]})
            assert added.status_code == 200, added.text
            cur = client.get(path).json()
            ch = deepcopy(cur["study"]["changes"])
            ch["assignments"][z1] = card["id"]
            ch["assignments"][z2] = card["id"]
            ch["measurements"][z1].update(quantity="18.5", confirmed=True)
            ch["measurements"][z2].update(quantity="32.0", confirmed=True)
            ch["spatial_config"]["labor"]["enabled"] = False
            prev = client.post(f"{path}/preview", json={"expected_revision": cur["study"]["revision"], "changes": ch}).json()
            check_js(prev)
            results.append((prev["spatial"]["formalTotal"], prev["spatial"]["formalBlockedReasons"], prev["spatial"]["rows"][0]["unitPrice"]))

    assert results[0] == results[1]
    assert results[0][0] is None
    assert "HAS_PUBLIC_REFERENCE_PRICES" in results[0][1]
    assert results[0][2] == "119"


def test_p0_2_pdf_llm_blocks_bogus_quotes_inquiry_amounts_and_formal_self_promotion():
    """P0-2: PDF citation verifier MUST confirm numeric amount in quote, clear inquiry amounts, and refuse LLM formal escalation."""
    marazzi_pdf = PDF_DIR / "marazzi_it_packing.pdf"
    if not marazzi_pdf.is_file():
        return

    def adversarial_llm(_sys, _usr, _pages):
        return (
            {
                "documentMeta": {"title": "Concept", "docKind": "brand_catalog"},
                "items": [
                    {
                        # X03: inquiry with stray amount & no citation
                        "sku": "ADV-INQ",
                        "name": "Inquiry Stray Price",
                        "brand": "Marazzi",
                        "surface": "floor",
                        "unitPrice": 9876.54,
                        "priceUnit": "m2",
                        "currency": "CNY",
                        "priceTierKind": "inquiry",
                        "citations": {},
                    },
                    {
                        # X02: formal with valid product-name quote that does NOT contain 9876.54
                        "sku": "ADV-NAME",
                        "name": "Name-Only Citation",
                        "brand": "Marazzi",
                        "surface": "floor",
                        "unitPrice": 9876.54,
                        "priceUnit": "m2",
                        "currency": "CNY",
                        "priceTierKind": "formal",
                        "citations": {"unitPrice": {"page": 3, "quote": "R284 Concept Bianco"}},
                    },
                    {
                        # X04: failed priceRange citation paired with unitPrice
                        "sku": "ADV-RNG",
                        "name": "Bad Range Citation",
                        "brand": "Marazzi",
                        "surface": "floor",
                        "unitPrice": 9876.54,
                        "priceUnit": "m2",
                        "currency": "CNY",
                        "priceTierKind": "public",
                        "citations": {"priceRange": {"page": 3, "quote": "9876.54 NOT ON PAGE"}},
                    },
                    {
                        # Uncorroborated unit/currency on packing-only row MUST NOT leak into CNY/m² unitPrice!
                        "sku": "ADV-NO-UNIT",
                        "name": "Uncorroborated Unit Row",
                        "brand": "Marazzi",
                        "surface": "floor",
                        "unitPrice": 23.10,
                        "priceUnit": "m2",
                        "currency": "CNY",
                        "priceTierKind": "formal",
                        "citations": {"unitPrice": {"page": 3, "quote": "3 1,08 23,10"}},
                    },
                ],
            },
            {"promptTokens": 500, "completionTokens": 200, "totalTokens": 700},
            50.0,
        )

    out = extract_pdf_skus_with_llm(
        marazzi_pdf.read_bytes(),
        marazzi_pdf.name,
        page_numbers=[3],
        doc_kind="brand_catalog",
        llm_runner=adversarial_llm,
    )
    by_sku = {c["sku"]: c for c in out["cards"]}
    assert by_sku["ADV-INQ"]["unitPrice"] is None and by_sku["ADV-INQ"]["priceTier"] is None
    assert by_sku["ADV-NAME"]["unitPrice"] is None and by_sku["ADV-NAME"]["priceTier"] is None
    assert by_sku["ADV-RNG"]["unitPrice"] is None and by_sku["ADV-RNG"]["priceTier"] is None
    assert by_sku["ADV-NO-UNIT"]["unitPrice"] is None and by_sku["ADV-NO-UNIT"]["priceTier"] is None
    assert out["telemetry"]["unverifiedPriceBlockedCount"] == 3

    # Genuine CNY/m² PDF price on gz_gov_info_2025_09.pdf p.49 where LLM tries to self-promote to formal -> downgraded to public!
    gz_pdf = PDF_DIR / "gz_gov_info_2025_09.pdf"
    if gz_pdf.is_file():
        def gz_formal_llm(_sys, _usr, _pages):
            return (
                {
                    "documentMeta": {"title": "广州信息价", "docKind": "gov_info_price", "region": "广州", "taxMode": "excluded"},
                    "items": [
                        {
                            "sku": "ADV-FORMAL",
                            "name": "仿花岗岩人行道砖",
                            "surface": "floor",
                            "unitPrice": 77.77,
                            "priceUnit": "m2",
                            "currency": "CNY",
                            "priceTierKind": "formal",
                            "citations": {"unitPrice": {"page": 49, "quote": "m² 77.77"}},
                        },
                        {
                            # 0.01 drift (77.78 vs real 77.77) MUST be rejected!
                            "sku": "ADV-DRIFT",
                            "name": "一分钱篡改测试",
                            "surface": "floor",
                            "unitPrice": 77.78,
                            "priceUnit": "m2",
                            "currency": "CNY",
                            "priceTierKind": "public",
                            "citations": {"unitPrice": {"page": 49, "quote": "m² 77.77"}},
                        },
                    ],
                },
                {"promptTokens": 300, "completionTokens": 120, "totalTokens": 420},
                30.0,
            )

        out_gz = extract_pdf_skus_with_llm(gz_pdf.read_bytes(), gz_pdf.name, page_numbers=[49], doc_kind="gov_info_price", llm_runner=gz_formal_llm)
        gz_by_sku = {c["sku"]: c for c in out_gz["cards"]}
        assert gz_by_sku["ADV-FORMAL"]["unitPrice"] == 77.77
        assert gz_by_sku["ADV-FORMAL"]["priceTier"] == "public"
        assert gz_by_sku["ADV-FORMAL"]["priceQuotes"][0]["priceKind"] != "vendor_quote"
        assert gz_by_sku["ADV-DRIFT"]["unitPrice"] is None and gz_by_sku["ADV-DRIFT"]["priceTier"] is None


def test_p0_3_and_p1_3_anchor_isolation_range_moq_and_wall_ceiling_moq(tmp_path):
    """P0-3 + P1-3: Anchor fill keeps range_only/unpriced amount=None; MOQ & tiers work on range items, wall & ceiling."""
    app = create_app(tmp_path / "p03_p13")
    create_req, z1, z2 = _seed_shanghai_two_zone(app.state.store)
    with TestClient(app) as client:
        opened = client.post("/api/poc/studies", json=create_req).json()
        sid = opened["study"]["id"]
        path = f"/api/poc/studies/{sid}"
        rev = opened["study"]["revision"]

        batch = client.post(
            f"{path}/materials/import-batch",
            files={"files": (CSV_PATH.name, CSV_PATH.read_bytes(), "text/csv")},
            data={"surface": "floor"},
        ).json()
        by_sku = {c["sku"]: c for c in batch["items"]}
        f1, rng, nul = by_sku["DP-ZS-6012W"], by_sku["WY-MB-6090W"], by_sku["GN-KL-6012W"]

        r = client.post(f"{path}/materials", json={"expected_revision": rev, "materials": [{"material_id": c["id"]} for c in (f1, rng, nul)]})
        assert r.status_code == 200, r.text
        rev = r.json()["study"]["revision"]

        # P1-3: 1 m² room with 20 m² MOQ range stone (1.62 m²/box -> 13 boxes = 21.06 m², ¥6739.20–10108.80)
        cur = client.get(path).json()
        ch = deepcopy(cur["study"]["changes"])
        ch["assignments"][z1] = rng["id"]
        ch["assignments"][z2] = nul["id"]
        ch["measurements"][z1].update(quantity="1.0", confirmed=True)
        ch["measurements"][z2].update(quantity="18.5", confirmed=True)
        ch["spatial_config"]["labor"]["enabled"] = False
        prev = client.post(f"{path}/preview", json={"expected_revision": rev, "changes": ch}).json()
        check_js(prev)
        rng_row = next(row for row in prev["spatial"]["rows"] if row["id"] == rng["id"])
        assert (rng_row["status"], rng_row["packCount"], rng_row["purchaseQuantity"]) == ("range_only", "13", "21.06")
        assert (rng_row["rangeAmountLow"], rng_row["rangeAmountHigh"]) == ("6739.20", "10108.80")
        assert rng_row["amount"] is None

        # P0-3: Freeze with anchor_fill_enabled=True MUST keep range_only & unpriced amount=None and isolate scenarioEstimate
        saved = client.patch(path, json={"expected_revision": rev, "changes": ch}).json()
        rev = saved["study"]["revision"]
        rpt = client.post(
            f"{path}/reports",
            json={
                "expected_revision": rev,
                "canvas": False,
                "zone_id": z1,
                "surface": "floor",
                "candidate_ids": [nul["id"]],
                "region_key": "national",
                "cost_lens": "material_only",
                "anchor_fill_enabled": True,
            },
        ).json()
        e_rng, e_nul = rpt["candidates"]
        assert e_rng["zonePurchase"]["status"] == "range_only"
        assert e_rng["zonePurchase"]["amount"] is None
        assert e_rng["zonePurchase"]["rangeAmountLow"] == "6739.20"
        assert e_rng["zonePurchase"]["rangeAmountHigh"] == "10108.80"
        assert e_rng["zonePurchase"]["includesAnchor"] is True
        assert e_rng["zonePurchase"]["scenarioEstimate"] is not None
        assert e_nul["zonePurchase"]["status"] == "unpriced"
        assert e_nul["zonePurchase"]["amount"] is None
        assert e_nul["zonePurchase"]["includesAnchor"] is True
        assert e_nul["zonePurchase"]["scenarioEstimate"] is not None

        # P1-3: Wall & ceiling registrations preserve moq and tiers
        for surf, surf_cn in (("wall", "墙面"), ("ceiling", "吊顶")):
            w_csv = CSV_PATH.read_text(encoding="utf-8").replace(",地面,", f",{surf_cn},").encode("utf-8")
            wb = client.post(
                f"{path}/materials/import-batch",
                files={"files": (f"{surf}.csv", w_csv, "text/csv")},
                data={"surface": surf},
            ).json()
            wf = next(c for c in wb["items"] if c["sku"] == "DP-ZS-6012W")
            r_add = client.post(f"{path}/materials", json={"expected_revision": rev, "materials": [{"material_id": wf["id"]}]})
            assert r_add.status_code == 200, r_add.text
            rev = r_add.json()["study"]["revision"]
            spec = next(s for s in r_add.json()["spatial_inputs"]["catalog"][surf] if s["id"] == wf["id"])
            assert spec["moq"] == "30"
            assert spec["tiers"] == [{"min_quantity": "50", "unit_price": "138"}, {"min_quantity": "120", "unit_price": "126"}]


def test_p1_1_and_p1_2_canvas_freshness_and_commercial_term_invalidation(tmp_path):
    """P1-1 + P1-2: Canvas frozen report is immediately FRESH; mutating MOQ/tiers/priceTier/spec triggers STALE_FROZEN."""
    from server.report_snapshots import evaluate_freshness
    from server import poc_canvas

    app = create_app(tmp_path / "p11_p12")
    create_req, z1, z2 = _seed_shanghai_two_zone(app.state.store)
    with TestClient(app) as client:
        opened = client.post("/api/poc/studies", json=create_req).json()
        sid = opened["study"]["id"]
        path = f"/api/poc/studies/{sid}"
        rev = opened["study"]["revision"]

        batch = client.post(
            f"{path}/materials/import-batch",
            files={"files": (CSV_PATH.name, CSV_PATH.read_bytes(), "text/csv")},
            data={"surface": "floor"},
        ).json()
        by_sku = {c["sku"]: c for c in batch["items"]}
        f1, f2 = by_sku["DP-ZS-6012W"], by_sku["NB-CS-6012G"]
        r = client.post(f"{path}/materials", json={"expected_revision": rev, "materials": [{"material_id": f1["id"]}, {"material_id": f2["id"]}]})
        rev = r.json()["study"]["revision"]

        # Save canvas changes (walls/ceilings enabled on canvas only) and immediately freeze canvas report
        canvas_cur = client.get(f"{path}?canvas=true").json()
        ch = deepcopy(canvas_cur["study"]["changes"])
        ch["assignments"][z1] = f1["id"]
        ch["assignments"][z2] = f2["id"]
        ch["spatial_config"]["walls"][z1] = {
            **canvas_cur["spatial_inputs"]["catalog"]["defaults"]["wall"],
            "enabled": True,
            "materialId": canvas_cur["spatial_inputs"]["catalog"]["wall"][0]["id"],
        }
        saved = client.patch(path, json={"expected_revision": rev, "changes": ch}).json()
        rev = saved["study"]["revision"]

        # P1-7: Empty candidate_ids=[] rejected with 422 by default
        assert client.post(
            f"{path}/reports",
            json={
                "expected_revision": rev, "canvas": True, "zone_id": z1, "surface": "floor",
                "candidate_ids": [], "region_key": "national", "cost_lens": "material_only", "anchor_fill_enabled": False,
            },
        ).status_code == 422

        rpt = client.post(
            f"{path}/reports",
            json={
                "expected_revision": rev, "canvas": True, "zone_id": z1, "surface": "floor",
                "candidate_ids": [f2["id"]], "region_key": "national", "cost_lens": "material_only", "anchor_fill_enabled": False,
            },
        ).json()
        rid = rpt["reportId"]

        # P1-2: Immediately FRESH on BOTH freshness endpoint and reports history list!
        f_detail = client.get(f"{path}/reports/{rid}/freshness").json()
        assert f_detail["freshnessStatus"] == "FRESH", f_detail
        assert f_detail["staleReasons"] == []
        f_list = client.get(f"{path}/reports").json()["reports"][0]
        assert f_list["freshnessStatus"] == "FRESH", f_list
        assert f_list["staleReasons"] == []

        # P1-1: Independently mutate MOQ, tiers, priceTier, and spec deletion -> every single one MUST trigger STALE_FROZEN!
        live_study = app.state.store.get("local", "poc_studies", sid)
        active_study = poc_canvas.active(live_study)
        base_data = client.get(f"{path}?canvas=true").json()

        for field_name, mutator in (
            ("moq", lambda s, d: d["spatial_inputs"]["floorRules"][f1["id"]].__setitem__("moq", "90")),
            ("tiers", lambda s, d: d["spatial_inputs"]["floorRules"][f1["id"]].__setitem__("tiers", [])),
            ("priceTier", lambda s, d: d["spatial_inputs"]["floorRules"][f1["id"]].__setitem__("priceTier", "public")),
            ("spec", lambda s, d: s["pool_materials"][f1["id"]].__setitem__("spec", None)),
        ):
            s_copy = deepcopy(active_study)
            d_copy = deepcopy(base_data)
            mutator(s_copy, d_copy)
            res = evaluate_freshness(rpt, s_copy, d_copy)
            assert res["freshnessStatus"] == "STALE_FROZEN", f"Failed to detect {field_name} change: {res}"
            assert "MATERIAL_SPEC_OR_PRICE_CHANGED" in res["staleReasons"], f"Missing reason for {field_name}: {res}"

        # P1-B: Other-zone material (not in compared candidates for z1) price change MUST also trigger STALE_FROZEN!
        f3 = by_sku["MP-PT-800G"]
        r3 = client.post(f"{path}/materials", json={"expected_revision": rev, "materials": [{"material_id": f3["id"]}]})
        rev = r3.json()["study"]["revision"]
        cur3 = client.get(f"{path}?canvas=true").json()
        ch3 = deepcopy(cur3["study"]["changes"])
        ch3["assignments"][z1] = f1["id"]
        ch3["assignments"][z2] = f3["id"]  # f3 is ONLY on z2, NOT in z1's candidate_ids=[f2]
        saved3 = client.patch(path, json={"expected_revision": rev, "changes": ch3}).json()
        rev = saved3["study"]["revision"]
        rpt3 = client.post(
            f"{path}/reports",
            json={
                "expected_revision": rev, "canvas": True, "zone_id": z1, "surface": "floor",
                "candidate_ids": [f2["id"]], "region_key": "national", "cost_lens": "material_only", "anchor_fill_enabled": False,
            },
        ).json()
        assert f"floor:{f3['id']}" in rpt3["dependencySnapshot"]["materials"]
        live_s3 = poc_canvas.active(app.state.store.get("local", "poc_studies", sid))
        live_d3 = client.get(f"{path}?canvas=true").json()
        live_d3["spatial_inputs"]["floorRules"][f3["id"]]["unitPrice"] = "999"
        res3 = evaluate_freshness(rpt3, live_s3, live_d3)
        assert res3["freshnessStatus"] == "STALE_FROZEN"
        assert "MATERIAL_SPEC_OR_PRICE_CHANGED" in res3["staleReasons"]


def test_codex_round2_p0_a_b_c_d_and_p1_a_hardening(tmp_path):
    """Locks every Codex Round-2 red-team probe: P0-A, P0-B, P0-C, P0-D, P1-A."""
    # 1. P0-A: Same-day/same-price row permutation + HTTP PATCH unit_price=None MUST NOT resurrect old quote!
    header = "材料名称,品牌,部位,种类,规格尺寸,厚度,单价(元/m²),报价类型,地区,含税口径,报价日期,有效期,起订量,阶梯价,每箱面积(m²),包装单位,防火等级,防滑等级,型号,来源链接,备注"
    row_pub_148 = "东鹏 同日砖,东鹏,地面,哑光瓷砖,600×1200 mm,10 mm,148,公开批发参考价,上海,含税,2026-12-01,2027-06-30,12 m²,,1.44,箱,A1,R10,DP-TIE-148,https://www.dongpeng.net/,批发"
    row_frm_148 = "东鹏 同日砖,东鹏,地面,哑光瓷砖,600×1200 mm,10 mm,148,已核验正式报价,上海,含税,2026-12-01,2027-06-30,30 m²,50:138,1.44,箱,A1,R10,DP-TIE-148,https://www.dongpeng.net/,正式"
    seen_tie = []
    for idx, pair in enumerate(([row_pub_148, row_frm_148], [row_frm_148, row_pub_148])):
        app = create_app(tmp_path / f"tie_{idx}")
        create_req, z1, z2 = _seed_shanghai_two_zone(app.state.store)
        with TestClient(app) as client:
            opened = client.post("/api/poc/studies", json=create_req).json()
            sid, rev = opened["study"]["id"], opened["study"]["revision"]
            path = f"/api/poc/studies/{sid}"
            csv_b = ("\n".join([header, *pair]) + "\n").encode("utf-8")
            card = client.post(f"{path}/materials/import-batch", files={"files": ("t.csv", csv_b, "text/csv")}, data={"surface": "floor"}).json()["items"][0]
            add_r = client.post(f"{path}/materials", json={"expected_revision": rev, "materials": [{"material_id": card["id"]}]}).json()
            rule = add_r["spatial_inputs"]["floorRules"][card["id"]]
            seen_tie.append((card["priceTier"], rule["priceTier"], rule["moq"], rule["tiers"]))
            # Clear price via PATCH -> MUST stay unpriced (never resurrect formal 148!)
            rev = add_r["study"]["revision"]
            cleared = client.patch(f"{path}/materials/{card['id']}", json={"expected_revision": rev, "unit_price": None})
            assert cleared.status_code == 200, cleared.text
            c_rule = cleared.json()["spatial_inputs"]["floorRules"][card["id"]]
            assert c_rule["unitPrice"] is None and c_rule["priceTier"] is None
    assert seen_tie[0] == seen_tie[1] == ("formal", "formal", "30", [{"min_quantity": "50", "unit_price": "138"}])

    # 2. P1-A: Multi-range MOQ order-independence & tiers dedupe key + wall manual edit clears old tiers
    rng_old = "威洋 区间砖,威洋石材,地面,天然大理石,600×900 mm,18 mm,320-480/m²,参考区间,上海,含税,2026-10-01,2027-06-30,20 m²,,1.62,箱,A1,R9,WY-RNG-2,https://www.wayonstone.com/,旧区间"
    rng_new = "威洋 区间砖,威洋石材,地面,天然大理石,600×900 mm,18 mm,380-510/m²,参考区间,上海,含税,2026-12-01,2027-06-30,90 m²,,1.62,箱,A1,R9,WY-RNG-2,https://www.wayonstone.com/,新区间"
    rng_moqs = []
    for idx, pair in enumerate(([rng_old, rng_new], [rng_new, rng_old])):
        app = create_app(tmp_path / f"rng_{idx}")
        create_req, _, _ = _seed_shanghai_two_zone(app.state.store)
        with TestClient(app) as client:
            opened = client.post("/api/poc/studies", json=create_req).json()
            sid, rev = opened["study"]["id"], opened["study"]["revision"]
            path = f"/api/poc/studies/{sid}"
            csv_b = ("\n".join([header, *pair]) + "\n").encode("utf-8")
            card = client.post(f"{path}/materials/import-batch", files={"files": ("r.csv", csv_b, "text/csv")}, data={"surface": "floor"}).json()["items"][0]
            add_r = client.post(f"{path}/materials", json={"expected_revision": rev, "materials": [{"material_id": card["id"]}]}).json()
            rule = add_r["spatial_inputs"]["floorRules"][card["id"]]
            rng_moqs.append((rule["rangeLow"], rule["rangeHigh"], rule["moq"]))
    assert rng_moqs[0] == rng_moqs[1] == ("380.0", "510.0", "90")

    # 3. P0-D: Formal material with missing pack_size + MOQ 30 + anchor_fill_enabled=True -> pack_pending, formalTotal=None, purchaseQuantity=30, scenario=4440.00
    app_d = create_app(tmp_path / "p0d")
    create_req, z1, z2 = _seed_shanghai_two_zone(app_d.state.store)
    with TestClient(app_d) as client:
        opened = client.post("/api/poc/studies", json=create_req).json()
        sid, rev = opened["study"]["id"], opened["study"]["revision"]
        path = f"/api/poc/studies/{sid}"
        batch = client.post(f"{path}/materials/import-batch", files={"files": (CSV_PATH.name, CSV_PATH.read_bytes(), "text/csv")}, data={"surface": "floor"}).json()
        by_sku = {c["sku"]: c for c in batch["items"]}
        f1, f2 = by_sku["DP-ZS-6012W"], by_sku["NB-CS-6012G"]
        rev = client.post(f"{path}/materials", json={"expected_revision": rev, "materials": [{"material_id": f1["id"]}, {"material_id": f2["id"]}]}).json()["study"]["revision"]
        # Clear pack_size on f1
        rev = client.patch(f"{path}/materials/{f1['id']}", json={"expected_revision": rev, "pack_size": None}).json()["study"]["revision"]
        cur = client.get(path).json()
        ch = deepcopy(cur["study"]["changes"])
        ch["assignments"][z1] = f1["id"]
        ch["assignments"][z2] = f2["id"]
        ch["measurements"][z1].update(quantity="1.0", confirmed=True)
        ch["measurements"][z2].update(quantity="20.0", confirmed=True)
        ch["spatial_config"]["labor"]["enabled"] = False
        rev = client.patch(path, json={"expected_revision": rev, "changes": ch}).json()["study"]["revision"]
        rpt_d = client.post(
            f"{path}/reports",
            json={
                "expected_revision": rev, "canvas": False, "zone_id": z1, "surface": "floor",
                "candidate_ids": [f2["id"]], "region_key": "national", "cost_lens": "material_only", "anchor_fill_enabled": True,
            },
        ).json()
        zp = rpt_d["candidates"][0]["zonePurchase"]
        assert zp["status"] == "pack_pending"
        assert zp["amount"] is None
        assert zp["purchaseQuantity"] == "30"
        assert zp["scenarioEstimate"]["amount"] == "4440.00"
        assert rpt_d["candidates"][0]["projectOutcome"]["total"] is None

    # 4. P0-B & P0-C: Real PDF page text rejects 90% token_span forgery, dimension/SKU/m2/negative collisions, and non-CNY/non-m2 ranges
    marazzi_pdf = PDF_DIR / "marazzi_it_packing.pdf"
    if marazzi_pdf.is_file():
        def sneaky_llm(_sys, _usr, _pages):
            return (
                {
                    "documentMeta": {"title": "Concept", "docKind": "brand_catalog"},
                    "items": [
                        # 90% token overlap with fabricated number 98765 NOT on page 3
                        {"sku": "B1", "name": "Forged Span", "brand": "Marazzi", "surface": "floor",
                         "unitPrice": 98765, "priceUnit": "m2", "currency": "CNY", "priceTierKind": "public",
                         "citations": {"unitPrice": {"page": 3, "quote": "R284 Concept Bianco 60x60 3 1,08 98765"}}},
                        # Dimension 60x60 collision
                        {"sku": "B2", "name": "Dim Collision", "brand": "Marazzi", "surface": "floor",
                         "unitPrice": 60, "priceUnit": "m2", "currency": "CNY", "priceTierKind": "public",
                         "citations": {"unitPrice": {"page": 3, "quote": "R284 Concept Bianco 60x60"}}},
                        # SKU code R284 collision
                        {"sku": "B3", "name": "SKU Collision", "brand": "Marazzi", "surface": "floor",
                         "unitPrice": 284, "priceUnit": "m2", "currency": "CNY", "priceTierKind": "public",
                         "citations": {"unitPrice": {"page": 3, "quote": "R284 Concept Bianco 60x60"}}},
                        # Non-CNY range (USD/m2) MUST NOT become CNY range
                        {"sku": "C1", "name": "USD Range", "brand": "Marazzi", "surface": "floor",
                         "priceLowM2": 3, "priceHighM2": 23.1, "priceUnit": "m2", "currency": "USD", "priceTierKind": "range",
                         "citations": {"priceRange": {"page": 3, "quote": "3 1,08 23,10"}}},
                        # Unspecified unit range MUST NOT become CNY/m2 range
                        {"sku": "C2", "name": "Unitless Range", "brand": "Marazzi", "surface": "floor",
                         "priceLowM2": 3, "priceHighM2": 23.1, "priceUnit": "", "currency": "CNY", "priceTierKind": "range",
                         "citations": {"priceRange": {"page": 3, "quote": "3 1,08 23,10"}}},
                    ],
                },
                {"promptTokens": 300, "completionTokens": 150, "totalTokens": 450},
                20.0,
            )

        out = extract_pdf_skus_with_llm(marazzi_pdf.read_bytes(), marazzi_pdf.name, page_numbers=[3], llm_runner=sneaky_llm)
        m = {c["sku"]: c for c in out["cards"]}
        for k in ("B1", "B2", "B3"):
            assert m[k]["unitPrice"] is None and m[k]["priceTier"] is None, (k, m[k]["unitPrice"], m[k]["priceTier"])
        for k in ("C1", "C2"):
            assert m[k]["priceTier"] is None and m[k]["priceRangeLow"] is None and m[k]["priceRangeHigh"] is None, (k, m[k]["priceTier"])

    # 5. P0-C adjacent-line pollution, cross-line splice, pseudo-header, and glued currency conflict guard
    from server.adapters.pdf_llm_extractor import _detect_currency_and_unit, _extract_matched_line_context
    two_line_page = "Price 12,50 CNY/m2\nPrice 40-70\nPrice 20-60 USD/m2"
    assert _extract_matched_line_context(two_line_page, "Price 40-70", single_line_only=True) == "Price 40-70"
    assert _extract_matched_line_context(two_line_page, "Price 20-60", single_line_only=True) == "Price 20-60 USD/m2"
    assert _extract_matched_line_context(two_line_page, "CNY/m2 Price 40-70", single_line_only=True) == ""
    assert _detect_currency_and_unit("Price 40-70", "CNY", "m2") == ("UNKNOWN", "unknown")
    assert _detect_currency_and_unit("Price 20-60 USD/m2", "CNY", "m2") == ("USD", "m2")
    assert _detect_currency_and_unit("Price 12,50 CNY/m2 20-60USD/m2", "CNY", "m2") == ("CONFLICT", "unknown")
    assert _detect_currency_and_unit("Price 40-70 /m2", "CNY", "m2", page_header="SKU A 单价 12.50 元/m2\nPrice 40-70 /m2") == ("UNKNOWN", "m2")
    assert _detect_currency_and_unit("Price 40-70 /m2", "CNY", "m2", page_header="单价（元）\nPrice 40-70 /m2") == ("CNY", "m2")
