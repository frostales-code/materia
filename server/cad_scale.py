"""Pre-cycle architectural unit inference and explicit manual unit override resolution."""
from __future__ import annotations

import math
from statistics import median
from typing import Any

UNIT_FACTORS: dict[str, str] = {
    "mm": "0.001",
    "cm": "0.01",
    "m": "1",
    "inch": "0.0254",
    "ft": "0.3048",
}

UNIT_LABELS: dict[str, str] = {
    "mm": "毫米 (mm)",
    "cm": "厘米 (cm)",
    "m": "米 (m)",
    "inch": "英寸 (inch)",
    "ft": "英尺 (ft)",
}

VALID_UNIT_OVERRIDES = ("auto", "mm", "cm", "m", "inch", "ft")

_UNIT_ORDER = ("mm", "cm", "m", "inch", "ft")


def _extract_wall_thickness_samples(
    segments: list[tuple[tuple[float, float], tuple[float, float]]],
    max_span: float,
) -> list[float]:
    """Bucket segments by angle (1.5 deg) and measure parallel overlapping wall-pair distances."""
    if not segments or max_span <= 0:
        return []
    prepared: list[tuple[float, float, float, float, float, float, float]] = []
    for a, b in segments:
        dx, dy = b[0] - a[0], b[1] - a[1]
        length = math.hypot(dx, dy)
        if length <= 1e-6:
            continue
        ang = math.degrees(math.atan2(dy, dx)) % 180.0
        ux, uy = dx / length, dy / length
        # Normalize direction to [0, 180)
        if uy < -1e-9 or (abs(uy) <= 1e-9 and ux < 0):
            ux, uy = -ux, -uy
        u0 = a[0] * ux + a[1] * uy
        u1 = b[0] * ux + b[1] * uy
        if u0 > u1:
            u0, u1 = u1, u0
        v = -a[0] * uy + a[1] * ux
        prepared.append((length, ang, u0, u1, v, ux, uy))
    if len(prepared) < 2:
        return []
    prepared.sort(key=lambda item: item[0], reverse=True)
    prepared = prepared[:800]
    buckets: dict[int, list[tuple[float, float, float, float, float, float, float]]] = {}
    for item in prepared:
        key = int(round(item[1] / 1.5)) % 120
        buckets.setdefault(key, []).append(item)

    max_wall_src = max_span * 0.25
    samples: list[float] = []
    for key, items in buckets.items():
        # Include neighboring angle bucket for boundary continuity, capped cleanly.
        pool = items[:120]
        n = len(pool)
        for i in range(n):
            len_i, ang_i, u0_i, u1_i, v_i, _, _ = pool[i]
            best_d: float | None = None
            for j in range(i + 1, min(n, i + 40)):
                len_j, ang_j, u0_j, u1_j, v_j, _, _ = pool[j]
                diff = abs(ang_i - ang_j)
                if min(diff, 180.0 - diff) > 1.5:
                    continue
                overlap = min(u1_i, u1_j) - max(u0_i, u0_j)
                if overlap < 0.5 * min(len_i, len_j):
                    continue
                perp = abs(v_i - v_j)
                if 1e-6 < perp <= max_wall_src and perp <= min(len_i, len_j) * 0.9:
                    if best_d is None or perp < best_d:
                        best_d = perp
            if best_d is not None:
                samples.append(best_d)
                if len(samples) >= 400:
                    return samples
    return samples


def _range_support(values: list[float], scale: float, lo: float, hi: float, peak_lo: float, peak_hi: float) -> tuple[float, float | None]:
    if not values:
        return 0.0, None
    scaled = [v * scale for v in values]
    in_range = [v for v in scaled if lo <= v <= hi]
    if not in_range:
        return 0.0, None
    ratio = len(in_range) / len(scaled)
    med = median(in_range)
    if peak_lo <= med <= peak_hi:
        peak_bonus = 1.0
    else:
        dist = min(abs(med - peak_lo), abs(med - peak_hi))
        span = max(hi - lo, 1e-6)
        peak_bonus = max(0.35, 1.0 - dist / (span * 0.6))
    return min(1.0, ratio * 0.55 + peak_bonus * 0.45), med


def infer_cad_scale(
    segments: list[tuple[tuple[float, float], tuple[float, float]]],
    arcs: list[dict[str, Any]],
    bounds: dict[str, Any] | None,
    declared_unit: str | None = None,
) -> dict[str, Any]:
    """Infer architectural drawing unit BEFORE closed-cycle extraction using walls, door arcs, and span."""
    width = float((bounds or {}).get("width") or 0.0)
    height = float((bounds or {}).get("height") or 0.0)
    max_span = max(width, height)
    if max_span <= 0 and segments:
        xs = [p[0] for seg in segments for p in seg]
        ys = [p[1] for seg in segments for p in seg]
        max_span = max(max(xs) - min(xs), max(ys) - min(ys))

    wall_samples = _extract_wall_thickness_samples(segments, max_span)
    door_radii = [
        float(a["radius"])
        for a in arcs
        if a.get("radius", 0) > 0 and 55.0 <= float(a.get("sweepDeg", 0)) <= 115.0
    ]

    has_wall = len(wall_samples) >= 2
    has_door = len(door_radii) >= 1
    has_span = max_span > 0
    has_declared = declared_unit in UNIT_FACTORS

    candidates: list[dict[str, Any]] = []
    for unit in _UNIT_ORDER:
        scale = float(UNIT_FACTORS[unit])
        w_score, wall_med_m = _range_support(wall_samples, scale, 0.07, 0.38, 0.10, 0.26)
        d_score, door_med_m = _range_support(door_radii, scale, 0.55, 1.25, 0.72, 1.02)
        if has_span:
            span_m = max_span * scale
            if 2.5 <= span_m <= 250.0:
                s_score = 1.0
            elif 1.2 <= span_m <= 600.0:
                s_score = 0.45
            else:
                s_score = 0.0
        else:
            s_score = 0.0
        dec_score = 1.0 if declared_unit == unit else 0.0

        weights: list[tuple[float, float]] = []
        if has_wall:
            weights.append((0.45, w_score))
        if has_door:
            weights.append((0.35, d_score))
        if has_span:
            weights.append((0.10 if (has_wall or has_door) else 0.65, s_score))
        if has_declared:
            weights.append((0.10 if (has_wall or has_door) else 0.35, dec_score))

        total_w = sum(w for w, _ in weights)
        score = sum(w * val for w, val in weights) / total_w if total_w > 0 else 0.0

        basis_parts: list[str] = []
        if wall_med_m is not None:
            basis_parts.append(f"墙厚≈{round(wall_med_m * 1000)}mm")
        if door_med_m is not None:
            basis_parts.append(f"门弧≈{round(door_med_m * 1000)}mm")
        if declared_unit == unit:
            basis_parts.append("DXF 声明单位")
        if has_span and s_score >= 0.9:
            basis_parts.append(f"图幅≈{max_span * scale:.1f}m")

        candidates.append({
            "unit": unit,
            "scaleFactor": UNIT_FACTORS[unit],
            "score": round(score, 3),
            "wallMedianMm": round(wall_med_m * 1000, 1) if wall_med_m is not None else None,
            "doorMedianMm": round(door_med_m * 1000, 1) if door_med_m is not None else None,
            "basis": " · ".join(basis_parts) if basis_parts else "尺度范围匹配",
        })

    candidates.sort(key=lambda c: (-c["score"], _UNIT_ORDER.index(c["unit"])))
    best = candidates[0]
    second_score = candidates[1]["score"] if len(candidates) > 1 else 0.0
    evidence_channels = int(best["wallMedianMm"] is not None) + int(best["doorMedianMm"] is not None) + int(declared_unit == best["unit"])
    high_conf = bool(
        best["score"] >= 0.65
        and (best["score"] - second_score) >= 0.15
        and (evidence_channels >= 2 or (has_wall and len(wall_samples) >= 4 and best["wallMedianMm"] is not None) or (has_door and len(door_radii) >= 2 and best["doorMedianMm"] is not None))
    )

    if best["score"] <= 0.15:
        summary = "未检测到明显墙厚或门弧尺度特征，请手动选择图纸单位或两点校准。"
    else:
        detail = best["basis"]
        summary = f"预判单位 {best['unit']}（{detail}），可直接使用或手动切换单位。"

    return {
        "inferredUnit": best["unit"] if best["score"] > 0.15 else "unknown",
        "suggestedScaleFactor": best["scaleFactor"] if best["score"] > 0.15 else None,
        "confidence": best["score"],
        "highConfidence": high_conf,
        "evidenceSummary": summary,
        "candidates": candidates,
        "wallSampleCount": len(wall_samples),
        "doorArcCount": len(door_radii),
    }


def resolve_geometry_scale(
    calibrated_scale: str | None,
    declared_unit: str | None,
    inference: dict[str, Any] | None,
    unit_override: str | None = None,
) -> dict[str, Any]:
    """Resolve active geometry scale (separate from billing scaleConfirmed)."""
    if unit_override and unit_override != "auto":
        if unit_override not in UNIT_FACTORS:
            raise ValueError(f"不支持的图纸单位覆盖：{unit_override}")
        factor = UNIT_FACTORS[unit_override]
        return {
            "scale": float(factor),
            "scaleFactor": factor,
            "activeUnit": unit_override,
            "provenance": "manual_override",
        }
    if calibrated_scale:
        try:
            val = float(calibrated_scale)
            if val > 0:
                return {
                    "scale": val,
                    "scaleFactor": str(calibrated_scale),
                    "activeUnit": declared_unit if declared_unit in UNIT_FACTORS else (inference or {}).get("inferredUnit", "custom"),
                    "provenance": "calibrated",
                }
        except (TypeError, ValueError):
            pass
    if declared_unit in UNIT_FACTORS:
        factor = UNIT_FACTORS[declared_unit]
        return {
            "scale": float(factor),
            "scaleFactor": factor,
            "activeUnit": declared_unit,
            "provenance": "declared",
        }
    if inference and inference.get("highConfidence") and inference.get("suggestedScaleFactor"):
        factor = str(inference["suggestedScaleFactor"])
        return {
            "scale": float(factor),
            "scaleFactor": factor,
            "activeUnit": str(inference.get("inferredUnit") or "unknown"),
            "provenance": "inferred",
        }
    return {
        "scale": None,
        "scaleFactor": (inference or {}).get("suggestedScaleFactor"),
        "activeUnit": (inference or {}).get("inferredUnit") or "unknown",
        "provenance": "inferred",
    }
