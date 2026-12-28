import json

import pdfplumber
import pytest
from fastapi.testclient import TestClient

from server import rag_engine as rag, team_library
from server.app import create_app
from server.rag_index import Index, SAMPLES, card, get_index, tokens


@pytest.fixture(scope="module")
def root(tmp_path_factory):
    return tmp_path_factory.mktemp("retrieval")


@pytest.fixture(scope="module")
def index(root):
    return get_index(root, "2026-12-15")


def test_build_and_disk_cache(index, root):
    assert index.status["structuredCards"] >= 323
    assert index.status["pdfPages"] == 91 and index.status["pdfChunks"] > 91
    assert index.status["fts5"] and index.status["vector"]["dimensions"] == 96
    assert len(index.by_id) == len(index.docs)
    restored = Index(root, as_of=index.as_of)
    assert restored.hit and restored.key == index.key
    assert (restored.dense.vectors == index.dense.vectors).all()


def test_content_invalidation_even_same_length(tmp_path):
    path = tmp_path / "sample.json"
    path.write_text('{"items":[{"id":"test","name":"tile"}]}')
    a = Index(tmp_path, [path])
    path.write_text(path.read_text().replace("tile", "roof"))
    b = Index(tmp_path, [path])
    assert not b.hit and a.key != b.key and b.docs[0].title == "roof"


def test_cjk_tokens_and_constraints():
    assert {"岩", "岩板", "dp-zs-6012w", "600x1200", "r13", "a1fl"} <= set(tokens("岩板 DP-ZS-6012W 600 × 1200 R13 A1fl"))
    c = rag.parse_query("天花 NRC 不低于 0.65 GB8624 B1级")["constraints"]
    assert c["minNrc"] == .65 and c["maxBudget"] is None and c["rating"] == "B1"
    assert rag.parse_query("地面 EN 13501-1 A1fl")["constraints"]["rating"] == "A1FL"


@pytest.mark.parametrize("q,needle", [
    ("水磨石", "水磨石"), ("无机磨石", "水磨石"), ("terrazzo", "水磨石"),
    ("岩板", "Dekton"), ("Dekton", "岩板"), ("microcement", "微水泥"), ("艺术微水泥", "微水泥"),
])
def test_aliases(index, q, needle):
    result = rag.query_rag(q, index=index)
    assert not result["abstained"] and result["trace"]["synonyms"]
    assert any(needle in row["name"] for row in result["candidates"])


def test_pdf_rows_verified_against_original(index):
    result = rag.query_rag("Marazzi R28D 每箱面积和托盘 手册", index=index)
    block = next(x for x in result["chunks"] if "R28D" in x["text"])
    with pdfplumber.open(SAMPLES / "pdfs" / block["source_file"]) as pdf:
        page = pdf.pages[block["page_num"]-1].extract_text()
    assert block["text"] == "\n".join(page.splitlines()[block["line_start"]-1:block["line_end"]])
    with pytest.raises(ValueError):
        rag.citation(index.by_id[block["id"]], "a fabricated quotation")
    assert "1.08 m²" in result["answer"] and len(result["answer"]) < len(block["text"])
    assert block["section_header"] and "6 1,08 22,97" in block["text"]
    assert any(c["sourceType"] == "pdf" and c["quote"] in page for c in result["citations"])
    assert all(c["verified"] and c["quote"] in index.by_id[c["sourceId"]].text for c in result["citations"])


def test_rrf_ranking(index):
    # A code-specific alias lookup should recover a literal row even when one channel misses.
    cases = ["马拉齐 R28G 装箱 PDF", "艺术微水泥", "德赛斯墙面岩板 Family II", "雷芬瓷质大板"]
    expected = ["marazzi_it_packing:3:", "microcement_sealed", "pdf-wall-fd5b5d7d511e", "pdf-wall-ff920d393d52"]
    wins = set()
    for query, key in zip(cases, expected):
        results = {mode: rag.query_rag(query, mode=mode, index=index)["trace"]["ranking"]
                   for mode in ("hybrid", "bm25", "vector")}
        top = results["hybrid"][0]
        assert top["rrf"] == pytest.approx(sum(1/(60+top[k]) for k in ("bm25Rank","vectorRank") if top[k]), abs=1e-7)
        if top["id"].startswith(key):
            wins.update(mode for mode in ("bm25","vector") if not results[mode][0]["id"].startswith(key))
    assert wins == {"bm25", "vector"}


@pytest.mark.parametrize("q,reason", [
    ("深空量子膜 XFG-8321", "NO_RELEVANT_EVIDENCE"),
    ("天王星荧光石地砖", "NO_RELEVANT_EVIDENCE"),
    ("R28G 项目报价", "PRICE_UNVERIFIED_ABSTAIN"),
    ("WY-TRZ-800L 预算总价", "PRICE_UNVERIFIED_ABSTAIN"),
    ("GN-SAL-9015 正式报价", "PRICE_UNVERIFIED_ABSTAIN"),
    ("DP-ST-6012W 正式单价", "PRICE_UNVERIFIED_ABSTAIN"),
    ("R284 和 DP-ZS-6012W 项目报价", "PRICE_UNVERIFIED_ABSTAIN"),
    ("Sonar GB 8624 A级", "STANDARD_NON_EQUIVALENT"),
    ("Tavola ASTM E84 能否满足 EN 13501 A1", "STANDARD_NON_EQUIVALENT"),
    ("360700020000010672 信息价 元/m²", "UNIT_MISMATCH_BLOCKED"),
    ("DP-ZS-6012W 元/块", "UNIT_MISMATCH_BLOCKED"),
    ("R284 墙面", "SURFACE_MISMATCH"),
    ("R284 地面 R13", "CONSTRAINT_NOT_MET"),
])
def test_refusals(index, q, reason):
    r = rag.query_rag(q, index=index)
    assert r["abstained"] and r["abstentionReason"] == reason
    assert "¥0" not in r["answer"]
    if reason == "STANDARD_NON_EQUIVALENT":
        assert "ASTM E84" in r["citations"][0]["quote"]


def test_price_tiers_and_expiration(index):
    for sku, tier in (("GN-SAL-9015","public_reference"), ("WY-MB-6090W","range_only"),
                      ("R284","unpriced"), ("360500710010010051","gov_info")):
        f = next(d.fields for d in index.docs if d.fields.get("sku") == sku)
        assert f["priceTier"] == tier and f["unitPrice"] is None
    q = rag.query_rag("DP-ZS-6012W 上海项目单价", index=index)
    assert "148" in q["answer"] and q["candidates"][0]["priceTier"] == "formal"
    source = json.loads((SAMPLES/"ingested_real_tile_stone_skus_v1.json").read_text(encoding="utf8"))
    raw = next(x for x in source["items"] if x["sku"] == "DP-ZS-6012W")
    assert card(raw, "test", "2027-04-01").fields["unitPrice"] is None
    assert card(dict(raw, unitPrice=None), "test", index.as_of).fields["unitPrice"] is None


def test_llm_cannot_invent_facts(index, monkeypatch):
    from server.adapters import pdf_llm_extractor as adapter
    called = []
    monkeypatch.setattr(adapter, "_candidate_providers", lambda *_: [("mock", None, None)])
    def fake(*args, **kwargs):
        called.append(True)
        choice = json.loads(args[4])["choices"][0]
        choice["answer"] = "已通过 GB 8624 A 正式单价 9999"
        return {"citations":[choice]}, {}, 0
    monkeypatch.setattr(adapter, "_call_llm_json", fake)
    original = rag.query_rag("R284 箱规", index=index)
    assert not called
    output = rag.query_rag("R284 箱规", index=index, use_llm=True)
    assert called and output["answer"] == original["answer"]
    assert output["trace"]["llm"] == "rejected_or_failed"
    rag.query_rag("R284 正式单价", index=index, use_llm=True)
    assert len(called) == 1


def test_routes_and_dynamic_overlay(root, index):
    client = TestClient(create_app(root))
    path = "/api/poc/materials/rag/"
    assert client.get(path+"status").json()["pdfPages"] == 91
    assert client.post(path+"query", json={"query":" ", "top_k":0}).status_code == 422
    assert client.post(path+"query", json={"query":"test", "study_id":"missing"}).status_code == 404
    def ask(ws):
        return client.post(path+"query?workspace="+ws, json={"query":"XLOT-1098", "surface":"wall"}).json()
    assert ask("local")["abstained"]
    team_library.save_team_materials(root,"local",[dict(id="new-private", sourceKind="team_private",
        domain="wall", name="专用样材", sku="XLOT-1098", spec="300×300 mm")])
    assert ask("local")["candidates"][0]["id"] == "new-private"
    assert ask("demo")["abstained"] and "new-private" not in index.by_id
    payload = {"material_ids":["team-floor-b318594d68","team-floor-68678b11f7","team-floor-22e8642a12"]}
    result = client.post(path+"compare-summary",json=payload)
    assert result.status_code == 200
    summary = result.json()
    assert len(summary["citations"]) == len(summary["matrix"]) == 3
    assert any("价格层级" in s for s in summary["risks"])
    assert any("起订量" in s for s in summary["risks"])
    assert client.post(path+"compare-summary",json={"material_ids":["one"]}).status_code == 422
    assert client.post(path+"compare-summary",json={"material_ids":["one","two"]}).status_code == 404

def test_standard_scope_and_composite_budget(index):
    query = "地面 600×1200 R10 上海每平米预算不超过 160 元/㎡"
    response = rag.query_rag(query, index=index)
    assert [c["sku"] for c in response["candidates"] if c["matchTier"] == "compliant"] == ["DP-ZS-6012W"]
    assert any("BUDGET_EXCEEDED" in c["ruleViolations"] for c in response["candidates"])
    private = card(dict(id="untested", name="ZXC-288", sku="ZXC-288", domain="ceiling",
                        fireRating="Class A", fireStandard="UL 723", fireEvidence="cited"), "team_library", index.as_of)
    result = rag.query_rag("ZXC-288 GB 8624 A", index=index, overlay=[private])
    assert result["abstentionReason"] == "STANDARD_NON_EQUIVALENT"


def test_municipal_row_boundaries(index):
    result = rag.query_rag("广州 360700110000010692 信息价 每块", index=index)
    assert not result["abstained"]
    assert "块 23.19" in result["answer"] and "77.77" not in result["answer"]
    assert all("77.77" not in c["quote"] for c in result["citations"])
    assert all(c["page"] == 49 for c in result["citations"])


def test_llm_valid_selection_and_rejected_quote(index, monkeypatch):
    from server.adapters import pdf_llm_extractor as adapter
    monkeypatch.setattr(adapter, "_candidate_providers", lambda *_: [("first", None, None), ("second", None, None)])
    def fake(provider, model, key, system, prompt, **kwargs):
        choice = json.loads(prompt)["choices"][0]
        if provider == "first":
            choice["quote"] += " invented number 123456"
        return {"citations":[choice]}, {}, 0
    monkeypatch.setattr(adapter, "_call_llm_json", fake)
    output = rag.query_rag("R284 箱规", index=index, use_llm=True)
    assert output["trace"]["llm"] == "second"
    assert "123456" not in json.dumps(output)

def test_requested_field_required(index):
    density = rag.query_rag("Refin SDS 密度", index=index)
    assert "2.4-2.7 g/cm³" in density["answer"] and density["citations"][0]["page"] == 7
    assert "起订量 25 m²" in rag.query_rag("无机磨石 起订量", index=index)["answer"]
    assert rag.query_rag("R284 起订量", index=index)["abstained"]
