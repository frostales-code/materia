"""Stage 1 contracts at the study, registration and procurement boundaries."""
from copy import deepcopy

import pytest
from fastapi.testclient import TestClient

from server import material_intake, poc_materials
from server.app import create_app
from server.material_discovery import PENDING, card
from server.price_ledger import resolve_price_anchor
from test_poc_materials import opened, picture, post


@pytest.mark.parametrize("surface,filename", [("floor", "terrazzo_tile_R11"), ("wall", "terrazzo_tile_R11")])
def test_category_reference_cannot_buy_boxes(tmp_path, monkeypatch, surface, filename):
    client, path, initial = opened(tmp_path)
    monkeypatch.setattr(material_intake, "read_label", lambda _: "")
    draft = post(client, path + "/materials/intake", files={"file": (filename + ".png", picture(), "image/png")},
                 data={"surface": surface})
    assert draft["referenceKind"] == "category_reference"
    assert draft["categoryReference"]["packSizeM2"] > 0
    assert draft["categoryReference"]["sourceUrl"]
    assert (draft["sources"], draft["sourceUrl"]) == ([], None)
    mid = draft["id"]
    saved = post(client, path + "/materials", json={"materials": [{"material_id": mid, "unit_price": 100}],
                 "expected_revision": initial["study"]["revision"], "bind_zone_id": initial["study"]["changes"]["selected_zone"]})
    pooled = saved["study"]["pool_materials"][mid]
    assert (pooled["packSizeM2"], pooled["fireRating"], pooled["slipRating"], pooled["thickness"]) == (
        None, PENDING, PENDING, PENDING)
    row = next(r for r in saved["spatial"]["rows"] if r["id"] == mid)
    assert row["packCount"] is None and row["amount"] is None
    if surface == "floor":
        assert saved["study"]["pool_floor_selections"][mid]["material"]["pack_size"] is None
    else:
        spec = next(c for c in saved["study"]["spatial_catalog"]["wall"] if c["id"] == mid)
        assert (spec["packSizeM2"], spec["fireRating"]) == (None, PENDING)
    # Legacy manifest with a researched category value must pass the same boundary.
    old = deepcopy(draft)
    old.pop("referenceKind")
    old.update(referenceBasis="同类规格参考 · 旧卡", packSizeM2=8, fireRating="A")
    study = deepcopy(initial["study"])
    poc_materials.register(study, old)
    assert old["packSizeM2"] is None and old["fireRating"] == PENDING
    # Explicit user input restores only that field, including after re-opening.
    response = client.patch(f"{path}/materials/{mid}", json={"expected_revision": saved["study"]["revision"], "pack_size": 3})
    assert response.status_code == 200, response.text
    fresh = client.get(path).json()["study"]["pool_materials"][mid]
    assert fresh["packSizeM2"] == 3 and fresh["fireRating"] == PENDING


@pytest.mark.parametrize("surface", ("floor", "wall", "ceiling"))
def test_explicit_future_quote_pending_for_every_surface(surface):
    study = {"source": {"as_of": "2026-12-02", "region": "上海", "materials": []}}
    c = card("future", surface, "未来报价", "team_private", unitPrice=80, packSizeM2=2, packUnit="箱",
             priceQuotes=[{"comparableM2": True, "amount": 80, "quotedOn": "2026-12-03",
                           "quotedOnExplicit": True, "currency": "CNY", "taxMode": "included",
                           "priceUnit": "m2", "sourceUrl": "https://example.org/future"}])
    poc_materials.register(study, c)
    assert resolve_price_anchor(c)["anchorTier"] == "sku_verified"
    budget = poc_materials._budget_anchor_card(c, study["source"]["as_of"])
    assert resolve_price_anchor(budget)["anchorTier"] != "sku_verified"
    if surface == "floor":
        q = study["pool_floor_selections"]["future"]["quote"]
        assert (q["quoted_on"], q["status"]) == ("2026-12-03", "pending")
    else:
        spec = next(i for i in study["spatial_catalog"][surface] if i["id"] == "future")
        assert (spec["unitPrice"], spec["priceTier"]) == (None, None)


def test_manual_price_never_becomes_verified():
    c = {"id": "contract", "domain": "floor", "unitPrice": 99}
    assert resolve_price_anchor(c)["anchorTier"] != "sku_verified"
    c["priceQuotes"] = [{"amount": 99, "priceUnit": "m2", "sourceUrl": "https://example.com/sku-sheet"}]
    assert resolve_price_anchor(c)["anchorTier"] == "sku_verified"
    c["priceBasis"] = "自填试算"
    assert resolve_price_anchor(c)["anchorTier"] != "sku_verified"
    assert c["unitPrice"] == 99


def test_enrich_persists_missing_specs_preserves_quote_snapshot_and_revision(tmp_path, monkeypatch):
    client, path, initial = opened(tmp_path, confirmed=True)
    discovered = post(client, path + "/materials/discover", json={"surface": "floor", "local_only": True,
                                                                  "brief": "Rebirth", "limit": 1})["items"][0]
    mid = discovered["id"]
    endpoint = f"{path}/materials/{mid}"
    edited = client.patch(endpoint, json={"expected_revision": initial["study"]["revision"], "unit_price": 137,
                                          "thickness": None, "pack_size": None})
    assert edited.status_code == 200, edited.text
    before = post(client, path + "/snapshots", json={"expected_revision": edited.json()["study"]["revision"],
                                                     "label": "人工报价封存"})["study"]
    rev = before["revision"]
    def provider(base, _cache):
        return dict(base, thickness="7 mm", packSizeM2=2.4, spec="另一规格", unitPrice=999,
                    priceQuotes=[{"amount": 999}]), {"ok": True, "filled": ["厚度", "包装面积"]}
    monkeypatch.setattr(poc_materials, "enrich_material_card", provider)
    result = post(client, endpoint + "/enrich", json={"expected_revision": rev})
    assert result["card"]["thickness"] == "7 mm" and result["revision"] == rev + 1
    assert client.post(endpoint + "/enrich", json={"expected_revision": rev}).status_code == 409
    with TestClient(create_app(tmp_path)) as restarted:
        study = restarted.get(path).json()["study"]
    assert study["revision"] == rev + 1
    pooled = study["pool_materials"][mid]
    assert pooled == result["card"] and pooled["packSizeM2"] == 2.4
    for field in ("unitPrice", "priceBasis", "priceQuotes", "spec"):
        assert pooled.get(field) == before["pool_materials"][mid].get(field)
    assert study["selections"][mid]["quote"] == before["selections"][mid]["quote"]
    assert study["selections"][mid]["material"]["pack_size"] == "2.4"
    assert study["snapshots"] == before["snapshots"] and study["source"] == before["source"]
