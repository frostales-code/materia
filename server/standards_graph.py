"""Building standards equivalence knowledge graph (MIC-231 / RAG-1).

Explicitly distinguishes screening-level cross-standard references from legally
binding acceptance criteria across GB 8624, EN 13501-1, ASTM E84/UL 723, and
DIN 51130 (R9-R13) vs ANSI A326.3 DCOF / BS 7976 PTV.
"""
from __future__ import annotations

from functools import lru_cache
import json
from pathlib import Path
import re
from typing import Any

GRAPH_PATH = Path(__file__).resolve().parent.parent / "resources" / "building-standards-graph.json"


@lru_cache(maxsize=1)
def load_standards_graph() -> dict[str, Any]:
    return json.loads(GRAPH_PATH.read_text(encoding="utf-8"))


def normalize_fire_system(raw: str | None) -> str | None:
    s = re.sub(r"[\s_\-]+|ISO", "", str(raw or "").upper())
    if not s:
        return None
    if "GB8624" in s:
        return "GB8624"
    if "EN13501" in s or "EUROCLASS" in s:
        return "EN13501"
    if "ASTME84" in s or "UL723" in s:
        return "ASTME84"
    return s


def normalize_fire_grade(raw: str | None) -> str | None:
    s = str(raw or "").strip().upper()
    if not s:
        return None
    if re.search(r"\bCLASS\s*A\b", s):
        return "CLASS A"
    if re.search(r"\bCLASS\s*B\b", s):
        return "CLASS B"
    if re.search(r"\bCLASS\s*C\b", s):
        return "CLASS C"
    m = re.search(r"(A1FL|A2FL-S[12]|A2FL|BFL-S[12]|BFL|CFL-S[12]|CFL|DFL-S[12]|DFL|A1|A2-S[1-3]|A2|B1|B2|B-S[1-3]|\bA\b|\bB\b)", s)
    return m.group(1) if m else s


def _fire_grade_rank(graph: dict[str, Any], system: str | None, grade: str | None) -> int | None:
    if not system or not grade:
        return None
    sys_obj = graph.get("systems", {}).get(system) or {}
    if sys_obj.get("aliasOf"):
        sys_obj = graph.get("systems", {}).get(sys_obj["aliasOf"]) or {}
    grades = sys_obj.get("grades") or {}
    key = grade
    if key not in grades and system == "GB8624" and key.startswith("CLASS "):
        key = key.replace("CLASS ", "", 1).strip()
    if key not in grades and system == "EN13501" and key.endswith("-S1"):
        base = key[:-3]
        if base in grades:
            key = base
    info = grades.get(key)
    return int(info["rank"]) if isinstance(info, dict) and info.get("rank") is not None else None


def evaluate_fire_cross_standard(
    source_standard: str | None,
    source_rating: str | None,
    target_standard: str | None,
    target_rating: str | None = None,
) -> dict[str, Any]:
    """Compare a cited fire standard against a requested target standard without conflating acceptance."""
    graph = load_standards_graph()["fireStandards"]
    src_sys = normalize_fire_system(source_standard)
    tgt_sys = normalize_fire_system(target_standard)
    src_grade = normalize_fire_grade(source_rating)
    tgt_grade = normalize_fire_grade(target_rating)

    if src_sys and tgt_sys and src_sys == tgt_sys:
        src_rank = _fire_grade_rank(graph, src_sys, src_grade)
        tgt_rank = _fire_grade_rank(graph, tgt_sys, tgt_grade)
        if src_grade is None or src_rank is None:
            return {
                "domain": "fire",
                "sameSystem": True,
                "canSubstituteAcceptance": False,
                "equivalenceType": "indeterminate_missing_rating",
                "requiresLocalReinspection": True,
                "sourceStandard": src_sys,
                "sourceRating": "",
                "targetStandard": tgt_sys,
                "targetRating": tgt_grade or "",
                "screeningNote": (
                    f"同体系分级缺失：{src_sys} 原件未标注有效燃烧分级，"
                    f"无法确认满足 {tgt_sys} {tgt_grade or '目标要求'}。"
                ),
                "domesticAction": f"需核验原件明确燃烧分级并确认符合 {tgt_sys} {tgt_grade or ''}。",
                "rationale": "同一燃烧标准体系内，缺失原件分级时禁止推定达标。",
            }
        src_smoke = re.search(r"-S([1-3])$", src_grade)
        tgt_smoke = re.search(r"-S([1-3])$", tgt_grade) if tgt_grade else None
        smoke_unmet = (
            src_sys == "EN13501"
            and tgt_smoke is not None
            and (src_smoke is None or int(src_smoke.group(1)) > int(tgt_smoke.group(1)))
        )
        if tgt_grade and (tgt_rank is None or src_rank < tgt_rank or smoke_unmet):
            return {
                "domain": "fire",
                "sameSystem": True,
                "canSubstituteAcceptance": False,
                "equivalenceType": "grade_mismatch_or_unverified",
                "requiresLocalReinspection": True,
                "sourceStandard": src_sys,
                "sourceRating": src_grade,
                "targetStandard": tgt_sys,
                "targetRating": tgt_grade,
                "screeningNote": (
                    f"同体系分级未达标或缺失：{src_sys} 原件为 {src_grade}，"
                    f"无法满足目标分级 {tgt_sys} {tgt_grade}。"
                ),
                "domesticAction": f"需核验或复检达到 {tgt_sys} {tgt_grade} 的有效检测报告。",
                "rationale": "同一燃烧标准体系内，低级别或未标注分级不能替代更高级别要求。",
            }
        return {
            "domain": "fire",
            "sameSystem": True,
            "canSubstituteAcceptance": True,
            "equivalenceType": "same_system",
            "requiresLocalReinspection": False,
            "sourceStandard": src_sys,
            "sourceRating": src_grade,
            "targetStandard": tgt_sys,
            "targetRating": tgt_grade,
            "screeningNote": "同一燃烧性能标准体系，可直接比对原件分级。",
            "domesticAction": None,
            "rationale": "来源报告与目标验收要求属于同一标准体系。",
        }

    if not src_grade:
        return {
            "domain": "fire",
            "sameSystem": False,
            "canSubstituteAcceptance": False,
            "equivalenceType": "indeterminate_missing_rating",
            "requiresLocalReinspection": True,
            "sourceStandard": src_sys or str(source_standard or "unknown"),
            "sourceRating": "",
            "targetStandard": tgt_sys or str(target_standard or "unknown"),
            "targetRating": tgt_grade or str(target_rating or ""),
            "screeningNote": (
                f"分级缺失无法初筛：{src_sys or source_standard or '来源标准'} 未提供明确燃烧分级，"
                f"禁止推定满足 {tgt_sys or target_standard or '目标标准'} {tgt_grade or ''}。"
            ),
            "domesticAction": f"需补充原件燃烧分级并按 {tgt_sys or target_standard or '目标标准'} 送检。",
            "rationale": "缺少原件燃烧性能分级时不能匹配任何跨体系初筛边。",
        }

    matched_edge = None
    src_base = src_grade[:-3] if src_grade.endswith("-S1") else src_grade
    for edge in graph.get("crossSystemEdges", []):
        if edge["sourceSystem"] != src_sys or edge["targetSystem"] != tgt_sys:
            continue
        src_ok = src_grade in edge.get("sourceGrades", []) or src_base in edge.get("sourceGrades", [])
        tgt_ok = not tgt_grade or tgt_grade in edge.get("targetGrades", [])
        if src_ok and tgt_ok:
            matched_edge = edge
            break

    if matched_edge:
        return {
            "domain": "fire",
            "sameSystem": False,
            "canSubstituteAcceptance": False,
            "equivalenceType": matched_edge["equivalenceType"],
            "requiresLocalReinspection": bool(matched_edge.get("requiresLocalReinspection", True)),
            "sourceStandard": src_sys or str(source_standard or "unknown"),
            "sourceRating": src_grade or str(source_rating or ""),
            "targetStandard": tgt_sys or str(target_standard or "unknown"),
            "targetRating": tgt_grade or str(target_rating or ""),
            "screeningNote": matched_edge["screeningNote"],
            "domesticAction": matched_edge["domesticAction"],
            "rationale": matched_edge["rationale"],
        }

    return {
        "domain": "fire",
        "sameSystem": False,
        "canSubstituteAcceptance": False,
        "equivalenceType": "non_equivalent_acceptance",
        "requiresLocalReinspection": True,
        "sourceStandard": src_sys or str(source_standard or "unknown"),
        "sourceRating": src_grade or str(source_rating or ""),
        "targetStandard": tgt_sys or str(target_standard or "unknown"),
        "targetRating": tgt_grade or str(target_rating or ""),
        "screeningNote": (
            f"不可等效：{src_sys or source_standard or '来源标准'} {src_grade or ''} "
            f"与 {tgt_sys or target_standard or '目标标准'} {tgt_grade or ''} 属于不同燃烧测试体系，不能直接替代验收。"
        ),
        "domesticAction": f"需按 {tgt_sys or target_standard or '目标标准'} 送检并取得有效检测报告。",
        "rationale": "不同国家/地区燃烧性能测试方法与分级判定边界不同，严禁跨体系自动换算。",
    }


def evaluate_slip_cross_standard(
    source_slip: str | None,
    target_system: str,
    target_threshold: float | str | None = None,
) -> dict[str, Any]:
    """Compare DIN 51130 R-rating against ANSI A326.3 DCOF or BS 7976 PTV (screening only, never acceptance)."""
    slip_graph = load_standards_graph()["slipStandards"]
    tgt_sys = str(target_system or "").strip().upper()
    m = re.search(r"R(9|1[0-3])", str(source_slip or "").upper())
    r_grade = f"R{m.group(1)}" if m else None
    grade_info = slip_graph["systems"]["DIN51130"]["grades"].get(r_grade) if r_grade else None

    screening_note = slip_graph["crossSystemNote"]
    equiv_type = "non_equivalent_acceptance"
    if grade_info and tgt_sys == "DCOF":
        lo, hi = grade_info["typicalDcofRange"]
        equiv_type = "screening_reference_only"
        thr_hint = f"（目标要求 DCOF >= {target_threshold}）" if target_threshold is not None else ""
        screening_note = (
            f"初筛参考：DIN 51130 {r_grade} 经验湿态 DCOF 常见区间约 {lo:.2f}–{hi:.2f}{thr_hint}，"
            "但机油斜坡法与 ANSI A326.3 SLS 滑块法机理不同，不可直接替代 DCOF 实测验收。"
        )
    elif grade_info and tgt_sys == "PTV":
        lo, hi = grade_info["typicalPtvRange"]
        equiv_type = "screening_reference_only"
        thr_hint = f"（目标要求 PTV >= {target_threshold}）" if target_threshold is not None else ""
        screening_note = (
            f"初筛参考：DIN 51130 {r_grade} 经验湿摆锤 PTV 常见区间约 {lo}–{hi}{thr_hint}，"
            "但摆锤测试与斜坡测试介质不同，不可直接替代 BS 7976 PTV 实测验收。"
        )

    return {
        "domain": "slip",
        "sameSystem": False,
        "canSubstituteAcceptance": False,
        "equivalenceType": equiv_type,
        "requiresLocalReinspection": True,
        "sourceStandard": "DIN51130" if r_grade else "unknown",
        "sourceRating": r_grade or str(source_slip or ""),
        "targetStandard": tgt_sys,
        "targetRating": str(target_threshold) if target_threshold is not None else "",
        "screeningNote": screening_note,
        "domesticAction": f"需补充按 {tgt_sys} 实测的防滑检测报告，不可用 DIN 51130 换算替代验收。",
        "rationale": slip_graph["crossSystemNote"],
    }
