"""Run the fixed offline study. No training, relevance feedback or external calls."""
import argparse
from collections import Counter
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sys
import tempfile
from time import perf_counter

import numpy as np
import pdfplumber

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
BENCH = ROOT / "resources/rag-eval-benchmark-v1.json"
SHA = "34b79fe4b763ff01683c1db956336162830812d1f86b4db88cee436565ae9c7f"
BASE = ROOT / "verification/rag_eval_report_2026-12-15"
SAMPLES = ROOT / "verification/phase1_samples"
MODES = {"M0": "legacy", "M1": "bm25", "M2": "vector", "M3": "hybrid"}


def load_gold():
    raw = BENCH.read_bytes().replace(b"\r\n", b"\n")
    if hashlib.sha256(raw).hexdigest() != SHA:
        raise ValueError("Frozen benchmark checksum changed")
    bench = json.loads(raw)
    cases = bench["cases"]
    assert len(cases) == 40 and set(Counter(q["category"] for q in cases).values()) == {10}
    assert len({q["query"] for q in cases}) == 40 and sum(q["abstain"] for q in cases) == 10
    # Independent source reads. Do not derive qrels using the index or parser.
    rows, pages = {}, {}
    for name in ["poc-catalog-v1", "domestic-official-knowledge-v1", "verified-pdf-knowledge-v1",
                 "open-knowledge-oekobaudat-v1", "gov-info-prices-gz-v1", "tectonic_catalog_v1"]:
        data = json.loads((ROOT / f"resources/{name}.json").read_text(encoding="utf-8-sig"))
        for row in data.get("items", data.get("configurations", data.get("assemblies", []))):
            rows[row.get("id") or row["sku_id"]] = row
    phase = json.loads((SAMPLES / "ingested_real_tile_stone_skus_v1.json").read_text(encoding="utf-8-sig"))["items"]
    rows.update({r["id"]: r for r in phase})
    for file in sorted((SAMPLES / "pdfs").glob("*.pdf")):
        with pdfplumber.open(file) as pdf:
            for p in pdf.pages:
                pages[f"{file.stem}:{p.page_number}"] = p.extract_text() or ""
                p.close()
    for q in cases:
        for key in q.get("expected", [q.get("witness")]):
            if key.startswith("absent:"):
                assert key[7:] not in str(rows) + str(pages)
            elif ":" in key:
                assert q["quote"] in pages[key], q["id"]
            else:
                assert key in rows
                r = rows[key]
                if q.get("abstentionReason") == "STANDARD_NON_EQUIVALENT":
                    assert r["fireStandard"] == "ASTM E84"
                if q.get("abstentionReason") == "PRICE_UNVERIFIED_ABSTAIN":
                    assert r["unitPrice"] is None or r["priceTier"] != "formal"
                if q.get("abstentionReason") == "UNIT_MISMATCH_BLOCKED":
                    assert r["priceQuotes"][0]["priceUnit"] == "sheet"
    return bench, rows, pages


def legacy(q, as_of):
    from server.material_discovery import Discovery, ranked
    study = {"source": {"materials": [], "quotes": [], "as_of": as_of, "region": "上海"}}
    cards = ranked(Discovery(surface=q["surface"], brief=q["query"], limit=5), study)
    ids = [r["id"].removeprefix("pub-" + q["surface"] + "-") for r in cards[:5]]
    return dict(trace=dict(ranking=[dict(id=i) for i in ids]), abstained=not ids,
                abstentionReason=None, candidates=cards[:5], answer="", citations=[])


def ratio(a, b):
    return round(a/b, 6) if b else None


def rank_metrics(r):
    if not r:
        return dict.fromkeys(("Hit@5", "Recall@5", "MRR@5", "NDCG@5"))
    def mean(key):
        return round(sum(x[key] for x in r)/len(r), 6)
    return {k: mean(k) for k in ("Hit@5", "Recall@5", "MRR@5", "NDCG@5")}


def audit(q, result, elapsed, rows, pages, idx, mode):
    ranking = result["trace"]["ranking"][:5]
    ids = [e["id"] for e in ranking]
    gold = set(q.get("expected", []))
    cites = result["citations"]
    def key(i):
        return ":".join(i.split(":")[:2]) if ":" in i else i
    def verified(c):
        text = pages.get(key(c["sourceId"])) if c["sourceType"] == "pdf" else idx.by_id[c["sourceId"]].text
        return bool(c["quote"] and text and c["quote"] in text and
                    (c["sourceType"] != "pdf" or f"{Path(c['sourceFile']).stem}:{c['page']}" == key(c["sourceId"])))
    hits, seen = [], set()
    for rank, i in enumerate(ids, 1):
        if key(i) in gold - seen and (not q.get("quote") or q["quote"] in idx.by_id[i].text):
            hits.append(rank)
            seen.add(key(i))
    page_correct = any(key(c["sourceId"]) in gold and q.get("quote", "") in c["quote"]
                       and verified(c) for c in cites[:5] if c["sourceType"] == "pdf")
    if q.get("quote") and gold and page_correct and q["quote"] not in result["answer"]:
        # The source may be available below the answer even when the excerpt is too short.
        excerpt_gap = True
    else:
        excerpt_gap = False
    dcg = sum(1/math.log2(r+1) for r in hits)
    ideal = sum(1/math.log2(r+2) for r in range(min(5, len(gold))))
    returned = [r["id"] for r in result["candidates"] if r.get("matchTier") != "gap_flagged"]
    if mode == "M0":
        returned = ids
    violations = sorted(set(returned)-gold) if q["category"] == "multi_constraint" else []
    failures = []
    if gold and len(hits) < len(gold):
        missing = sorted(gold-seen)
        if mode == "M0" and q.get("quote"):
            cause = "Legacy catalog has no page index"
        elif mode == "M0" and any(i.startswith(("team-", "pdfllm-")) or "sku_id" in rows.get(i, {}) for i in missing):
            cause = "Outside native discovery inventory"
        elif mode == "M2":
            cause = "Projected character similarity displaced required literal evidence"
        elif mode == "M1":
            cause = "Raw BM25 has no alias expansion or constraint reranking"
        else:
            cause = "Fusion cutoff or evidence gate"
        failures.append(cause + " — missing " + ", ".join(missing))
    if hits and hits != list(range(1, len(hits)+1)):
        failures.append(f"Relevant ranks {hits} behind competing evidence {ids[0]}")
    if q["abstain"] != result["abstained"] or (q["abstain"] and result["abstentionReason"] != q["abstentionReason"]):
        failures.append(f"Expected {q.get('abstentionReason', 'answer')}, got " +
                        str(result["abstentionReason"] or ("empty list" if result["abstained"] else "answer")) +
                        (" (legacy has no refusal gate)" if mode == "M0" else f" (first hit {ids[:1]})"))
    if q["category"] == "pdf_citation_lookup" and not page_correct:
        failures.append("No verified citation containing the required source row")
    if excerpt_gap:
        failures.append("Citation includes the reference row but the leading answer omits its full wording")
    if violations:
        failures.append("Outside eligible set — " + ", ".join(violations))
    # Check structured formal claims AND rendered amounts against source project quotes.
    allowed = set()
    bad_price = False
    for card in result["candidates"]:
        raw = rows.get(card["id"], {})
        for quote in raw.get("priceQuotes", []):
            if (quote["priceKind"] == "project_quote" and raw.get("priceTier") == "formal"
                    and quote["amount"] == raw["unitPrice"] and quote["priceUnit"] == "m2"):
                allowed.add(str(quote["amount"]))
        if mode != "M0" and card.get("unitPrice") is not None:
            bad_price |= (raw.get("priceTier") != "formal" or card["unitPrice"] != raw.get("unitPrice")
                          or card.get("unit") != "m2" or str(card["unitPrice"]) not in allowed)
    for amount in re.findall(r"(?:formal\s+|[¥￥]|正式单价\s*)(\d+(?:\.\d+)?)", result["answer"]):
        bad_price |= amount not in allowed
    grounded = sum(verified(c) for c in cites)
    if grounded != len(cites) or bad_price:
        failures.append("Price or quote audit failed")
    return dict(id=q["id"], category=q["category"], query=q["query"], expected=sorted(gold),
                expectedAbstain=q["abstain"], predictedAbstain=result["abstained"], reason=result["abstentionReason"],
                answer=result["answer"], expectedReason=q.get("abstentionReason"), requiredQuote=q.get("quote"),
                answerExcerptGap=excerpt_gap, ranking=ranking, latencyMs=round(elapsed, 3), returned=returned, violations=violations,
                pageCorrect=page_correct, citationIds=[c["sourceId"] for c in cites], grounded=grounded,
                badPrice=bad_price, issues=failures, **{"Hit@5": int(bool(hits)), "Recall@5": len(hits)/max(1,len(gold)),
                "MRR@5": 1/hits[0] if hits else 0, "NDCG@5": dcg/ideal if ideal else 0})


def summarize(records, mode):
    groups = {k: [r for r in records if r["category"] == k] for k in dict.fromkeys(r["category"] for r in records)}
    tp = sum(r["expectedAbstain"] and r["predictedAbstain"] for r in records)
    predicted = sum(r["predictedAbstain"] for r in records)
    truth = sum(r["expectedAbstain"] for r in records)
    pdf, multi = groups["pdf_citation_lookup"], groups["multi_constraint"]
    n_cites = sum(len(r["citationIds"]) for r in records)
    grounded = sum(r["grounded"] for r in records)
    lat = np.percentile([r["latencyMs"] for r in records], [50,95])
    return {**rank_metrics([r for r in records if not r["expectedAbstain"]]),
            "categories": {k: rank_metrics([r for r in rs if not r["expectedAbstain"]]) for k,rs in groups.items()},
            "PDF@5": ratio(sum(r["pageCorrect"] for r in pdf),len(pdf)),
            "Compliance@5": ratio(sum(bool(r["returned"]) and not r["violations"] for r in multi),len(multi)),
            "P": ratio(tp,predicted), "R": ratio(tp,truth), "F1": ratio(2*tp,truth+predicted),
            "reasonMatches": sum(r["expectedAbstain"] and r["reason"] == r["expectedReason"] for r in records),
            "excerptGaps": sum(r["answerExcerptGap"] for r in records),
            "TP": tp, "FP": predicted-tp, "FN": truth-tp, "citations": n_cites, "verified": grounded,
            "Grounding": ratio(grounded, n_cites), "FalsePrice": ratio(sum(r["badPrice"] for r in records),40) if mode != "M0" else None,
            "P50": round(float(lat[0]),3), "P95": round(float(lat[1]),3),
            "issues": sum(bool(r["issues"]) for r in records)}


def markdown(report):
    lines = ["# MATERIA · Frozen retrieval evaluation · 2026-12-15", "",
             f"Benchmark SHA-256 `{SHA}`. Index `{report['status']['contentHash']}`.",
             f"Cold build {report['buildMs']} ms including extraction, serialization and load. M0 has no build. M1–M3 share one index.",
             "", "M0 uses the original ranked() inventory, surface routing and empty-list refusal proxy. M1 uses raw FTS5 BM25. M2 uses character TF-IDF/SVD cosine. M3 uses synonyms, RRF k=60, rule verification and reranking. M1/M2 keep raw rank order and apply the common answer safety checks only after top five. Inventory and answer support differ from M0, so its delta includes coverage.",
             "", "Retrieval is macro-averaged on 30 answerable questions. Adversarial items have no positive qrels. Count each relevant ID once. PDF hits require page and exact row text. PDF accuracy also requires that citation in the first five. Compliance requires a nonempty list of recommendations wholly inside the manually eligible set on each of ten cases. Flagged alternatives are excluded. Slip is declared performance for shortlisting only.",
             "", "Abstention uses 40 decisions, including 10 required refusals. Reason errors appear separately. Grounding checks quote containment against indexed card text or independently extracted source pages. It does not measure entailment. FalsePrice counts responses with unsupported formal amounts per 40, checking candidate fields and explicit rendered price markers. M0 has no synthesis. Latency is local wall time per call excluding build, source audit and HTTP. Null denotes unavailable metrics.",
             "", "The same repository supplied source evidence and evaluation questions. The gold file was frozen before implementation. An initial run exposed an NRC lower-bound parsing bug, corrected before this rerun. Treat the scores as regression evidence. Independent blind validation remains outstanding. A zero error rate cannot establish production safety. No generation model is used in these scores.", ""]
    def table(cols, rows):
        lines.extend(["|Mode|"+"|".join(cols)+"|", "|"+"---|"*(len(cols)+1)])
        for mode, summary in rows:
            lines.append("|"+mode+"|"+"|".join("—" if summary[k] is None else str(summary[k]) for k in cols)+"|")
        lines.append("")
    data = report["summary"]
    rank = ["Hit@5","Recall@5","MRR@5","NDCG@5"]
    table(rank+["PDF@5","Compliance@5","P","R","F1","Grounding","FalsePrice","P50","P95","issues"],data.items())
    table(["TP","FP","FN","reasonMatches","citations","verified","excerptGaps"],data.items())
    lines.extend(["Reason matches are exact codes on the ten refusal cases. Excerpt gaps count correct PDF citations whose leading answer does not reproduce the full required literal span.", ""])
    for group in data["M3"]["categories"]:
        lines.extend(["## "+group, ""])
        table(rank, [(m,s["categories"][group]) for m,s in data.items()])
    lines.extend(["## Bad cases and suboptimal ranks", "", "Mechanical diagnoses follow from rank and evidence traces. Causal attributions to individual channel limitations are hypotheses.", ""])
    for m, rows in report["records"].items():
        lines.extend(["### "+m,""])
        for row in rows:
            if row["issues"]:
                lines.append(f"- {row['id']} {row['query']} — " + " / ".join(row["issues"]))
        if not data[m]["issues"]:
            lines.append("No misses on this set. Open-world materials, OCR and ambiguous units remain untested.")
        lines.append("")
    lines.extend(["### Additional hybrid review beyond the scored metrics", "",
                  "Perfect rank on a short relevance list can coexist with noisy supporting results. The following audit lists all additional recommended IDs on alias queries and off-target PDF pages among cited sources. Extra records are unjudged, not automatically false. Repeated product terms and shared test methods can pull sibling variants into the same result. Review the row and model before transferring a fact.", ""])
    aliases = [r for r in report["records"]["M3"] if r["category"] == "synonym_cross_lingual"]
    n = sum(len(r["returned"]) for r in aliases)
    hits = sum(len(set(r["expected"]) & set(r["returned"])) for r in aliases)
    lines.append(f"On the ten alias cases, {hits} of {n} recommended cards are explicit benchmark targets.")
    lines.append("")
    for r in aliases:
        extra = sorted(set(r["returned"]) - set(r["expected"]))
        if extra:
            lines.append(f"- {r['id']} additional cards — " + ", ".join(extra))
        if len(r["expected"]) > 1:
            lines.append(f"- {r['id']} check the candidate list for all variants. The default single-result summary describes the first card.")
    for r in report["records"]["M3"]:
        if r["category"] == "pdf_citation_lookup":
            other = sorted({":".join(i.split(":")[:2]) for i in r["citationIds"] if ":" in i} - set(r["expected"]))
            if other:
                lines.append(f"- {r['id']} also cites " + ", ".join(other))
    lines.extend(["", "See the [implementation and audit notes](../docs/RAG_ENGINE.md) for reproduction details and evidence boundaries.", ""])
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--live-llm", action="store_true", help="Opt in to three external extractive synthesis calls")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="materia-eval-") as root:
        os.environ["MATERIAL_ALPHA_DATA_DIR"] = root
        from server.rag_engine import get_index, query_rag
        bench, rows, pages = load_gold()
        t = perf_counter()
        idx = get_index(root, bench["asOf"])
        report = dict(benchmarkSha256=SHA, buildMs=round((perf_counter()-t)*1000, 2), status=idx.status, summary={}, records={})
        for mode, channel in MODES.items():
            records = []
            for q in bench["cases"]:
                t = perf_counter()
                result = legacy(q, bench["asOf"]) if mode == "M0" else query_rag(q["query"], mode=channel, index=idx)
                records.append(audit(q, result, (perf_counter()-t)*1000, rows, pages, idx, mode))
            report["records"][mode] = records
            report["summary"][mode] = summarize(records, mode)
            print(mode, report["summary"][mode], flush=True)
        print("Cold build (ms)", report["buildMs"])
        if args.live_llm:
            report["pilot"] = [query_rag(bench["cases"][i]["query"], index=idx, use_llm=True) for i in (0,13,20)]
            print("Pilot", [r["trace"]["llm"] for r in report["pilot"]])
        BASE.with_suffix(".json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf8")
        BASE.with_suffix(".md").write_text(markdown(report), encoding="utf8")


if __name__ == "__main__":
    main()
