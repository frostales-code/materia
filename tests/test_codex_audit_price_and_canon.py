"""Slice A regressions for the M3/M4 price and canonicalization audit."""
from copy import deepcopy
from datetime import date, timedelta
from itertools import permutations

import pytest
from fastapi.testclient import TestClient

from server import poc_materials, poc_spatial, poc_studies, team_library as team
from server.app import create_app
from server.kb_canonicalizer import canonical_sku_key, canonicalize_card_groups
from server.manufacturer_search import normalize_price_quote
from test_poc_materials import opened
from test_stage2_pdf_catalog import preview

CUTOFF = "2026-12-26"
AUDIT = "/api/poc/materials/quotes/audit"


def quote(qid="current", **fields):
    q = normalize_price_quote(price_kind="project_quote", amount=148, quoted_on="2026-01-01",
                              valid_until="2027-06-30", tax_mode="included", region="上海")
    return {**q, "id": qid, **fields}


def card(mid="tile", **fields):
    return {
        "id": mid, "brand": "Marazzi", "sku": "R284", "domain": "floor", "name": "Concept",
        "sourceKind": "team_private", "spec": "600×600 mm", "thickness": "10 mm",
        "packSizeM2": 1.44, "packUnit": "箱", "color": "", "sources": [], "sourceUrl": None,
        "notes": "", "fireRating": None, "priceBasis": "报价单", "priceTier": None,
        "unitPrice": None, "priceQuotes": [], **fields,
    }


def priced(*quotes, **fields):
    active = quotes[0]
    return card(**{"priceTier": "formal", "unitPrice": active["amount"], "activeQuoteId": active["id"],
                   "priceQuotes": list(quotes), **fields})


def floor_cost(c, as_of=CUTOFF):
    """Exercise the actual floor engine in reference mode, where expiry alone is a warning."""
    board = {"as_of": as_of, "region": "上海", "materials": [], "estimate_mode": "reference",
             "cost_boundary": "material"}
    study = {"source": board, "selections": {}}
    poc_materials.register(study, c)
    selection = study["selections"][c["id"]]
    rule = poc_spatial.floor_rule(board, selection["material"], selection["quote"])
    changes = {"assignments": {"zone": c["id"]}, "budget": None,
               "measurements": {"zone": {"quantity": "18.5", "confirmed": True}},
               "spatial_config": {"splices": {}, "walls": {}, "ceilings": {}, "labor": {"enabled": False}}}
    inputs = {"catalog": {"wall": [], "ceiling": [], "details": []}, "scales": {}, "floorRules": {c["id"]: rule}}
    return selection, poc_spatial.calculate(changes, [{"id": "zone", "waste_rate": "0.08"}], inputs)


@pytest.mark.parametrize("bad", ["2026/01/31", "2026-02-30", "0000-01", "0000-01-01", "2026-13", "20261226", "bad", 0, {"year": 2026}])
@pytest.mark.parametrize("field", ["validUntil", "quotedOn"])
def test_malformed_nonempty_dates_fail_closed_through_floor_totals(field, bad):
    assert team._parse_iso_date(bad) is None
    c = priced(quote(**{field: bad}))
    audit = team.audit_quote_expirations([c], ref_date=CUTOFF, downgrade=True)
    assert audit["summary"]["activeFormalCount"] == 0
    assert audit["expired"][0]["downgradeRequired"] is True
    assert audit["cards"][0]["unitPrice"] is None
    merged, = team.merge_team_cards([c], ref_date=CUTOFF)
    assert merged["priceTier"] is None and merged["priceQuotes"][0][field] == bad
    for row in (c, merged):
        selection, cost = floor_cost(row)
        assert selection["quote"]["status"] == "pending"
        raw_key = "raw_valid_until" if field == "validUntil" else "raw_quoted_on"
        assert selection["quote"][raw_key] == bad
        assert cost["formalTotal"] is None and cost["tierCounts"]["formal"] == 0


@pytest.mark.parametrize("empty", [None, ""])
def test_open_bounds_remain_eligible(empty):
    c = priced(quote(validUntil=empty, quotedOn=empty, minOrderQty="30"))
    assert team.audit_quote_expirations([c], ref_date=CUTOFF)["summary"]["activeFormalCount"] == 1
    assert floor_cost(c)[1]["formalTotal"] == "4475.52"


def test_month_ends_are_inclusive_for_start_expiry_sort_and_registration():
    assert team._parse_iso_date("2024-02") == date(2024, 2, 29)
    q = quote(quotedOn="2026-12", validUntil="2026-12")
    c = priced(q)
    for day, eligible in [(CUTOFF, False), ("2026-12-31", True), ("2027-01-01", False)]:
        merged, = team.merge_team_cards([c], ref_date=day)
        assert (merged["priceTier"] == "formal") is eligible
        assert team.audit_quote_expirations([c], ref_date=day)["summary"]["activeFormalCount"] == int(eligible)
        selection, cost = floor_cost(c, day)
        assert selection["quote"]["valid_until"] == "2026-12-31"
        assert (cost["formalTotal"] is not None) is eligible
    prior = quote("prior", quotedOn="2026-12-27", amount=102)
    assert team.merge_team_cards([priced(prior, q)], ref_date="2026-12")[0]["activeQuoteId"] == q["id"]


def test_singleton_uses_today_and_preserves_expired_ledger_on_disk(tmp_path):
    yesterday = (date.today() - timedelta(days=1)).isoformat()
    c = priced(quote(quotedOn="2001-01-01", validUntil=yesterday))
    merged, = team.merge_team_cards([c])
    assert merged["unitPrice"] is None and merged["activeQuoteId"] is None and merged["priceTier"] is None
    assert merged["priceQuotes"] == c["priceQuotes"]
    team.save_team_materials(tmp_path, "local", [c])
    assert team.load_team_materials(tmp_path)[0]["unitPrice"] is None
    selection, cost = floor_cost(merged, date.today().isoformat())
    assert selection["quote"]["valid_until"] == yesterday and cost["formalTotal"] is None


@pytest.mark.parametrize("bounds", [
    {"validUntil": "2000-01", "quotedOn": "1999-12"}, {"validUntil": "0000-01"},
    {"quotedOn": "2998-01-01", "validUntil": "2999-01-01"},
])
def test_ineligible_range_never_survives_cached_bounds(bounds):
    q = quote("range", priceKind="reference_range", comparableM2=False, amount=None, priceLow=60, priceHigh=80,
              **bounds)
    c = priced(q, priceTier="range", priceRangeLow=60, priceRangeHigh=80, priceRangeNote="stale")
    merged, = team.merge_team_cards([c])
    audit = team.audit_quote_expirations([c], ref_date=CUTOFF, downgrade=True)
    assert audit["downgradedMaterialIds"] == ["tile"]
    for row in (merged, audit["cards"][0]):
        assert all(row[k] is None for k in ("priceRangeLow", "priceRangeHigh", "priceRangeNote", "priceTier"))
    assert floor_cost(c)[1]["rangeOnlyCount"] == 0
    study = {"source": {"as_of": CUTOFF, "region": "上海"}}
    poc_materials.register(study, {**c, "domain": "wall"})
    wall = study["spatial_catalog"]["wall"][-1]
    assert wall["priceTier"] is None and wall["rangeLow"] is None and wall["rangeHigh"] is None


def test_audit_only_reconciles_affected_selections_without_regrouping_same_sku():
    old = quote("old", validUntil="2026-01-31")
    future = quote("future", quotedOn="2027-01-01")
    active = priced(quote(), old, future, mid="active")
    manual = priced(future, quote(), old, mid="manual", priceTier="trial", unitPrice=99, activeQuoteId=None)
    cleared = priced(quote(), future, old, mid="cleared", priceCleared=True, unitPrice=None, priceTier=None)
    stale = priced(old, quote(), mid="stale")
    premature = priced(future, mid="premature")
    orphan = priced(old, mid="orphan", activeQuoteId=None)
    cards = [active, manual, cleared, stale, premature, orphan]
    original = deepcopy(cards)
    audit = team.audit_quote_expirations(cards, ref_date=CUTOFF, downgrade=True)
    assert audit["summary"]["activeFormalCount"] == 1
    assert {e["materialId"]: e["downgradeRequired"] for e in audit["expired"]} == {
        "active": False, "manual": False, "cleared": False, "stale": True, "orphan": True,
    }
    assert audit["cards"][:3] == original[:3] and cards == original
    assert audit["downgradedMaterialIds"] == ["stale", "premature", "orphan"]
    assert audit["cards"][3]["activeQuoteId"] == "current"
    assert audit["cards"][4]["unitPrice"] is None
    assert team.merge_team_cards([manual], ref_date=CUTOFF)[0]["unitPrice"] == 99
    assert floor_cost({**manual, "unitPrice": 148})[1]["formalTotal"] is None


def test_price_clear_is_order_independent_and_needs_strictly_newer_eligible_quote():
    clear = card("clear", priceCleared=True)
    for stamp, start, expected in [(None, "2026-01-02", None), ("2026-01-02", "2026-01-02", None),
                                   ("2026-01-01", "2026-01-02", 148), ("2026-01-01", "2027-01-01", None)]:
        rows = [{**clear, "priceClearedAt": stamp}, priced(quote(quotedOn=start))]
        forward = team.merge_team_cards(rows, ref_date=CUTOFF)
        assert forward == team.merge_team_cards(rows[::-1], ref_date=CUTOFF)
        assert forward[0]["unitPrice"] == expected and forward[0]["priceCleared"] == (expected is None)


def test_replacement_expiry_does_not_revive_a_price_from_before_a_clear():
    old = quote("old", quotedOn="2025-12-01", validUntil="2028-12-31")
    replacement = quote("replacement", quotedOn="2026-06-01", validUntil="2026-12-01")
    clear = card("clear", priceCleared=True, priceClearedAt="2026-01-01T15:20:31Z", priceQuotes=[old])
    merged, = team.merge_team_cards([clear, priced(replacement)], ref_date="2026-07-01")
    assert merged["activeQuoteId"] == "replacement"
    expired, = team.merge_team_cards([merged], ref_date=CUTOFF)
    assert expired["priceCleared"] and expired["unitPrice"] is None
    assert floor_cost(expired)[1]["formalTotal"] is None


def test_unknown_dimensions_are_unambiguous_or_isolated_in_every_permutation():
    unknown = priced(quote(), mid="missing", spec="待补充")
    square = card("square")
    narrow = card("narrow", spec="300×600")
    for rows, expected in [([unknown, square], 1), ([unknown, square, narrow], 3)]:
        baseline = team.merge_team_cards(rows, ref_date=CUTOFF)
        for order in permutations(rows):
            merged = team.merge_team_cards(list(order), ref_date=CUTOFF)
            assert len(merged) == expected and merged == baseline
            if expected == 3:
                assert [c["id"] for c in merged if c["unitPrice"]] == ["missing"]
            else:
                assert merged[0]["spec"] == square["spec"] and merged[0]["unitPrice"] == 148
    for mismatch in ({"thickness": "15 mm"}, {"finish": "polished"}):
        assert len(canonicalize_card_groups([unknown, {**square, **mismatch}])) == 2


def test_distinct_finishes_and_gauges_never_inherit_formal_price():
    matte = priced(quote(), name="哑光地砖", spec="600×1200")
    polished = card("polished", name="Polished", spec="600x1200x15mm", thickness=None)
    variants = [matte, polished, card("soft", spec="600x1200", finish="柔光"),
                card("rough", spec="600x1200", surfaceFinish="textured"),
                card("thick", spec="600x1200", thickness="15 mm", finish="matte"),
                card("thin", spec="600x1200", thickness="9.5 mm", finish="matte"),
                card("shiny", spec="600x1200", thickness="10 mm", name="抛光砖")]
    assert len({canonical_sku_key(c) for c in variants}) == len(variants)
    assert canonical_sku_key(polished) == canonical_sku_key(
        card("other", spec="1200×600", thickness="1.50 cm", finish="抛光"))
    merged = team.merge_team_cards(variants, ref_date=CUTOFF)
    assert len(merged) == len(variants)
    assert [c["id"] for c in merged if c["priceQuotes"]] == [matte["id"]]
    assert floor_cost(next(c for c in merged if c["id"] == "polished"))[1]["formalTotal"] is None


def test_unfinished_catalog_record_cannot_bridge_different_finishes_or_third_dimensions():
    pdf = card("pdf", thickness="9.5 mm",
               pdfEvidence={"fieldCitations": {"thickness": {"verified": True}}})
    web = card("web", thickness="9.5 mm", sourceKind="web_manufacturer")
    matte = priced(quote(), name="Matte")
    polished = card("polished", name="Polished")
    for order in permutations([pdf, web, matte, polished]):
        groups = team.merge_team_cards(list(order), ref_date=CUTOFF)
        assert len(groups) == 3
        assert [c["name"] for c in groups if c["unitPrice"]] == ["Matte"]
    assert len(team.merge_team_cards([pdf, web, {**matte, "spec": "600x600x10mm"}])) == 2


def test_sheet_gauge_variants_have_distinct_material_ids_and_invalid_dates_stay_in_ledger():
    raw = ("Name,Brand,SKU,Spec,Thickness,UnitPrice,QuotedOn,ValidUntil\n"
           "Matte,Marazzi,R284,600x600,10,148,2026-01-01,2026/01/31\n"
           "Matte,Marazzi,R284,600x600,15,180,2026-01-01,2026-12\n")
    cards, warnings = team.parse_spreadsheet_bytes(raw.encode(), "offer.csv", ref_date=CUTOFF)
    assert len(cards) == len({c["id"] for c in cards}) == 2
    by_gauge = {c["thickness"]: c for c in cards}
    assert warnings and by_gauge["10 mm"]["priceTier"] is None
    assert by_gauge["10 mm"]["priceQuotes"][0]["validUntil"] == "2026/01/31"
    assert by_gauge["15 mm"]["unitPrice"] == 180


def test_fire_record_and_pdf_citation_always_come_from_one_source():
    gb = card("gb", fireRating="B1", fireClass="B", fireStandard="GB 8624", fireEvidence="cited",
              fireCite="GB test", fireCiteUrl="https://example.org/gb",
              pdfEvidence={"fieldCitations": {"fireRating": {"snippet": "GB B1", "page": 1}}})
    en = card("en", sourceKind="official_catalog", fireRating="A1", fireStandard="EN 13501-1",
              fireEvidence="unverified")
    for order in permutations([gb, en]):
        merged, = team.merge_team_cards(list(order))
        assert (merged["fireRating"], merged["fireStandard"], merged["fireEvidence"]) == (
            "A1", "EN 13501-1", "pending")
        assert not any(merged.get(k) for k in ("fireClass", "fireCite", "fireCiteUrl"))
        assert "fireRating" not in merged["pdfEvidence"]["fieldCitations"]
        assert merged["provenance"]["fireRating"]["state"] == "pending"
        claims = merged["evidenceConflicts"][0]["claims"]
        assert {(cl["value"], cl["fireStandard"]) for cl in claims} == {("A1", "EN 13501-1"), ("B1", "GB 8624")}
    same_grade, = team.merge_team_cards([{**gb, "fireRating": "A1"}, en])
    assert same_grade["fireEvidence"] == "pending"
    single_claim, = team.merge_team_cards([{**gb, "fireRating": None}, en])
    assert single_claim["fireStandard"] == "EN 13501-1" and single_claim["fireEvidence"] == "unverified"
    assert not single_claim.get("fireCite")


@pytest.mark.parametrize("field,evidence,one,two", [
    ("fireRating", "fireEvidence", "A1", "B1"), ("slipGrade", "slipEvidence", "R10", "R11"),
    ("nrc", "nrcEvidence", 0.5, 0.8),
])
def test_conflicts_survive_singleton_and_reimport_until_explicit_resolution(field, evidence, one, two):
    a = card("a", **{field: one, evidence: "cited"})
    b = card("b", **{field: two, evidence: "cited"})
    disputed, = team.merge_team_cards([a, b])
    carried = {**b, "evidenceConflicts": disputed["evidenceConflicts"],
               "provenance": {field: {"state": "researched"}}}
    for rows in ([disputed], [disputed, b], [carried], [b, carried]):
        merged, = team.merge_team_cards(rows)
        assert merged["evidenceConflicts"] and merged["provenance"][field]["state"] == "pending"
        assert merged[evidence] == "pending"
        if field == "nrc":
            assert merged[field] is None
    carried["evidenceConflicts"][0]["resolved"] = True
    assert team.merge_team_cards([carried])[0][evidence] == "cited"
    assert team.merge_team_cards([a, carried])[0][evidence] == "pending"


def test_audit_http_calendar_validation_and_month_end(tmp_path):
    with TestClient(create_app(tmp_path)) as client:
        for bad in ("0000-01", "2026-02-30", "2026/12/14", "2026-1-1", "2026-12-01T00:00", " "):
            assert client.get(AUDIT, params={"as_of": bad}).status_code == 422
        for params in ({}, {"as_of": ""}):
            assert client.get(AUDIT, params=params).json()["asOf"] == date.today().isoformat()
        assert client.get(AUDIT, params={"as_of": "2024-02"}).json()["asOf"] == "2024-02-29"


def test_audit_http_union_of_empty_overlapping_and_distinct_ledgers(tmp_path):
    app = create_app(tmp_path)
    store = app.state.store
    old = quote("workspace", validUntil="2026-02-01")
    shared = quote("shared", validUntil="2026-03-01")
    team.save_team_materials(store.root, "local", [priced(quote(), old, shared)])
    with TestClient(app) as client:
        for ledger in ([], [shared, quote("study", validUntil="2026-12-31"), quote()]):
            study = store.write("local", poc_studies.COLLECTION, {
                "kind": poc_studies.KIND, "source_workspace": "local",
                "pool_materials": {"tile": card(priceQuotes=ledger)},
            })
            res = client.get(AUDIT, params={"workspace": "local", "study_id": study["id"], "as_of": CUTOFF})
            assert res.status_code == 200, res.text
            body = res.json()
            assert body["summary"]["totalCards"] == 1 and body["summary"]["expiredCount"] == 2
            assert body["summary"]["activeFormalCount"] == 1
            expired = {e["quoteId"]: e for e in body["expired"]}
            assert expired["workspace"]["origins"] == ["workspace"]
            assert expired["shared"]["origins"] == (["workspace", "study"] if ledger else ["workspace"])
            assert not any(e["downgradeRequired"] for e in body["expired"])
            assert [e["origins"] for e in body["expiringSoon"]] == ([["study"]] if ledger else [])


@pytest.mark.parametrize("header", ["Finish", "surface_finish", "表面", "表面处理", "饰面", "面层", "工艺", "质感"])
def test_sheet_finish_is_part_of_both_identity_and_price_isolation(tmp_path, header):
    raw = (f"Name,Brand,SKU,Surface,Spec,{header},UnitPrice,QuotedOn\n"
           "Concept,Marazzi,R284,wall,600x600,Matte,148,2025-01-01\n"
           "Concept,Marazzi,R284,wall,600x600,Polished,,\n")
    rows, _ = team.parse_spreadsheet_bytes(raw.encode(), "offers.csv")
    assert len({row["id"] for row in rows}) == 2
    assert team.save_team_materials(tmp_path, "local", rows)["added"] == 2
    by_finish = {row["finish"]: row for row in team.load_team_materials(tmp_path, surface="wall")}
    assert by_finish["Matte"]["priceTier"] == "formal"
    assert by_finish["Polished"]["unitPrice"] is None and not by_finish["Polished"]["priceQuotes"]


def test_dimension_isolation_survives_every_save_boundary(tmp_path):
    missing = priced(quote(validUntil=None), mid="missing", spec="待补充")
    rows = [card("square"), card("narrow", spec="300×600"), missing]
    expected = team.merge_team_cards(rows)
    for i, order in enumerate(permutations(rows)):
        for split in (1, 2, 3):
            root = tmp_path / f"{i}-{split}"
            first = team.save_team_materials(root, "local", list(order[:split]))
            assert first["total"] == len(team.merge_team_cards(list(order[:split])))
            if split < 3:
                saved = team.save_team_materials(root, "local", list(order[split:]))
                assert saved["total"] == 3
            assert team.load_team_materials(root) == expected
    # Reimporting one canonical entity under a new source ID is one update.
    assert team.save_team_materials(root, "local", [card("also-square"), card("duplicate")]) == {
        "added": 0, "updated": 1, "total": 3,
    }


def test_sheet_import_resolves_dimensions_against_workspace(tmp_path):
    client, base, _ = opened(tmp_path)
    for lines in ("Concept,Marazzi,R284,600x600,", "Concept,Marazzi,R284,300x600,\nConcept,Marazzi,R284,,148"):
        raw = f"Name,Brand,SKU,Spec,UnitPrice\n{lines}\n"
        response = client.post(base + "/materials/import-batch", files={"file": ("a.csv", raw, "text/csv")})
        assert response.status_code == 200, response.text
    assert response.json()["summary"]["saved"] == {"added": 2, "updated": 0, "total": 3}
    for rows in (response.json()["items"], team.load_team_materials(tmp_path, "demo")):
        assert [row["spec"] for row in rows if row["unitPrice"] == 148] == ["待补充"]


def test_manual_trial_after_clear_survives_workspace_reload_and_replay(tmp_path):
    client, base, study = opened(tmp_path)
    raw = b"Name,Brand,SKU,Spec,UnitPrice,QuotedOn\nConcept,Marazzi,R284,600x600,148,2025-01-01\n"
    original, = client.post(base + "/materials/import-batch", files={"file": ("a.csv", raw, "text/csv")}).json()["items"]
    path = base + "/materials/" + original["id"]
    revision = study["study"]["revision"]
    for amount in (None, 99, 88, None):
        result = client.patch(path, json={"expected_revision": revision, "unit_price": amount})
        assert result.status_code == 200, result.text
        revision = result.json()["study"]["revision"]
        stored, = team.load_team_materials(tmp_path, "demo")
        assert stored["unitPrice"] == amount and stored["activeQuoteId"] is None
        assert stored["priceCleared"] is (amount is None)
        if amount is None:
            clear = stored
            assert clear["priceClearedAt"] == result.json()["material"]["priceClearedAt"]
        else:
            assert stored["priceTier"] == "trial"
            assert stored["priceEditedAt"] > stored["priceClearedAt"] == clear["priceClearedAt"]
            trial = stored
            for order in permutations([clear, trial, original]):
                assert team.merge_team_cards(list(order))[0]["unitPrice"] == amount
    assert team.merge_team_cards([trial, clear, original])[0]["unitPrice"] is None


def test_only_a_strictly_later_manual_edit_can_supersede_a_clear():
    clear = card("clear", priceCleared=True, priceClearedAt="2026-12-01T16:00:00.000001+08:00")
    trial = card("edit", priceTier="trial", unitPrice=99)
    for stamp, expected in [(None, None), ("2026-12-01T08:00:00.000001Z", None),
                            ("2026-12-01T08:00:00.000002Z", 99)]:
        merged, = team.merge_team_cards([clear, {**trial, "priceEditedAt": stamp}, priced(quote())],
                                        ref_date=CUTOFF)
        assert merged["unitPrice"] == expected
        assert merged["priceClearedAt"] == clear["priceClearedAt"]
        assert not merged.get("activeQuoteId")


@pytest.mark.parametrize("field,value", [("fireRating", "A1"), ("slipGrade", "R11"), ("nrc", 0.6)])
def test_winning_citation_keeps_its_own_pdf_across_remerges(field, value):
    winner = card("a", brochureTitle="test.pdf", **{field: value}, pdfEvidence={
        "docId": "test", "docSha256": "abc", "fieldCitations": {field: {"page": 7, "verified": True}},
    })
    base = card("z", brochureTitle="catalog.pdf", pdfEvidence={
        "docId": "catalog", "docSha256": "xyz", "fieldCitations": {"spec": {"page": 2}, "sku": {"page": 3}},
    })
    merged, = team.merge_team_cards([winner, base])
    for row in (merged, team.merge_team_cards([base, merged])[0]):
        ev = row["pdfEvidence"]
        assert ev["docId"] == "catalog"
        assert ev["fieldCitations"][field] == {
            "page": 7, "verified": True, "docId": "test", "docSha256": "abc", "brochureTitle": "test.pdf",
        }
    assert "docId" not in winner["pdfEvidence"]["fieldCitations"][field]


def test_remerge_cannot_fill_missing_citation_identity_from_another_pdf():
    row = card("a", fireRating="A1", brochureTitle="catalog.pdf", pdfEvidence={
        "docId": "catalog", "docSha256": "xyz",
        "fieldCitations": {"fireRating": {"docId": "other", "page": 7, "verified": True}},
    })
    merged, = team.merge_team_cards([row, card("b")])
    assert merged["pdfEvidence"]["fieldCitations"]["fireRating"] == {
        "docId": "other", "page": 7, "verified": True,
    }


@pytest.mark.parametrize("selection", ["activeQuoteId", "selectedQuoteId"])
def test_only_expired_selection_needs_downgrade(selection):
    row = priced(quote("first", validUntil="2026-03-31"), quote("second", validUntil="2026-06-30"),
                 activeQuoteId=None)
    row[selection] = "second"
    audit = team.audit_quote_expirations([row], ref_date=CUTOFF, downgrade=True)
    assert {q["quoteId"]: (q["isActiveQuote"], q["downgradeRequired"]) for q in audit["expired"]} == {
        "first": (False, False), "second": (True, True),
    }


def test_pdf_recrop_preserves_newer_workspace_citations(tmp_path):
    client, base, study = opened(tmp_path)
    path = base + "/materials"
    review = preview(client, path, "multi")
    sample = review["items"][0]
    confirm = dict(review_id=review["reviewId"], material_ids=[sample["id"]], destination="pool",
                   expected_revision=study["study"]["revision"])
    revision = client.post(path + "/pdf/confirm", json=confirm).json()["revision"]
    workspace = deepcopy(sample)
    citations = {"fireRating": {"page": 5, "snippet": "verified correction"}, "nrc": {"page": 8}}
    workspace["pdfEvidence"].update(fieldCitations=citations, inspection="newer")
    team.save_team_materials(tmp_path, "demo", [workspace])
    bbox = [.1, .1, .3, .3]
    result = client.post(path + "/pdf/recrop", json=dict(doc_id=sample["pdfEvidence"]["docId"], page=1,
                         bbox=bbox, material_id=sample["id"], expected_revision=revision))
    assert result.status_code == 200, result.text
    saved, = team.load_team_materials(tmp_path, "demo")
    ev = saved["pdfEvidence"]
    assert ev["fieldCitations"] == {**sample["pdfEvidence"]["fieldCitations"], **citations}
    assert ev["inspection"] == "newer" and ev["bbox"] == bbox and ev["reviewStatus"] == "crop_reviewed"
    assert saved["imageUrl"] == result.json()["card"]["imageUrl"] != sample["imageUrl"]
    assert saved["color"] == result.json()["card"]["color"]
    assert ev["cropHash"] in saved["imageUrl"]


def test_recrop_survives_reopening_a_provisional_size_match_and_rolls_back(tmp_path):
    pdf = card("pdf", imageUrl="a.png", pdfEvidence={
        "docId": "source", "page": 1, "fieldCitations": {"spec": {"page": 4}},
    })
    team.save_team_materials(tmp_path, "local", [pdf, priced(quote(), mid="unknown", spec="")])
    before, = team.load_team_materials(tmp_path)
    sample = {**pdf, "imageUrl": "b.png", "pdfEvidence": {"docId": "source", "page": 2, "swatchKey": "b"}}
    with pytest.raises(RuntimeError):
        with team.pdf_sample_update(tmp_path, "local", sample):
            raise RuntimeError("study revision conflict")
    assert team.load_team_materials(tmp_path) == [before]
    with team.pdf_sample_update(tmp_path, "local", sample):
        pass
    team.save_team_materials(tmp_path, "local", [card("narrow", spec="300x600")])
    saved = next(row for row in team.load_team_materials(tmp_path) if row["id"] == "pdf")
    assert saved["imageUrl"] == "b.png" and saved["pdfEvidence"]["swatchKey"] == "b"
    assert saved["pdfEvidence"]["fieldCitations"]["spec"]["page"] == 4
    assert saved["unitPrice"] is None
