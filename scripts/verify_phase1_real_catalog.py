"""Phase 1 Real Material Catalog Ingestion & End-to-End Verification Runner for MATERIA.

Verifies all 4 Phase 1 objectives against real non-synthetic PDFs, merchant CSV quotes, and public brand URLs:
1. LLM PDF extraction accuracy + deterministic verbatim page Citation audit (Brand catalogs + Guangzhou Gov Info PDF).
2. Four-tier price isolation (formal / public / range / null inquiry) across backend spatial engine, core engine, and
   frontend client/src/spatialCost.ts parity.
3. Resize / material swap pack rounding, MOQ bump, tiered pricing, and STALE_FROZEN cascading invalidation.
4. Measured latency (P50/P95) and actual token usage & estimated cost ledger.

Run from repo root:
    .venv/Scripts/python.exe scripts/verify_phase1_real_catalog.py
"""
from __future__ import annotations

import json
import os
import shutil
import statistics
import subprocess
import sys
import tempfile
from copy import deepcopy
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

# Isolate data directory BEFORE importing server.app so default .data/ is never touched.
_TEMP_DATA = Path(tempfile.mkdtemp(prefix="materia_phase1_eval_"))
os.environ["MATERIAL_ALPHA_DATA_DIR"] = str(_TEMP_DATA)

from fastapi.testclient import TestClient  # noqa: E402

from server.adapters.merchant_adapter import ingest_merchant_csv_bytes, ingest_public_url_with_telemetry  # noqa: E402
from server.adapters.pdf_llm_extractor import extract_pdf_skus_with_llm  # noqa: E402
from server.app import create_app  # noqa: E402
from server.engine import estimate_project  # noqa: E402
from server import poc_materials, poc_spatial  # noqa: E402

SAMPLES = ROOT / "verification" / "phase1_samples"
PDF_DIR = SAMPLES / "pdfs"
CSV_PATH = SAMPLES / "tile_stone_merchant_quotes_v1.csv"
OUT_JSON = ROOT / "verification" / "phase1_real_catalog_report_2026-12-14.json"
OUT_MD = ROOT / "verification" / "phase1_real_catalog_report_2026-12-14.md"
OUT_SKUS = SAMPLES / "ingested_real_tile_stone_skus_v1.json"


# Hand-verified ground-truth anchors read verbatim from the downloaded official PDFs.
MARAZZI_IT_GT = {
    "R284": {"spec_tokens": ("60", "60"), "thickness": 9.5, "packSizeM2": 1.08, "pcs": 3, "slip": "R10", "page": 3, "unitPrice": None},
    "R28D": {"spec_tokens": ("30", "60"), "thickness": 9.5, "packSizeM2": 1.08, "pcs": 6, "slip": "R10", "page": 3, "unitPrice": None},
    "R288": {"spec_tokens": ("60", "60"), "thickness": 9.5, "packSizeM2": 1.08, "pcs": 3, "slip": "R10", "page": 3, "unitPrice": None},
    "R28G": {"spec_tokens": ("30", "60"), "thickness": 9.5, "packSizeM2": 1.08, "pcs": 6, "slip": "R10", "page": 3, "unitPrice": None},
    "R28C": {"spec_tokens": ("60", "60"), "thickness": 9.5, "packSizeM2": 1.08, "pcs": 3, "slip": "R10", "page": 3, "unitPrice": None},
    "R28J": {"spec_tokens": ("30", "60"), "thickness": 9.5, "packSizeM2": 1.08, "pcs": 6, "slip": "R10", "page": 3, "unitPrice": None},
}

GZ_GOV_GT = {
    # Page 49 (仿花岗岩人行道砖 m² 除税)
    "360500710010010051": {"unitPrice": 77.77, "unit": "m2", "page": 49, "taxMode": "excluded"},
    "360500710190010071": {"unitPrice": 85.29, "unit": "m2", "page": 49, "taxMode": "excluded"},
    "360500710400010071": {"unitPrice": 82.11, "unit": "m2", "page": 49, "taxMode": "excluded"},
    "360500710000000161": {"unitPrice": 85.79, "unit": "m2", "page": 49, "taxMode": "excluded"},
    "360500710000000191": {"unitPrice": 85.78, "unit": "m2", "page": 49, "taxMode": "excluded"},
    "360500710000000211": {"unitPrice": 85.81, "unit": "m2", "page": 49, "taxMode": "excluded"},
    # Page 50 (花岗岩人行道砖/广场铺装地砖 m² 除税 + 麻石花岗岩路侧石 块)
    "360500710000000221": {"unitPrice": 180.02, "unit": "m2", "page": 50, "taxMode": "excluded"},
    "360500710000000231": {"unitPrice": 232.09, "unit": "m2", "page": 50, "taxMode": "excluded"},
    "360500710000000241": {"unitPrice": 180.50, "unit": "m2", "page": 50, "taxMode": "excluded"},
    "360500710000000251": {"unitPrice": 235.55, "unit": "m2", "page": 50, "taxMode": "excluded"},
    "360500710000000261": {"unitPrice": 275.69, "unit": "m2", "page": 50, "taxMode": "excluded"},
    "360900130310210011": {"unitPrice": 338.30, "unit": "m2", "page": 50, "taxMode": "excluded"},
    "360900130000220011": {"unitPrice": 391.03, "unit": "m2", "page": 50, "taxMode": "excluded"},
    "360500710000000301": {"unitPrice": 205.10, "unit": "m2", "page": 50, "taxMode": "excluded"},
    "360900130310210021": {"unitPrice": 373.39, "unit": "m2", "page": 50, "taxMode": "excluded"},
    "360700220000011372": {"unitPrice": None, "rawPiecePrice": 175.44, "unit": "piece", "page": 50, "taxMode": "excluded"},
    "360700220000011392": {"unitPrice": None, "rawPiecePrice": 139.76, "unit": "piece", "page": 50, "taxMode": "excluded"},
    "360700230000011272": {"unitPrice": None, "rawPiecePrice": 92.31, "unit": "piece", "page": 50, "taxMode": "excluded"},
}


def _check_js_parity(response_payload: dict) -> dict:
    """Run client/src/spatialCost.ts via Node and assert bit-for-bit equality with Python poc_spatial."""
    node = shutil.which("node")
    if not node:
        return {"ran": False, "passed": False, "error": "node_not_found"}
    run = subprocess.run(
        [
            node,
            "--experimental-strip-types",
            "--input-type=module",
            "-e",
            """
            import { calculateSpatial } from './client/src/spatialCost.ts';
            let raw = '';
            process.stdin.setEncoding('utf8');
            for await (const part of process.stdin) raw += part;
            const data = JSON.parse(raw);
            console.log(JSON.stringify(calculateSpatial(data.study.changes, data.replacement.board.zones, data.spatial_inputs)));
            """,
        ],
        cwd=ROOT,
        input=json.dumps(response_payload),
        capture_output=True,
        text=True,
        encoding="utf-8",
        timeout=20,
    )
    if run.returncode != 0:
        return {"ran": True, "passed": False, "error": run.stderr[:400]}
    actual = json.loads(run.stdout)
    expected = response_payload["spatial"]
    passed = actual == expected
    return {
        "ran": True,
        "passed": passed,
        "pyKnownSubtotal": expected["knownSubtotal"],
        "jsKnownSubtotal": actual["knownSubtotal"],
        "pyFormalTotal": expected["formalTotal"],
        "jsFormalTotal": actual["formalTotal"],
        "pyTotal": expected["total"],
        "jsTotal": actual["total"],
        "diffSummary": None if passed else "mismatch_between_py_and_ts",
    }


def _seed_study_workspace(store):
    """Create a real confirmed 2-zone Shanghai study board backed by a confirmed drawing."""
    from server.drawings import geometry_area

    project = store.write("local", "projects", {"name": "Phase 1 上海双区实材验算", "lines": []})
    document = store.write("local", "documents", {"filename": "shanghai-floorplan.pdf", "sha256": "0" * 64})
    pts_a = [[0, 0], [500, 0], [500, 370], [0, 370], [0, 0]]
    pts_b = [[600, 0], [1400, 0], [1400, 400], [600, 400], [600, 0]]
    regions = [
        {"id": "a", "name": "前厅主入口", "points": pts_a, "area": geometry_area(pts_a, "0.01"), "confirmed": True, "page": 1},
        {"id": "b", "name": "展陈通廊", "points": pts_b, "area": geometry_area(pts_b, "0.01"), "confirmed": True, "page": 1},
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
            {"id": "fin-a", "code": "FL-A", "name": "前厅主入口地面", "material_id": mat["id"], "material_revision": 1, "quote_id": None, "quote_revision": None},
            {"id": "fin-b", "code": "FL-B", "name": "展陈通廊地面", "material_id": mat["id"], "material_revision": 1, "quote_id": None, "quote_revision": None},
        ],
        "zones": [
            {"id": "zone-a", "name": "前厅主入口", "surface_type": "floor", "unit": "m2", "quantity": regions[0]["area"], "waste_rate": "0.08",
             "finish_id": "fin-a", "locked": False, "points": pts_a, "drawing_id": drawing["id"], "drawing_revision": 1, "region_id": "a", "page": 1},
            {"id": "zone-b", "name": "展陈通廊", "surface_type": "floor", "unit": "m2", "quantity": regions[1]["area"], "waste_rate": "0.08",
             "finish_id": "fin-b", "locked": False, "points": pts_b, "drawing_id": drawing["id"], "drawing_revision": 1, "region_id": "b", "page": 1},
        ],
    }
    saved_board = store.write("local", "workbenches", board)
    create_payload = {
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
    return create_payload, "zone-a", "zone-b"


def run_verification() -> dict:
    print("[1/5] Running live LLM + verbatim Citation extraction on real PDFs...")
    pdf_jobs = [
        {
            "key": "marazzi_it_packing",
            "path": PDF_DIR / "marazzi_it_packing.pdf",
            "pages": [2, 3],
            "doc_kind": "brand_catalog",
            "source_url": "https://www.marazzi.it/pdf_generator/?id_website=4&id_collection=434",
            "source_label": "Marazzi Group / Ragno Concept 官方规格与装箱手册 PDF",
            "max_items": 8,
        },
        {
            "key": "marazzi_cn_packing",
            "path": PDF_DIR / "marazzi_cn_packing.pdf",
            "pages": [2],
            "doc_kind": "brand_catalog",
            "source_url": "https://www.marazzichina.cn/media/documenticollezioni/Marazzi_China_Plaza_2021.pdf",
            "source_label": "Marazzi China Puro Plaza 2021 官方中英画册 PDF",
            "max_items": 6,
        },
        {
            "key": "gz_gov_info_p49_p50",
            "path": PDF_DIR / "gz_gov_info_2025_09.pdf",
            "pages": [49, 50],
            "doc_kind": "gov_info_price",
            "source_url": "https://zfcj.gz.gov.cn/attachment/7/7915/7915462/10497230.pdf",
            "source_label": "广州市建设工程造价管理站 2025-09 信息价(穗建造价〔2025〕131号)",
            "max_items": 14,
        },
        {
            "key": "florim_floortech",
            "path": PDF_DIR / "florim_floortech.pdf",
            "pages": [1, 2],
            "doc_kind": "brand_catalog",
            "source_url": "https://ceramicmatrix-media.nyc3.cdn.digitaloceanspaces.com/wp-content/uploads/2023/11/Architectural_design_Floortech_en.pdf",
            "source_label": "Florim Floortech 9mm 官方技术参数 PDF",
            "max_items": 3,
        },
        {
            "key": "cosentino_dekton",
            "path": PDF_DIR / "cosentino_dekton.pdf",
            "pages": [1, 2],
            "doc_kind": "brand_catalog",
            "source_url": "https://content.cosentino.com/alldocuments/dekton/technical-info/technical-datasheet/Dekton-technical-datasheet-ASTM-EN.pdf",
            "source_label": "Cosentino Dekton 岩板官方技术参数 PDF",
            "max_items": 3,
        },
    ]

    pdf_results = []
    all_cards: list[dict] = []
    for job in pdf_jobs:
        raw = job["path"].read_bytes()
        res = extract_pdf_skus_with_llm(
            raw,
            job["path"].name,
            page_numbers=job["pages"],
            doc_kind=job["doc_kind"],
            default_surface="floor",
            source_url=job["source_url"],
            source_label=job["source_label"],
            provider=os.getenv("MATERIA_EVAL_PROVIDER", "auto"),
            max_items=job["max_items"],
        )
        t = res["telemetry"]
        print(
            f"  - {job['key']}: {t['extractedCardCount']} SKUs | cites {t['citationsVerified']}/{t['citationsChecked']} "
            f"({t['citationVerificationRate']*100:.1f}%) | {t['llmLatencyMs']}ms | {t['usage']['totalTokens']} tok | ${t['estimatedCostUsd']:.5f}"
        )
        pdf_results.append({"key": job["key"], **res})
        all_cards.extend(res["cards"])

    # Ground-truth audit on Marazzi IT packing PDF + GZ Gov Info PDF
    marazzi_cards = next(r["cards"] for r in pdf_results if r["key"] == "marazzi_it_packing")
    marazzi_by_sku = {str(c.get("sku", "")).strip().upper(): c for c in marazzi_cards}
    marazzi_checks = []
    marazzi_field_pass = 0
    marazzi_field_total = 0
    bad_cases = []

    for sku, gt in MARAZZI_IT_GT.items():
        c = marazzi_by_sku.get(sku)
        if not c:
            marazzi_field_total += 5
            bad_cases.append({"source": "marazzi_it_packing.pdf", "sku": sku, "issue": "SKU missing from extraction"})
            marazzi_checks.append({"sku": sku, "found": False})
            continue
        spec_ok = all(tok in str(c.get("spec") or "") for tok in gt["spec_tokens"])
        thick_ok = "9.5" in str(c.get("thickness") or "")
        pack_ok = c.get("packSizeM2") is not None and abs(float(c["packSizeM2"]) - gt["packSizeM2"]) < 0.01
        slip_ok = str(c.get("slipGrade") or "").upper() == gt["slip"]
        price_ok = c.get("unitPrice") is None
        checks = {"spec": spec_ok, "thickness": thick_ok, "packSizeM2": pack_ok, "slipGrade": slip_ok, "noHallucinatedPrice": price_ok}
        marazzi_field_total += len(checks)
        marazzi_field_pass += sum(checks.values())
        for k, ok in checks.items():
            if not ok:
                bad_cases.append({"source": "marazzi_it_packing.pdf", "sku": sku, "field": k, "got": c.get(k), "expected": gt})
        marazzi_checks.append({"sku": sku, "found": True, "checks": checks, "page": c.get("pdfEvidence", {}).get("page")})

    gz_cards = next(r["cards"] for r in pdf_results if r["key"] == "gz_gov_info_p49_p50")
    gz_by_sku = {str(c.get("sku", "")).strip(): c for c in gz_cards}
    gz_matched = 0
    gz_field_pass = 0
    gz_field_total = 0
    gz_non_m2_blocked = 0
    gz_checks = []
    for sku, c in gz_by_sku.items():
        gt = GZ_GOV_GT.get(sku)
        if not gt:
            continue
        gz_matched += 1
        page_ok = c.get("pdfEvidence", {}).get("page") == gt["page"]
        q0 = (c.get("priceQuotes") or [{}])[0]
        tax_ok = q0.get("taxMode") == gt["taxMode"]
        if gt["unit"] == "m2":
            price_ok = c.get("unitPrice") is not None and abs(float(c["unitPrice"]) - gt["unitPrice"]) < 0.02
            tier_ok = c.get("priceTier") == "public"
        else:
            # Non-m² unit ('块') MUST keep unitPrice=None!
            price_ok = c.get("unitPrice") is None and q0.get("amount") is not None and abs(float(q0["amount"]) - gt["rawPiecePrice"]) < 0.02
            tier_ok = c.get("priceTier") is None
            if c.get("unitPrice") is None:
                gz_non_m2_blocked += 1
        checks = {"page": page_ok, "taxMode": tax_ok, "unitPriceHonesty": price_ok, "priceTier": tier_ok}
        gz_field_total += len(checks)
        gz_field_pass += sum(checks.values())
        for k, ok in checks.items():
            if not ok:
                bad_cases.append({"source": "gz_gov_info_2025_09.pdf", "sku": sku, "field": k, "got": {"unitPrice": c.get("unitPrice"), "priceTier": c.get("priceTier"), "page": c.get("pdfEvidence", {}).get("page"), "taxMode": q0.get("taxMode")}, "expected": gt})
        gz_checks.append({"sku": sku, "name": c.get("name"), "checks": checks})

    print("[2/5] Ingesting standard merchant CSV quote table (4 tiers + MOQ + tiers)...")
    csv_res = ingest_merchant_csv_bytes(CSV_PATH.read_bytes(), CSV_PATH.name, default_surface="floor")
    csv_cards = csv_res["cards"]
    all_cards.extend(csv_cards)
    print(f"  - CSV: {len(csv_cards)} SKUs | tiers={csv_res['telemetry']['tierCounts']} | {csv_res['telemetry']['latencyMs']}ms")

    print("[3/5] Ingesting live public official brand product URLs...")
    url_results = []
    cache_dir = _TEMP_DATA / "url_cache"
    cache_dir.mkdir(parents=True, exist_ok=True)
    for url in (
        "https://1295.marcopolo.com.cn/catalogue/bo-te-lan_21/",
        "https://www.gani.com.cn/ProductDetails/%E5%A1%9E%E9%98%BF%E6%8B%89%E7%B1%B3%E7%81%B0",
    ):
        try:
            u_res = ingest_public_url_with_telemetry(url, "floor", cache_dir)
            url_results.append({"ok": True, **u_res["telemetry"], "name": u_res["card"].get("name"), "brand": u_res["card"].get("brand")})
            all_cards.append(u_res["card"])
            print(f"  - URL OK: {u_res['card'].get('name')} | {u_res['telemetry']['latencyMs']}ms | spec={u_res['card'].get('spec')}")
        except Exception as exc:
            url_results.append({"ok": False, "url": url, "error": str(exc)})
            print(f"  - URL ERR: {url} -> {exc}")

    # Save clean ingested catalog snapshot for Phase 2 reuse
    OUT_SKUS.write_text(json.dumps({"generatedAt": datetime.now(timezone.utc).isoformat(), "count": len(all_cards), "items": all_cards}, ensure_ascii=False, indent=2), encoding="utf-8")

    print("[4/5] Running E2E Four-Tier Isolation + Python/TS Parity + Math + STALE_FROZEN checks...")
    app = create_app(_TEMP_DATA / "app_store")
    create_req, z_lobby, z_gallery = _seed_study_workspace(app.state.store)

    with TestClient(app) as client:
        opened_resp = client.post("/api/poc/studies", json=create_req)
        assert opened_resp.status_code == 200, f"create study failed: {opened_resp.text}"
        opened = opened_resp.json()
        sid = opened["study"]["id"]
        path = f"/api/poc/studies/{sid}"
        study_rev = opened["study"]["revision"]

        # 1) Upload real merchant CSV via real HTTP POST {path}/materials/import-batch
        batch_resp = client.post(
            f"{path}/materials/import-batch",
            files={"files": (CSV_PATH.name, CSV_PATH.read_bytes(), "text/csv")},
            data={"surface": "floor"},
        )
        assert batch_resp.status_code == 200, f"import-batch failed: {batch_resp.text}"
        batch_items = batch_resp.json()["items"]
        csv_by_sku = {c["sku"]: c for c in batch_items}

        # 2) Upload real Marazzi PDF via real HTTP POST {path}/materials/import-pdf-llm
        pdf_http_resp = client.post(
            f"{path}/materials/import-pdf-llm",
            files={"file": ("marazzi_it_packing.pdf", (PDF_DIR / "marazzi_it_packing.pdf").read_bytes(), "application/pdf")},
            data={
                "surface": "floor",
                "doc_kind": "brand_catalog",
                "pages": "3",
                "source_url": "https://www.marazzi.it/pdf_generator/?id_website=4&id_collection=434",
                "source_label": "Marazzi Group / Ragno Concept 官方规格与装箱手册 PDF",
            },
        )
        assert pdf_http_resp.status_code == 200, f"import-pdf-llm failed: {pdf_http_resp.text}"
        http_marazzi_items = pdf_http_resp.json()["items"]
        sku_marazzi = next((c for c in http_marazzi_items if str(c.get("sku", "")).upper() == "R284"), http_marazzi_items[0])

        sku_formal_1 = csv_by_sku["DP-ZS-6012W"]     # ¥148, pack 1.44, MOQ 30, tiers 50:138;120:126
        sku_formal_2 = csv_by_sku["NB-CS-6012G"]     # ¥168, pack 1.44, MOQ 20, tiers 80:155;150:142
        sku_public = csv_by_sku["GN-SAL-9015"]       # ¥368, public wholesale ref, pack 2.70
        sku_range = csv_by_sku["WY-MB-6090W"]        # ¥320-480/m² range only, pack 1.62
        sku_null = csv_by_sku["GN-KL-6012W"]         # null inquiry, pack 1.44

        # Commit all 6 real test SKUs into the study pool (3 per Commit call due to max_length=3)
        for chunk in ([sku_formal_1, sku_formal_2, sku_public], [sku_range, sku_null, sku_marazzi]):
            r = client.post(
                f"{path}/materials",
                json={
                    "expected_revision": study_rev,
                    "materials": [{"material_id": c["id"]} for c in chunk],
                },
            )
            assert r.status_code == 200, f"commit failed: {r.text}"
            study_rev = r.json()["study"]["revision"]

        def preview_with(z_lobby_mid: str, z_gallery_mid: str, z_lobby_qty: str = "18.5", z_gallery_qty: str = "32.0"):
            cur = client.get(path).json()
            changes = deepcopy(cur["study"]["changes"])
            changes["assignments"][z_lobby] = z_lobby_mid
            changes["assignments"][z_gallery] = z_gallery_mid
            changes["measurements"][z_lobby].update(quantity=z_lobby_qty, confirmed=True)
            changes["measurements"][z_gallery].update(quantity=z_gallery_qty, confirmed=True)
            cfg = changes["spatial_config"]
            for z in (z_lobby, z_gallery):
                for section in ("walls", "ceilings", "splices"):
                    if z in cfg[section]:
                        cfg[section][z]["enabled"] = False
            cfg["labor"]["enabled"] = False
            resp = client.post(f"{path}/preview", json={"expected_revision": cur["study"]["revision"], "changes": changes})
            assert resp.status_code == 200, resp.text
            return resp.json(), changes

        # Scenario A: Pure Tier 1 (formal + formal) -> formalTotal unlocked!
        sc_a, changes_a = preview_with(sku_formal_1["id"], sku_formal_2["id"], "18.5", "32.0")
        parity_a = _check_js_parity(sc_a)
        # Math verification on Scenario A:
        # z-lobby: 18.5 * 1.08 = 19.98 m² -> ceil(19.98/1.44)=14 boxes=20.16 m² < MOQ 30 -> ceil(30/1.44)=21 boxes=30.24 m² * 148 = 4475.52
        # z-gallery: 32.0 * 1.08 = 34.56 m² -> ceil(34.56/1.44)=24 boxes=34.56 m² (>= MOQ 20, < tier 80) * 168 = 5806.08
        # Total = 10281.60
        row_a1 = next(r for r in sc_a["spatial"]["rows"] if r["id"] == sku_formal_1["id"])
        row_a2 = next(r for r in sc_a["spatial"]["rows"] if r["id"] == sku_formal_2["id"])
        sc_a_ok = (
            sc_a["spatial"]["total"] == "10281.60"
            and sc_a["spatial"]["formalTotal"] == "10281.60"
            and sc_a["spatial"]["formalBlockedReasons"] == []
            and row_a1["packCount"] == "21"
            and row_a1["purchaseQuantity"] == "30.24"
            and row_a1["amount"] == "4475.52"
            and row_a2["packCount"] == "24"
            and row_a2["amount"] == "5806.08"
            and parity_a["passed"]
        )

        # Scenario B: Tier 1 (formal) + Tier 2 (public wholesale) -> isolated subtotals, formalTotal BLOCKED!
        sc_b, _ = preview_with(sku_formal_1["id"], sku_public["id"], "18.5", "32.0")
        parity_b = _check_js_parity(sc_b)
        sc_b_ok = (
            sc_b["spatial"]["formalTotal"] is None
            and "HAS_PUBLIC_REFERENCE_PRICES" in sc_b["spatial"]["formalBlockedReasons"]
            and sc_b["spatial"]["tierSubtotals"]["formal"] == "4475.52"
            and Decimal(sc_b["spatial"]["tierSubtotals"]["public"]) > 0
            and sc_b["spatial"]["tierCounts"]["formal"] == 1
            and sc_b["spatial"]["tierCounts"]["public"] == 1
            and parity_b["passed"]
        )

        # Scenario C: Tier 1 (formal) + Tier 3 (range_only ¥320-480/m²) -> BOTH total & formalTotal BLOCKED!
        sc_c, _ = preview_with(sku_formal_1["id"], sku_range["id"], "18.5", "32.0")
        parity_c = _check_js_parity(sc_c)
        row_c_rng = next(r for r in sc_c["spatial"]["rows"] if r["id"] == sku_range["id"])
        # z-gallery range SKU: 32 * 1.08 = 34.56 -> ceil(34.56/1.62)=22 boxes = 35.64 m² -> range [11404.80, 17107.20]
        sc_c_ok = (
            sc_c["spatial"]["total"] is None
            and sc_c["spatial"]["formalTotal"] is None
            and sc_c["spatial"]["rangeOnlyCount"] == 1
            and "HAS_RANGE_ONLY_ITEMS" in sc_c["spatial"]["formalBlockedReasons"]
            and row_c_rng["status"] == "range_only"
            and row_c_rng["unitPrice"] is None
            and row_c_rng["amount"] is None
            and row_c_rng["rangeAmountLow"] == "11404.80"
            and row_c_rng["rangeAmountHigh"] == "17107.20"
            and sc_c["spatial"]["knownSubtotal"] == "4475.52"
            and parity_c["passed"]
        )

        # Scenario D: Tier 1 (formal) + Tier 4 (null inquiry) -> BOTH total & formalTotal BLOCKED, NEVER ¥0!
        sc_d, _ = preview_with(sku_formal_1["id"], sku_null["id"], "18.5", "32.0")
        parity_d = _check_js_parity(sc_d)
        row_d_null = next(r for r in sc_d["spatial"]["rows"] if r["id"] == sku_null["id"])
        sc_d_ok = (
            sc_d["spatial"]["total"] is None
            and sc_d["spatial"]["formalTotal"] is None
            and sc_d["spatial"]["unpricedCount"] == 1
            and "HAS_UNPRICED_ITEMS" in sc_d["spatial"]["formalBlockedReasons"]
            and row_d_null["status"] == "unpriced"
            and row_d_null["unitPrice"] is None
            and row_d_null["amount"] is None
            and row_d_null["knownAmount"] is None
            and sc_d["spatial"]["knownSubtotal"] == "4475.52"
            and parity_d["passed"]
        )

        # Scenario E: Resize + Tier Price Break + Swap to Real Marazzi PDF SKU + STALE_FROZEN cascading invalidation!
        saved_e1 = client.patch(path, json={"expected_revision": study_rev, "changes": changes_a})
        assert saved_e1.status_code == 200, saved_e1.text
        study_rev = saved_e1.json()["study"]["revision"]

        freeze_req = {
            "expected_revision": study_rev,
            "canvas": False,
            "zone_id": z_lobby,
            "surface": "floor",
            "candidate_ids": [sku_formal_2["id"], sku_marazzi["id"]],
            "region_key": "national",
            "cost_lens": "material_only",
            "anchor_fill_enabled": False,
            "title": "Phase 1 冻结基线报告",
        }
        rpt1 = client.post(f"{path}/reports", json=freeze_req)
        assert rpt1.status_code == 200, rpt1.text
        rpt1_body = rpt1.json()
        rpt1_id = rpt1_body["reportId"]

        fresh_before = client.get(f"{path}/reports/{rpt1_id}/freshness").json()

        # Step E2: Resize z_lobby from 18.5 -> 48.0 m² (48.0 * 1.08 = 51.84 m² -> 36 boxes = 51.84 m² >= tier 50 -> ¥138/m² = ¥7153.92!)
        changes_resized = deepcopy(changes_a)
        changes_resized["measurements"][z_lobby].update(quantity="48.0", confirmed=True, note="现场复尺扩大")
        saved_e2 = client.patch(path, json={"expected_revision": study_rev, "changes": changes_resized})
        assert saved_e2.status_code == 200, saved_e2.text
        e2_body = saved_e2.json()
        study_rev = e2_body["study"]["revision"]
        parity_e2 = _check_js_parity(e2_body)
        row_e2 = next(r for r in e2_body["spatial"]["rows"] if r["id"] == sku_formal_1["id"])
        tier_break_ok = (
            row_e2["packCount"] == "36"
            and row_e2["purchaseQuantity"] == "51.84"
            and row_e2["unitPrice"] == "138"
            and row_e2["amount"] == "7153.92"
            and parity_e2["passed"]
        )

        # Verify rpt1 immediately flipped to STALE_FROZEN with ZONE_MEASUREMENT_CHANGED while replay stays immutable!
        fresh_after_resize = client.get(f"{path}/reports/{rpt1_id}/freshness").json()
        history_after_resize = client.get(f"{path}/reports").json()["reports"]
        replay_after_resize = client.get(f"{path}/reports/{rpt1_id}").json()
        stale_resize_ok = (
            fresh_before["freshnessStatus"] == "FRESH"
            and fresh_after_resize["freshnessStatus"] == "STALE_FROZEN"
            and "ZONE_MEASUREMENT_CHANGED" in fresh_after_resize["staleReasons"]
            and "STUDY_REVISION_DRIFT" in fresh_after_resize["staleReasons"]
            and history_after_resize[0]["freshnessStatus"] == "STALE_FROZEN"
            and replay_after_resize == rpt1_body
        )

        # Step E3: Freeze rpt2 at resized state, then SWAP z_lobby material to real Marazzi PDF SKU R284 (pack 1.08, unitPrice=None)
        rpt2 = client.post(f"{path}/reports", json={**freeze_req, "expected_revision": study_rev, "title": "Phase 1 改尺后重冻报告"}).json()
        rpt2_id = rpt2["reportId"]
        changes_swapped = deepcopy(changes_resized)
        changes_swapped["assignments"][z_lobby] = sku_marazzi["id"]
        saved_e3 = client.patch(path, json={"expected_revision": study_rev, "changes": changes_swapped})
        assert saved_e3.status_code == 200, saved_e3.text
        e3_body = saved_e3.json()
        parity_e3 = _check_js_parity(e3_body)
        row_marazzi = next(r for r in e3_body["spatial"]["rows"] if r["id"] == sku_marazzi["id"])
        marazzi_swap_ok = (
            row_marazzi["packCount"] == "48"
            and row_marazzi["purchaseQuantity"] == "51.84"
            and row_marazzi["status"] == "unpriced"
            and row_marazzi["amount"] is None
            and e3_body["spatial"]["total"] is None
            and parity_e3["passed"]
        )
        fresh_after_swap = client.get(f"{path}/reports/{rpt2_id}/freshness").json()
        stale_swap_ok = (
            fresh_after_swap["freshnessStatus"] == "STALE_FROZEN"
            and "MATERIAL_ASSIGNMENT_CHANGED" in fresh_after_swap["staleReasons"]
            and "STUDY_REVISION_DRIFT" in fresh_after_swap["staleReasons"]
        )

        # Core engine.py project_quote strict gate + material revision drift check
        eng_project_strict = {
            "id": "p-strict",
            "revision": 1,
            "as_of": "2026-12-14",
            "region": "上海",
            "estimate_mode": "project_quote",
            "cost_boundary": "material",
            "lines": [
                {"id": "l1", "material_id": "m-pub", "quote_id": "q-pub", "quote_revision": 1, "quantity": "40", "unit": "m2", "waste_rate": "0.08"},
                {"id": "l2", "material_id": "m-rev", "quote_id": "q-rev", "quote_revision": 1, "quantity": "40", "unit": "m2", "waste_rate": "0.08"},
            ],
        }
        eng_mats = [
            {"id": "m-pub", "revision": 1, "unit": "m2", "pack_size": "2.70", "pack_unit": "箱", "category": "tile"},
            {"id": "m-rev", "revision": 2, "unit": "m2", "pack_size": "1.44", "pack_unit": "箱", "category": "tile"},  # bumped rev!
        ]
        eng_quotes = [
            {"id": "q-pub", "revision": 1, "material_id": "m-pub", "material_revision": 1, "unit_price": "368", "price_unit": "m2",
             "currency": "CNY", "region": "上海", "quoted_on": "2026-12-01", "valid_until": "2027-06-30", "tax_mode": "included",
             "scope": "material", "price_kind": "public_reference", "status": "approved", "moq": "10", "tiers": []},
            {"id": "q-rev", "revision": 1, "material_id": "m-rev", "material_revision": 1, "unit_price": "148", "price_unit": "m2",
             "currency": "CNY", "region": "上海", "quoted_on": "2026-12-01", "valid_until": "2027-06-30", "tax_mode": "included",
             "scope": "material", "price_kind": "project_quote", "status": "approved", "moq": "30", "tiers": []},
        ]
        eng_out = estimate_project(eng_project_strict, eng_mats, eng_quotes)
        engine_gate_ok = (
            eng_out["status"] == "blocked"
            and eng_out["total"] is None
            and any("参考价不能作为项目报价" in m["reason"] for m in eng_out["missing"])
            and any("材料规格版本与项目材料版本不匹配" in m["reason"] for m in eng_out["missing"])
        )

    # Aggregate latency & token cost ledger
    pdf_telemetries = [r["telemetry"] for r in pdf_results]
    llm_latencies = sorted(t["llmLatencyMs"] for t in pdf_telemetries)
    total_prompt = sum(t["usage"]["promptTokens"] for t in pdf_telemetries)
    total_comp = sum(t["usage"]["completionTokens"] for t in pdf_telemetries)
    total_tokens = sum(t["usage"]["totalTokens"] for t in pdf_telemetries)
    total_usd = round(sum(t["estimatedCostUsd"] for t in pdf_telemetries), 6)
    total_cny = round(sum(t["estimatedCostCny"] for t in pdf_telemetries), 6)
    total_cites_checked = sum(t["citationsChecked"] for t in pdf_telemetries)
    total_cites_verified = sum(t["citationsVerified"] for t in pdf_telemetries)

    p50_ms = round(statistics.median(llm_latencies), 2) if llm_latencies else 0.0
    p95_idx = min(len(llm_latencies) - 1, max(0, int(round(0.95 * (len(llm_latencies) - 1)))))
    p95_ms = round(llm_latencies[p95_idx], 2) if llm_latencies else 0.0

    report_data = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "totalIngestedSkus": len(all_cards),
        "sourceBreakdown": {
            "pdfBrandCatalogSkus": sum(len(r["cards"]) for r in pdf_results if r["key"] != "gz_gov_info_p49_p50"),
            "pdfGovInfoPriceSkus": len(gz_cards),
            "merchantCsvSkus": len(csv_cards),
            "publicBrandUrlSkus": sum(1 for u in url_results if u.get("ok")),
        },
        "objective1_extractionAndCitations": {
            "pdfRuns": pdf_telemetries,
            "citationsCheckedTotal": total_cites_checked,
            "citationsVerifiedTotal": total_cites_verified,
            "citationVerificationRate": round(total_cites_verified / total_cites_checked, 4) if total_cites_checked else 1.0,
            "marazziGroundTruth": {
                "skusExpected": len(MARAZZI_IT_GT),
                "skusFound": sum(1 for x in marazzi_checks if x["found"]),
                "fieldPass": marazzi_field_pass,
                "fieldTotal": marazzi_field_total,
                "fieldAccuracy": round(marazzi_field_pass / marazzi_field_total, 4) if marazzi_field_total else 0.0,
                "details": marazzi_checks,
            },
            "gzGovGroundTruth": {
                "gtSkusMatched": gz_matched,
                "fieldPass": gz_field_pass,
                "fieldTotal": gz_field_total,
                "fieldAccuracy": round(gz_field_pass / gz_field_total, 4) if gz_field_total else 0.0,
                "nonM2PiecePricesBlockedFromM2": gz_non_m2_blocked,
                "details": gz_checks,
            },
            "badCases": bad_cases,
            "urlImports": url_results,
        },
        "objective2_fourTierPriceIsolation": {
            "scenarioA_pureFormal": {"passed": sc_a_ok, "spatial": {k: sc_a["spatial"][k] for k in ("total", "formalTotal", "knownSubtotal", "formalBlockedReasons", "tierSubtotals", "tierCounts")}, "jsParity": parity_a},
            "scenarioB_mixedFormalAndPublic": {"passed": sc_b_ok, "spatial": {k: sc_b["spatial"][k] for k in ("total", "formalTotal", "knownSubtotal", "formalBlockedReasons", "tierSubtotals", "tierCounts")}, "jsParity": parity_b},
            "scenarioC_withRangeOnly": {"passed": sc_c_ok, "spatial": {k: sc_c["spatial"][k] for k in ("total", "formalTotal", "knownSubtotal", "rangeOnlyCount", "formalBlockedReasons", "tierCounts")}, "rangeRow": {k: row_c_rng[k] for k in ("status", "unitPrice", "amount", "rangeAmountLow", "rangeAmountHigh", "packCount")}, "jsParity": parity_c},
            "scenarioD_withNullInquiry": {"passed": sc_d_ok, "spatial": {k: sc_d["spatial"][k] for k in ("total", "formalTotal", "knownSubtotal", "unpricedCount", "formalBlockedReasons", "tierCounts")}, "nullRow": {k: row_d_null[k] for k in ("status", "unitPrice", "amount", "knownAmount")}, "jsParity": parity_d},
            "coreEngineProjectQuoteAndRevGate": {"passed": engine_gate_ok, "status": eng_out["status"], "missing": eng_out["missing"]},
        },
        "objective3_mathAndStaleFrozen": {
            "moqAndWholeBoxRounding_passed": sc_a_ok,
            "resizeAndTierBreak_passed": tier_break_ok,
            "resizeDetail": {"areaBefore": "18.5", "areaAfter": "48.0", "packCount": row_e2["packCount"], "purchaseQty": row_e2["purchaseQuantity"], "tierUnitPrice": row_e2["unitPrice"], "amount": row_e2["amount"], "jsParity": parity_e2},
            "materialSwapToRealMarazziPdfSku_passed": marazzi_swap_ok,
            "swapDetail": {"sku": sku_marazzi["sku"], "packSizeM2": sku_marazzi["packSizeM2"], "packCount": row_marazzi["packCount"], "status": row_marazzi["status"], "totalAfterSwap": e3_body["spatial"]["total"], "jsParity": parity_e3},
            "staleFrozenOnResize_passed": stale_resize_ok,
            "staleResizeEvidence": {"before": fresh_before, "after": fresh_after_resize},
            "staleFrozenOnSwap_passed": stale_swap_ok,
            "staleSwapEvidence": fresh_after_swap,
        },
        "objective4_latencyAndTokenCost": {
            "pdfCount": len(pdf_telemetries),
            "llmLatencyMs_P50": p50_ms,
            "llmLatencyMs_P95": p95_ms,
            "totalPromptTokens": total_prompt,
            "totalCompletionTokens": total_comp,
            "totalTokens": total_tokens,
            "totalEstimatedCostUsd": total_usd,
            "totalEstimatedCostCny": total_cny,
            "avgCostPerPdfCny": round(total_cny / len(pdf_telemetries), 6) if pdf_telemetries else 0.0,
            "csvIngestionMs": csv_res["telemetry"]["latencyMs"],
            "urlIngestionLatenciesMs": [u.get("latencyMs") for u in url_results if u.get("ok")],
        },
    }

    OUT_JSON.write_text(json.dumps(report_data, ensure_ascii=False, indent=2), encoding="utf-8")
    _write_markdown_report(report_data)
    print(f"[5/5] Done! Total real SKUs={len(all_cards)} | Report written to {OUT_MD}")
    return report_data


def _write_markdown_report(d: dict) -> None:
    o1 = d["objective1_extractionAndCitations"]
    o2 = d["objective2_fourTierPriceIsolation"]
    o3 = d["objective3_mathAndStaleFrozen"]
    o4 = d["objective4_latencyAndTokenCost"]
    sb = d["sourceBreakdown"]
    lines = [
        "# MATERIA Phase 1 真实材料库接入与端到端验证报告（2026-12-14）",
        "",
        f"> **实测时间**：`{d['generatedAt']}`  ",
        f"> **总接入真实瓷砖/石材 SKU 数**：**{d['totalIngestedSkus']} 条**（品牌 PDF `{sb['pdfBrandCatalogSkus']}` + 广州官方信息价 PDF `{sb['pdfGovInfoPriceSkus']}` + 标准商家报价 CSV `{sb['merchantCsvSkus']}` + 品牌官网公开页 URL `{sb['publicBrandUrlSkus']}`）",
        "",
        "---",
        "",
        "## 1. AI 抽取准确率与 Citation 页码/原文溯源（`measured`）",
        "",
        "| PDF 源文件 | 抽取 SKU 数 | Citation 逐字核验 | LLM 耗时 (ms) | Prompt / Completion Tokens | 估算成本 (CNY) |",
        "|---|---:|---:|---:|---:|---:|",
    ]
    for t in o1["pdfRuns"]:
        lines.append(
            f"| `{t['filename']}` (p.{','.join(map(str, t['pagesProcessed']))}) | {t['extractedCardCount']} | "
            f"{t['citationsVerified']}/{t['citationsChecked']} ({t['citationVerificationRate']*100:.1f}%) | "
            f"{t['llmLatencyMs']:.1f} | {t['usage']['promptTokens']} / {t['usage']['completionTokens']} | ¥{t['estimatedCostCny']:.4f} |"
        )
    mg = o1["marazziGroundTruth"]
    gg = o1["gzGovGroundTruth"]
    lines += [
        "",
        f"- **Marazzi 官方装箱手册 PDF (`marazzi_it_packing.pdf` p.3) 逐字段对账**：命中 `{mg['skusFound']}/{mg['skusExpected']}` SKU，字段准确率 **`{mg['fieldPass']}/{mg['fieldTotal']} ({mg['fieldAccuracy']*100:.1f}%)`**（规格、9.5mm 欧标逗号小数厚度、1.08 m²/箱、R10 防滑、无幻觉造价）。",
        f"- **广州住建局官方信息价 PDF (`gz_gov_info_2025_09.pdf` p.49–50) 逐条对账**：匹配基准条目 `{gg['gtSkusMatched']}` 条，字段准确率 **`{gg['fieldPass']}/{gg['fieldTotal']} ({gg['fieldAccuracy']*100:.1f}%)`**；成功拦截 `{gg['nonM2PiecePricesBlockedFromM2']}` 条 `元/块` 非面积报价不污染 `元/m²` 总账。",
        f"- **全量 Citation 确定性核验率**：**`{o1['citationsVerifiedTotal']}/{o1['citationsCheckedTotal']} ({o1['citationVerificationRate']*100:.2f}%)`**。",
        f"- **Bad Cases 数量**：`{len(o1['badCases'])}` 条" + ("（详见 JSON 报告 `objective1_extractionAndCitations.badCases`）。" if o1["badCases"] else "（零失误）。"),
        "",
        "## 2. 四层价格状态严格隔离与前后端 Parity 验证（`measured`）",
        "",
        "| 验证场景 | 后端 `total` | 后端 `formalTotal` | 阻断原因 `formalBlockedReasons` | 前后端 `spatialCost.ts` Parity | 结果 |",
        "|---|---:|---:|---|---|---|",
        f"| A. 纯 Tier 1 已核验正式报价 | `{o2['scenarioA_pureFormal']['spatial']['total']}` | `{o2['scenarioA_pureFormal']['spatial']['formalTotal']}` | `{o2['scenarioA_pureFormal']['spatial']['formalBlockedReasons']}` | `{o2['scenarioA_pureFormal']['jsParity']['passed']}` | {'PASS' if o2['scenarioA_pureFormal']['passed'] else 'FAIL'} |",
        f"| B. 混入 Tier 2 公开批发参考价 | `{o2['scenarioB_mixedFormalAndPublic']['spatial']['total']}` | `{o2['scenarioB_mixedFormalAndPublic']['spatial']['formalTotal']}` | `{o2['scenarioB_mixedFormalAndPublic']['spatial']['formalBlockedReasons']}` | `{o2['scenarioB_mixedFormalAndPublic']['jsParity']['passed']}` | {'PASS' if o2['scenarioB_mixedFormalAndPublic']['passed'] else 'FAIL'} |",
        f"| C. 混入 Tier 3 参考区间 (`¥320–480/m²`) | `{o2['scenarioC_withRangeOnly']['spatial']['total']}` | `{o2['scenarioC_withRangeOnly']['spatial']['formalTotal']}` | `{o2['scenarioC_withRangeOnly']['spatial']['formalBlockedReasons']}` | `{o2['scenarioC_withRangeOnly']['jsParity']['passed']}` | {'PASS' if o2['scenarioC_withRangeOnly']['passed'] else 'FAIL'} |",
        f"| D. 混入 Tier 4 待询价 (`null`) | `{o2['scenarioD_withNullInquiry']['spatial']['total']}` | `{o2['scenarioD_withNullInquiry']['spatial']['formalTotal']}` | `{o2['scenarioD_withNullInquiry']['spatial']['formalBlockedReasons']}` | `{o2['scenarioD_withNullInquiry']['jsParity']['passed']}` | {'PASS' if o2['scenarioD_withNullInquiry']['passed'] else 'FAIL'} |",
        f"| E. 核心算量引擎 `project_quote` + 版本失配守门 | `None` | `status={o2['coreEngineProjectQuoteAndRevGate']['status']}` | 拦截公开参考价 & 材料版本漂移 | N/A | {'PASS' if o2['coreEngineProjectQuoteAndRevGate']['passed'] else 'FAIL'} |",
        "",
        "## 3. 改尺 / 换材整箱取整、MOQ、阶梯价与 `STALE_FROZEN` 连锁作废（`measured`）",
        "",
        f"- **MOQ + 整箱向上取整**：`18.5 m² × 1.08 = 19.98 m² → 14箱(20.16m²) < MOQ 30m² → 二次取整 21箱(30.24m²) × ¥148 = ¥4475.52` → **{'PASS' if o3['moqAndWholeBoxRounding_passed'] else 'FAIL'}**",
        f"- **改尺触发阶梯降价**：`18.5 → 48.0 m² (×1.08 = 51.84m² = 36箱 ≥ 50m² 阶梯) → 单价 ¥148→¥138，金额 ¥7153.92`（JS Parity `{o3['resizeDetail']['jsParity']['passed']}`） → **{'PASS' if o3['resizeAndTierBreak_passed'] else 'FAIL'}**",
        f"- **换材为真实 Marazzi PDF SKU (`{o3['swapDetail']['sku']}`, 1.08m²/箱, 缺价)**：`51.84 / 1.08 = 48箱`，状态 `unpriced`，`total=None` → **{'PASS' if o3['materialSwapToRealMarazziPdfSku_passed'] else 'FAIL'}**",
        f"- **`STALE_FROZEN` 改尺连锁作废**：冻结时 `FRESH` → 改尺后实时翻转为 **`{o3['staleResizeEvidence']['after']['freshnessStatus']}`**（原因 `{o3['staleResizeEvidence']['after']['staleReasons']}`），同时原冻结报告回放与 `contentSha256` 保持 100% 不可变 → **{'PASS' if o3['staleFrozenOnResize_passed'] else 'FAIL'}**",
        f"- **`STALE_FROZEN` 换材连锁作废**：重冻后换材，实时翻转为 **`{o3['staleSwapEvidence']['freshnessStatus']}`**（原因 `{o3['staleSwapEvidence']['staleReasons']}`） → **{'PASS' if o3['staleFrozenOnSwap_passed'] else 'FAIL'}**",
        "",
        "## 4. 实测延迟与 Token 成本账（`measured`）",
        "",
        f"- **PDF LLM 抽取延迟**：P50 = **`{o4['llmLatencyMs_P50']:.1f} ms`**，P95 = **`{o4['llmLatencyMs_P95']:.1f} ms`**（共 `{o4['pdfCount']}` 份真实 PDF）",
        f"- **Token 消耗总计**：Prompt `{o4['totalPromptTokens']}` + Completion `{o4['totalCompletionTokens']}` = **`{o4['totalTokens']}` tokens**",
        f"- **估算总成本**（按公开模型列表单价折算）：**`${o4['totalEstimatedCostUsd']:.5f}`（约 `¥{o4['totalEstimatedCostCny']:.4f}`，平均每份 PDF 约 `¥{o4['avgCostPerPdfCny']:.4f}`）**",
        f"- **CSV 商家报价表导入耗时**：`{o4['csvIngestionMs']:.2f} ms`（0 LLM tokens）",
        f"- **公开品牌页 URL 导入耗时**：`{o4['urlIngestionLatenciesMs']}` ms",
        "",
    ]
    OUT_MD.write_text("\n".join(lines), encoding="utf-8")


if __name__ == "__main__":
    try:
        result = run_verification()
        all_ok = all([
            result["objective2_fourTierPriceIsolation"]["scenarioA_pureFormal"]["passed"],
            result["objective2_fourTierPriceIsolation"]["scenarioB_mixedFormalAndPublic"]["passed"],
            result["objective2_fourTierPriceIsolation"]["scenarioC_withRangeOnly"]["passed"],
            result["objective2_fourTierPriceIsolation"]["scenarioD_withNullInquiry"]["passed"],
            result["objective2_fourTierPriceIsolation"]["coreEngineProjectQuoteAndRevGate"]["passed"],
            result["objective3_mathAndStaleFrozen"]["moqAndWholeBoxRounding_passed"],
            result["objective3_mathAndStaleFrozen"]["resizeAndTierBreak_passed"],
            result["objective3_mathAndStaleFrozen"]["materialSwapToRealMarazziPdfSku_passed"],
            result["objective3_mathAndStaleFrozen"]["staleFrozenOnResize_passed"],
            result["objective3_mathAndStaleFrozen"]["staleFrozenOnSwap_passed"],
        ])
        print("E2E_ALL_INVARIANTS_PASSED=" + str(all_ok))
        sys.exit(0 if all_ok else 1)
    finally:
        shutil.rmtree(_TEMP_DATA, ignore_errors=True)
