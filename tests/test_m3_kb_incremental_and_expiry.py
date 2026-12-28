"""M3 MIC-230 [KB-4] tests: <300ms incremental RAG index upsert/delete & quote expiration audit."""
from __future__ import annotations

from copy import deepcopy
from pathlib import Path

from fastapi.testclient import TestClient

from server import poc_materials, poc_studies, team_library
from server.app import create_app
from server.rag_engine import query_rag
from server.rag_index import Document, Index, card as build_card_doc
from tests.test_phase1_real_catalog_and_invariants import _seed_shanghai_two_zone


def _sample_card_doc(
    card_id: str,
    name: str,
    *,
    brand: str = "Tarkett",
    sku: str = "IQG-999",
    surface: str = "floor",
    price: float | None = 285.0,
    price_tier: str | None = "formal",
    valid_until: str | None = "2026-12-31",
    as_of: str = "2026-12-18",
) -> Document:
    row = {
        "id": card_id,
        "name": name,
        "brand": brand,
        "sku": sku,
        "domain": surface,
        "materialType": "同质透心塑胶地板",
        "spec": "2000×20000×2.0mm",
        "packSizeM2": 40.0,
        "packUnit": "卷",
        "fireRating": "Bfl-s1",
        "slipRating": "R10",
        "activeQuoteId": f"q-{card_id}",
        "unitPrice": price,
        "priceTier": price_tier,
        "priceQuotes": [
            {
                "id": f"q-{card_id}",
                "priceKind": "project_quote" if price_tier == "formal" else "public_reference",
                "currency": "CNY",
                "priceUnit": "m2",
                "comparableM2": True,
                "amount": price,
                "region": "上海",
                "quotedOn": "2026-12-01",
                "validUntil": valid_until,
                "sourceLabel": "供应商正式报价单",
            }
        ],
    }
    return build_card_doc(row, "team_library", as_of)


def _quote_card(
    card_id: str,
    name: str,
    quotes: list[dict],
    *,
    active_quote_id: str | None = None,
    unit_price: float | None = None,
    price_tier: str | None = None,
    brand: str = "Tarkett",
) -> dict:
    return {
        "id": card_id,
        "name": name,
        "brand": brand,
        "domain": "floor",
        "sourceKind": "team_private",
        "spec": "500×500×2.0mm",
        "packSizeM2": 5.0,
        "packUnit": "箱",
        "activeQuoteId": active_quote_id,
        "unitPrice": unit_price,
        "priceTier": price_tier,
        "priceBasis": "项目报价",
        "priceQuotes": quotes,
    }


def test_incremental_upsert_sub_300ms_and_persists_across_reload(tmp_path: Path):
    """MIC-230: single-card SHA-256 incremental upsert runs <300ms, skips unchanged, and reloads cleanly."""
    idx = Index(tmp_path, as_of="2026-12-18")
    doc = _sample_card_doc(
        "delta-tarkett-iq-granit-999",
        "Tarkett iQ Granit 999 医院同质透心塑胶地板",
        brand="Tarkett",
        sku="IQG-999",
    )

    # First upsert must encode & persist in <300ms
    res1 = idx.upsert_documents([doc], persist=True)
    assert res1["upserted"] == 1
    assert res1["skipped"] == 0
    assert res1["deltaCount"] == 1
    assert res1["elapsedMs"] < 300.0, f"Incremental upsert too slow: {res1}"
    assert idx.status["deltaDocs"] == 1
    assert doc.id in idx.by_id

    # Immediate RAG retrieval hits the incrementally upserted document
    q_res = query_rag("Tarkett IQG-999 正式报价", index=idx)
    assert q_res["abstained"] is False, q_res
    assert q_res["citations"], "Expected citation for newly upserted doc"
    assert q_res["citations"][0]["sourceId"] == doc.id

    # Second identical upsert skips re-encoding by SHA-256
    res2 = idx.upsert_documents([doc], persist=True)
    assert res2["upserted"] == 0
    assert res2["skipped"] == 1
    assert res2["elapsedMs"] < 300.0

    # Reload index from same directory -> cacheHit=True and persisted delta.json is restored
    idx_reloaded = Index(tmp_path, as_of="2026-12-18")
    assert idx_reloaded.hit is True
    assert idx_reloaded.status["deltaDocs"] == 1
    assert doc.id in idx_reloaded.by_id
    q_reloaded = query_rag("Tarkett IQG-999 正式报价", index=idx_reloaded)
    assert q_reloaded["abstained"] is False, q_reloaded
    assert q_reloaded["citations"][0]["sourceId"] == doc.id


def test_incremental_delete_masks_delta_and_base_docs_and_allows_reupsert(tmp_path: Path):
    """MIC-230: delete_document immediately hides delta/base docs without cold rebuild and survives reload."""
    idx = Index(tmp_path, as_of="2026-12-18")

    # 1) Upsert then delete a delta doc
    unique_doc = _sample_card_doc(
        "delta-unique-zircon-777",
        "ZirconiumQuartz 777 专属防静电岩板",
        brand="ZirconiumQuartz",
        sku="ZQ-7778",
    )
    idx.upsert_documents([unique_doc], persist=True)
    hit = query_rag("ZirconiumQuartz ZQ-7778", index=idx)
    assert hit["abstained"] is False, hit
    assert hit["citations"][0]["sourceId"] == unique_doc.id

    del_res = idx.delete_document(unique_doc.id, persist=True)
    assert del_res["deleted"] is True
    assert del_res["elapsedMs"] < 300.0
    assert unique_doc.id not in idx.by_id
    after_del = query_rag("ZirconiumQuartz ZQ-7778", index=idx)
    assert after_del["abstained"] is True
    assert all(c["sourceId"] != unique_doc.id for c in after_del["citations"])

    # 2) Delete a base index doc -> masked immediately and across reload
    base_doc = next(d for d in idx.docs if not d.is_pdf and d.fields.get("sku"))
    base_del = idx.delete_document(base_doc.id, persist=True)
    assert base_del["deleted"] is True
    assert base_del["elapsedMs"] < 300.0
    assert base_doc.id not in idx.by_id
    assert idx.status["deletedDocs"] == 1

    idx2 = Index(tmp_path, as_of="2026-12-18")
    assert base_doc.id not in idx2.by_id
    assert idx2.status["deletedDocs"] == 1
    res_masked = query_rag(str(base_doc.fields["sku"]), index=idx2)
    assert all(c["sourceId"] != base_doc.id for c in res_masked["citations"])

    # 3) Re-upserting the deleted base doc restores it cleanly
    restore = idx2.upsert_documents([base_doc], persist=True)
    assert restore["upserted"] == 1
    assert base_doc.id in idx2.by_id
    assert idx2.status["deletedDocs"] == 0


def test_audit_quote_expirations_classifies_and_downgrades_formal_quotes():
    """MIC-230: expired formal quotes are detected, warned at <=30d, and auto-downgraded off formal."""
    cards = [
        # 1) Single-quote expired formal card -> must downgrade to priceTier=None, unitPrice=None
        _quote_card(
            "mat-exp-single",
            "过期正式单报价岩板",
            [
                {
                    "id": "q-exp-1",
                    "priceKind": "project_quote",
                    "currency": "CNY",
                    "priceUnit": "m2",
                    "comparableM2": True,
                    "amount": 420.0,
                    "quotedOn": "2026-01-10",
                    "validUntil": "2026-06-30",
                    "sourceLabel": "供应商A正式报价单",
                }
            ],
            active_quote_id="q-exp-1",
            unit_price=420.0,
            price_tier="formal",
        ),
        # 2) Expired formal + active public fallback -> must downgrade from formal to public
        _quote_card(
            "mat-exp-fallback",
            "过期正式转公开参考砖",
            [
                {
                    "id": "q-exp-formal",
                    "priceKind": "vendor_quote",
                    "currency": "CNY",
                    "priceUnit": "m2",
                    "comparableM2": True,
                    "amount": 390.0,
                    "quotedOn": "2026-02-01",
                    "validUntil": "2026-09-30",
                    "sourceLabel": "过期项目报价",
                },
                {
                    "id": "q-active-pub",
                    "priceKind": "public_reference",
                    "currency": "CNY",
                    "priceUnit": "m2",
                    "comparableM2": True,
                    "amount": 360.0,
                    "quotedOn": "2026-11-01",
                    "validUntil": "2027-06-30",
                    "sourceLabel": "品牌公开价目表",
                },
            ],
            active_quote_id="q-exp-formal",
            unit_price=390.0,
            price_tier="formal",
        ),
        # 3) Expiring soon (within 13 days) formal quote (also tests YYYY-MM end-of-month)
        _quote_card(
            "mat-soon",
            "即将到期正式报价地胶",
            [
                {
                    "id": "q-soon-1",
                    "priceKind": "verified_quote",
                    "currency": "CNY",
                    "priceUnit": "m2",
                    "comparableM2": True,
                    "amount": 210.0,
                    "quotedOn": "2026-10-01",
                    "validUntil": "2026-12",  # normalizes to 2026-12-31 -> 13 days from 2026-12-18
                    "sourceLabel": "年度协议价",
                }
            ],
            active_quote_id="q-soon-1",
            unit_price=210.0,
            price_tier="formal",
        ),
        # 4) Active long-term formal quote (> 30 days)
        _quote_card(
            "mat-healthy",
            "健康正式报价地毯",
            [
                {
                    "id": "q-healthy-1",
                    "priceKind": "project_quote",
                    "currency": "CNY",
                    "priceUnit": "m2",
                    "comparableM2": True,
                    "amount": 310.0,
                    "quotedOn": "2026-12-01",
                    "validUntil": "2027-06-30",
                    "sourceLabel": "正式投标报价",
                }
            ],
            active_quote_id="q-healthy-1",
            unit_price=310.0,
            price_tier="formal",
        ),
    ]

    audit = team_library.audit_quote_expirations(cards, ref_date="2026-12-18", warn_days=30, downgrade=True)
    assert audit["asOf"] == "2026-12-18"
    assert audit["summary"] == {
        "totalCards": 4,
        "activeFormalCount": 2,
        "expiringSoonCount": 1,
        "expiredCount": 2,
    }
    assert {item["quoteId"] for item in audit["expired"]} == {"q-exp-1", "q-exp-formal"}
    assert all(item["downgradeRequired"] is True and item["daysOverdue"] > 0 for item in audit["expired"])
    assert len(audit["expiringSoon"]) == 1
    assert audit["expiringSoon"][0]["quoteId"] == "q-soon-1"
    assert audit["expiringSoon"][0]["daysRemaining"] == 13

    by_id = {c["id"]: c for c in audit["cards"]}
    # Single expired formal card downgraded off formal and unitPrice cleared
    assert by_id["mat-exp-single"]["priceTier"] is None
    assert by_id["mat-exp-single"]["unitPrice"] is None
    assert by_id["mat-exp-single"]["activeQuoteId"] is None
    # Multi-quote card fell back to active public quote (never stays formal!)
    assert by_id["mat-exp-fallback"]["priceTier"] == "public"
    assert by_id["mat-exp-fallback"]["unitPrice"] == 360.0
    assert by_id["mat-exp-fallback"]["activeQuoteId"] == "q-active-pub"
    # Non-expired formal cards stay formal
    assert by_id["mat-soon"]["priceTier"] == "formal"
    assert by_id["mat-healthy"]["priceTier"] == "formal"
    assert set(audit["downgradedMaterialIds"]) == {"mat-exp-single", "mat-exp-fallback"}


def test_quotes_audit_endpoint_and_stale_frozen_consistency(tmp_path: Path):
    """MIC-230: GET /api/poc/materials/quotes/audit returns structured audit and downgrade triggers STALE_FROZEN."""
    app = create_app(tmp_path / "m3_audit")
    store = app.state.store
    create_req, z1, _z2 = _seed_shanghai_two_zone(store)

    with TestClient(app) as client:
        opened = client.post("/api/poc/studies", json=create_req)
        assert opened.status_code == 200, opened.text
        study_id = opened.json()["study"]["id"]
        study_path = f"/api/poc/studies/{study_id}"
        rev = opened.json()["study"]["revision"]

        formal_card = _quote_card(
            "team-m3-audit-floor",
            "M3 审计测试正式报价地材",
            [
                {
                    "id": "q-m3-formal",
                    "priceKind": "project_quote",
                    "currency": "CNY",
                    "priceUnit": "m2",
                    "comparableM2": True,
                    "amount": 295.0,
                    "quotedOn": "2026-11-01",
                    "validUntil": "2026-12-25",
                    "sourceLabel": "M3项目报价单",
                }
            ],
            active_quote_id="q-m3-formal",
            unit_price=295.0,
            price_tier="formal",
        )
        team_library.save_team_materials(store.root, "local", [formal_card])

        # 1) Audit on 2026-12-18 -> expiringSoon (7 days remaining), 0 expired
        res_before = client.get(
            "/api/poc/materials/quotes/audit",
            params={"workspace": "local", "study_id": study_id, "as_of": "2026-12-18", "warn_days": 30},
        )
        assert res_before.status_code == 200, res_before.text
        body_before = res_before.json()
        assert body_before["summary"]["expiringSoonCount"] >= 1
        assert any(
            item["materialId"] == "team-m3-audit-floor" and item["daysRemaining"] == 7
            for item in body_before["expiringSoon"]
        )

        # 2) Audit on 2027-01-05 -> expired (11 days overdue), downgradeRequired=True
        res_after = client.get(
            "/api/poc/materials/quotes/audit",
            params={"workspace": "local", "study_id": study_id, "as_of": "2027-01-05", "warn_days": 30},
        )
        assert res_after.status_code == 200, res_after.text
        body_after = res_after.json()
        exp_hit = next(item for item in body_after["expired"] if item["materialId"] == "team-m3-audit-floor")
        assert exp_hit["daysOverdue"] == 11
        assert exp_hit["downgradeRequired"] is True

        # 3) Import formal cards via import-batch, bind card1 to z1, compare against card2, freeze report, then downgrade expired quote -> STALE_FROZEN
        csv_bytes = (
            "品牌,名称,型号,部位,规格,包装面积,包装单位,单价,计价单位,币种,价格类型,报价日期,有效期,区域\n"
            "M3Brand,M3审计正式报价地砖A,M3-AUD-01,地面,600×600×10mm,1.44,箱,295,m2,CNY,project_quote,2026-11-01,2027-01-10,上海\n"
            "M3Brand,M3审计正式报价地砖B,M3-AUD-02,地面,600×600×10mm,1.44,箱,320,m2,CNY,project_quote,2026-11-01,2027-06-30,上海\n"
        ).encode("utf-8")
        batch = client.post(
            f"{study_path}/materials/import-batch",
            files={"files": ("m3_audit.csv", csv_bytes, "text/csv")},
            data={"surface": "floor"},
        )
        assert batch.status_code == 200, batch.text
        by_sku = {item["sku"]: item for item in batch.json()["items"]}
        imported_card = by_sku["M3-AUD-01"]
        candidate_card = by_sku["M3-AUD-02"]
        assert imported_card["priceTier"] == "formal"

        added = client.post(
            f"{study_path}/materials",
            json={
                "expected_revision": rev,
                "materials": [{"material_id": imported_card["id"]}, {"material_id": candidate_card["id"]}],
            },
        )
        assert added.status_code == 200, added.text
        rev = added.json()["study"]["revision"]
        ch = deepcopy(added.json()["study"]["changes"])
        ch["assignments"][z1] = imported_card["id"]
        saved = client.patch(study_path, json={"expected_revision": rev, "changes": ch})
        assert saved.status_code == 200, saved.text
        rev = saved.json()["study"]["revision"]

        rpt_resp = client.post(
            f"{study_path}/reports",
            json={
                "expected_revision": rev,
                "canvas": False,
                "zone_id": z1,
                "surface": "floor",
                "candidate_ids": [candidate_card["id"]],
                "region_key": "national",
                "cost_lens": "material_only",
                "anchor_fill_enabled": False,
            },
        )
        assert rpt_resp.status_code == 200, rpt_resp.text
        rpt = rpt_resp.json()
        rid = rpt["reportId"]
        assert client.get(f"{study_path}/reports/{rid}/freshness").json()["freshnessStatus"] == "FRESH"

        # Apply downgrade as of 2027-01-20 to study pool card and persist new revision
        downgraded = team_library.audit_quote_expirations(
            [imported_card], ref_date="2027-01-20", downgrade=True
        )["cards"][0]
        assert downgraded["priceTier"] is None and downgraded["unitPrice"] is None
        raw_study = store.get("local", poc_studies.COLLECTION, study_id)
        raw_study["pool_materials"][imported_card["id"]] = downgraded
        raw_study.get("selections", {}).pop(imported_card["id"], None)
        poc_materials.register(raw_study, downgraded)
        store.write(
            "local",
            poc_studies.COLLECTION,
            raw_study,
            entity_id=study_id,
            expected_revision=raw_study["revision"],
        )

        fresh = client.get(f"{study_path}/reports/{rid}/freshness").json()
        assert fresh["freshnessStatus"] == "STALE_FROZEN", fresh
        # Frozen report replay MUST stay byte-for-byte identical (contentSha256 preserved)
        replay = client.get(f"{study_path}/reports/{rid}").json()
        assert replay == rpt
        assert replay["contentSha256"] == rpt["contentSha256"]
