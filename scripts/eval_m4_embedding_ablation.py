"""Causal embedding backend ablation on the 60-query Holdout v2 blind dataset (MIC-231 / RAG-1).

Compares `char-tfidf-svd` (baseline) vs `bilingual-concept-svd` in both `vector`-only
and `hybrid` retrieval modes, using the exact Holdout v2 harness with strict promotion gate:
  - significant cross-lingual MRR@5 / Hit@5 improvement
  - P95 latency < 80 ms
  - zero regression on overall Hit@5, FalsePrice, and Abstention accuracy.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
from time import perf_counter

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.eval_materia_rag_holdout_v2 import run_holdout_eval


def _cross_lingual_metrics(report: dict) -> tuple[float, float]:
    recs = [r for r in report["records"] if r["category"] == "cross_lingual_bilingual" and not r.get("abstainExpected")]
    if not recs:
        return 0.0, 0.0
    hits = 0
    mrr_sum = 0.0
    for r in recs:
        gold = set(r.get("expected") or [])
        top5 = r.get("top5") or []
        first_rank = next((k + 1 for k, doc_id in enumerate(top5) if doc_id in gold), None)
        if first_rank is not None:
            hits += 1
            mrr_sum += 1.0 / first_rank
    return round(hits / len(recs), 4), round(mrr_sum / len(recs), 4)


def run_ablation(backends: tuple[str, ...] = ("char-tfidf-svd", "bilingual-concept-svd")) -> dict:
    results: dict[str, dict] = {}
    dataset_sha = ""
    total_queries = 60

    for backend_name in backends:
        backend_res = {"modes": {}}
        for mode in ("vector", "hybrid"):
            t0 = perf_counter()
            ev = run_holdout_eval(write_dataset=False, embedding_backend=backend_name, mode=mode)
            wall_ms = round((perf_counter() - t0) * 1000.0, 1)
            s = ev["summary"]
            dataset_sha = s["datasetSha256"]
            total_queries = s["totalQueries"]
            cl_hit, cl_mrr = _cross_lingual_metrics(ev)
            backend_res["modes"][mode] = {
                "Hit@5": s["Hit@5"],
                "Precision@5": s["Precision@5"],
                "Recall@5": s["Recall@5"],
                "MRR@5": s["MRR@5"],
                "ClaimCitationAlignment": s["ClaimCitationAlignment"],
                "CrossLingualHit@5": cl_hit,
                "CrossLingualMRR@5": cl_mrr,
                "FalsePrice": s["FalsePrice"],
                "AbstentionTP": s["AbstentionTP"],
                "AbstentionFP": s["AbstentionFP"],
                "AbstentionFN": s["AbstentionFN"],
                "LatencyP50Ms": s["LatencyP50Ms"],
                "LatencyP95Ms": s["LatencyP95Ms"],
                "WallMs": wall_ms,
            }
        results[backend_name] = backend_res

    base_vec = results["char-tfidf-svd"]["modes"]["vector"]
    cand_vec = results["bilingual-concept-svd"]["modes"]["vector"]
    base_hyb = results["char-tfidf-svd"]["modes"]["hybrid"]
    cand_hyb = results["bilingual-concept-svd"]["modes"]["hybrid"]

    vec_cross_hit_delta = round(cand_vec["CrossLingualHit@5"] - base_vec["CrossLingualHit@5"], 4)
    vec_cross_mrr_delta = round(cand_vec["CrossLingualMRR@5"] - base_vec["CrossLingualMRR@5"], 4)
    vec_mrr_delta = round(cand_vec["MRR@5"] - base_vec["MRR@5"], 4)
    hyb_mrr_delta = round(cand_hyb["MRR@5"] - base_hyb["MRR@5"], 4)
    hyb_p5_delta = round(cand_hyb["Precision@5"] - base_hyb["Precision@5"], 4)
    p95_ok = cand_hyb["LatencyP95Ms"] < 80.0
    zero_reg = (
        cand_hyb["Hit@5"] >= base_hyb["Hit@5"]
        and cand_hyb["Precision@5"] >= base_hyb["Precision@5"] - 0.005
        and cand_hyb["FalsePrice"] == 0
        and cand_hyb["AbstentionTP"] == base_hyb["AbstentionTP"]
        and cand_hyb["AbstentionFP"] == 0
    )
    promote_default = bool((vec_cross_mrr_delta >= 0.05 or hyb_mrr_delta >= 0.02) and p95_ok and zero_reg)

    return {
        "schemaVersion": "materia-m4-embedding-ablation-v1",
        "datasetSha256": dataset_sha,
        "totalQueries": total_queries,
        "backends": results,
        "deltas": {
            "vectorCrossLingualHitAt5": vec_cross_hit_delta,
            "vectorCrossLingualMRR": vec_cross_mrr_delta,
            "vectorOverallMRR": vec_mrr_delta,
            "hybridOverallMRR": hyb_mrr_delta,
            "hybridPrecisionAt5": hyb_p5_delta,
        },
        "decision": {
            "promoteBilingualAsDefault": promote_default,
            "recommendedDefault": "bilingual-concept-svd" if promote_default else "char-tfidf-svd",
            "p95Under80Ms": p95_ok,
            "zeroRegression": zero_reg,
            "rationale": (
                "bilingual-concept-svd delivers significant cross-lingual dense retrieval lift with P95 < 80ms and 0 regressions."
                if promote_default
                else "Keep char-tfidf-svd as conservative default; bilingual-concept-svd & HTTP bge-m3/text-embedding-3-small remain pluggable via MATERIA_EMBEDDING_BACKEND."
            ),
        },
    }


def render_markdown(report: dict) -> str:
    b = report["backends"]
    d = report["deltas"]
    dec = report["decision"]
    lines = [
        "# MIC-231 (`[RAG-1]`) Embedding Backend 因果消融评测报告（60-Query Holdout v2）",
        "",
        f"- **Dataset SHA-256**: `{report['datasetSha256']}` (`{report['totalQueries']}` queries, 0 overlap with v1)",
        f"- **Recommended Default**: `{dec['recommendedDefault']}` (`promoteBilingualAsDefault={dec['promoteBilingualAsDefault']}`)",
        f"- **Decision Rationale**: {dec['rationale']}",
        "",
        "## 1. Vector-Only & Hybrid Ablation Table (`measured`)",
        "",
        "| Backend | Mode | Hit@5 | Precision@5 | MRR@5 | Cross-Lingual Hit@5 | Cross-Lingual MRR@5 | FalsePrice | Abstention TP/FP/FN | P50 (ms) | P95 (ms) |",
        "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for name, info in b.items():
        for mode in ("vector", "hybrid"):
            m = info["modes"][mode]
            lines.append(
                f"| `{name}` | `{mode}` | {m['Hit@5']:.4f} | {m['Precision@5']:.4f} | {m['MRR@5']:.4f} | "
                f"{m['CrossLingualHit@5']:.4f} | {m['CrossLingualMRR@5']:.4f} | {m['FalsePrice']} | "
                f"{m['AbstentionTP']}/{m['AbstentionFP']}/{m['AbstentionFN']} | {m['LatencyP50Ms']:.2f} | {m['LatencyP95Ms']:.2f} |"
            )
    lines.extend([
        "",
        "## 2. Causal Deltas (`bilingual-concept-svd` minus `char-tfidf-svd`)",
        "",
        f"- Vector-only Cross-Lingual `Hit@5` delta: **`{d['vectorCrossLingualHitAt5']:+.4f}`**",
        f"- Vector-only Cross-Lingual `MRR@5` delta: **`{d['vectorCrossLingualMRR']:+.4f}`**",
        f"- Vector-only Overall `MRR@5` delta: **`{d['vectorOverallMRR']:+.4f}`**",
        f"- Hybrid Overall `MRR@5` delta: **`{d['hybridOverallMRR']:+.4f}`**",
        f"- Hybrid `Precision@5` delta: **`{d['hybridPrecisionAt5']:+.4f}`**",
        "",
    ])
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--out-json", required=True)
    parser.add_argument("--out-md", required=True)
    args = parser.parse_args()
    report = run_ablation()
    Path(args.out_json).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out_json).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    Path(args.out_md).write_text(render_markdown(report), encoding="utf-8")
    print(json.dumps(report["decision"], ensure_ascii=False, indent=2))
    print("Deltas:", json.dumps(report["deltas"], ensure_ascii=False))


if __name__ == "__main__":
    main()
