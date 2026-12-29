"""Controlled multimodal AI spatial rendering adapters, post-render verification, and optional floorplan vision hints."""
from __future__ import annotations

import base64
from decimal import Decimal
import io
import json
import os
import re
from typing import Any, Callable

import httpx
import numpy as np
from PIL import Image

from . import ai_policy

GEMINI_ESTIMATED_COST_USD = Decimal("0.059")
OPENAI_ESTIMATED_COST_USD = Decimal("0.109")
VISION_HINTS_ESTIMATED_COST_USD = Decimal("0.005")

DEFAULT_GEMINI_IMAGE_MODELS = (
    "gemini-nano-banana-3",
    "gemini-3.1-flash-image-preview",
    "gemini-2.5-flash-image",
)
DEFAULT_OPENAI_IMAGE_MODEL = "gpt-image-2.6-sunburst"


def build_render_prompt(evidence: dict[str, Any], swatch_labels: list[str]) -> str:
    room_lines = []
    for r in evidence.get("rooms", [])[:8]:
        spec = r.get("floorSpec") or "标准规格"
        line = f"- {r.get('zoneName', '房间')}: 地面 {r.get('floorMaterial', '主材')} ({spec})"
        if r.get("wallMaterial"):
            line += f"; 墙面 {r['wallMaterial']}"
        if r.get("ceilingMaterial"):
            line += f"; 吊顶 {r['ceilingMaterial']}"
        room_lines.append(line)
    swatch_desc = "\n".join(f"- Reference Image {i + 4}: {lbl}" for i, lbl in enumerate(swatch_labels))
    return (
        "Create a photorealistic architectural interior presentation by editing Image 1.\n"
        "Image 1 defines the exact camera position, perspective, room dimensions, wall corners, openings, and tiled material layout.\n"
        "Image 2 defines structural architectural edges. Image 3 provides depth guidance.\n"
        "STRICT GEOMETRY LOCK: Preserve all wall boundaries, ceiling height, door/window openings, floor boundaries, and tile grout lines exactly as shown in Image 1.\n"
        "Do NOT add extra doors, windows, partitions, rooms, furniture, text, dimensions, or watermarks.\n"
        "Apply believable architectural daylight, subtle indirect illumination, realistic matte/gloss material reflections, and contact shadows.\n"
        + ("Assigned Materials:\n" + "\n".join(room_lines) + "\n" if room_lines else "")
        + ("Material Swatch References:\n" + swatch_desc + "\n" if swatch_desc else "")
    )


def _decode_png_rgb(raw: bytes, target_size: tuple[int, int] | None = None) -> np.ndarray:
    im = Image.open(io.BytesIO(raw)).convert("RGB")
    if target_size and im.size != target_size:
        im = im.resize(target_size, Image.Resampling.BILINEAR)
    return np.asarray(im, dtype=np.float32)


def _sobel_magnitude(gray: np.ndarray) -> np.ndarray:
    p = np.pad(gray, ((1, 1), (1, 1)), mode="edge")
    gx = (
        -p[:-2, :-2] + p[:-2, 2:]
        - 2.0 * p[1:-1, :-2] + 2.0 * p[1:-1, 2:]
        - p[2:, :-2] + p[2:, 2:]
    )
    gy = (
        -p[:-2, :-2] - 2.0 * p[:-2, 1:-1] - p[:-2, 2:]
        + p[2:, :-2] + 2.0 * p[2:, 1:-1] + p[2:, 2:]
    )
    return np.hypot(gx, gy)


def validate_rendered_output(
    base_bytes: bytes,
    edges_bytes: bytes,
    surface_ids_bytes: bytes,
    output_bytes: bytes,
) -> dict[str, Any]:
    """Compare AI rendered output against deterministic structural edges & surface ID masks."""
    base_im = Image.open(io.BytesIO(base_bytes)).convert("RGB")
    # Downsample to bounded 512px long edge for fast (<25ms) structural & chromatic verification
    scale = min(1.0, 512.0 / max(1, max(base_im.width, base_im.height)))
    size = (max(32, int(round(base_im.width * scale))), max(32, int(round(base_im.height * scale))))

    base_rgb = _decode_png_rgb(base_bytes, size)
    edge_rgb = _decode_png_rgb(edges_bytes, size)
    sid_rgb = _decode_png_rgb(surface_ids_bytes, size)
    out_rgb = _decode_png_rgb(output_bytes, size)

    # 1. Structural edge recall against dilated output Sobel edges (tolerant of 3px lighting softness)
    ref_edge_gray = edge_rgb.mean(axis=2)
    ref_edges = ref_edge_gray > 40.0
    out_gray = 0.299 * out_rgb[:, :, 0] + 0.587 * out_rgb[:, :, 1] + 0.114 * out_rgb[:, :, 2]
    out_mag = _sobel_magnitude(out_gray)
    mag_thresh = max(18.0, float(np.percentile(out_mag, 72)))
    out_edge_mask = (out_mag >= mag_thresh).astype(np.uint8)
    # Dilate output edges by 5x5 neighborhood via Pillow MaxFilter
    dilated_im = Image.fromarray(out_edge_mask * 255, mode="L").filter(
        __import__("PIL.ImageFilter", fromlist=["MaxFilter"]).MaxFilter(5)
    )
    out_edges_dilated = np.asarray(dilated_im) > 127

    ref_count = int(ref_edges.sum())
    if ref_count > 20:
        edge_overlap = float((ref_edges & out_edges_dilated).sum()) / float(ref_count)
    else:
        # Fallback: compare Sobel edges of base vs output
        base_gray = 0.299 * base_rgb[:, :, 0] + 0.587 * base_rgb[:, :, 1] + 0.114 * base_rgb[:, :, 2]
        base_mag = _sobel_magnitude(base_gray)
        base_edges = base_mag >= max(18.0, float(np.percentile(base_mag, 85)))
        b_cnt = int(base_edges.sum())
        edge_overlap = float((base_edges & out_edges_dilated).sum()) / float(b_cnt) if b_cnt > 20 else 1.0

    # 2. Chromaticity drift inside non-background Surface ID regions (normalized by luminance to allow lighting shifts)
    sid_codes = (
        (sid_rgb[:, :, 0].astype(np.int32) // 16) * 256
        + (sid_rgb[:, :, 1].astype(np.int32) // 16) * 16
        + (sid_rgb[:, :, 2].astype(np.int32) // 16)
    )
    unique_codes, counts = np.unique(sid_codes, return_counts=True)
    region_deltas: list[float] = []
    min_region_px = max(30, int(size[0] * size[1] * 0.01))
    for code, cnt in zip(unique_codes, counts):
        if code == 0 or cnt < min_region_px:
            continue
        mask = sid_codes == code
        b_mean = base_rgb[mask].mean(axis=0)
        o_mean = out_rgb[mask].mean(axis=0)
        # Compare luminance-normalized chromaticity + bounded brightness delta
        b_norm = b_mean / max(15.0, float(b_mean.sum()))
        o_norm = o_mean / max(15.0, float(o_mean.sum()))
        chroma_dist = float(np.linalg.norm(b_norm - o_norm))
        luma_dist = abs(float(b_mean.mean()) - float(o_mean.mean())) / 255.0
        region_deltas.append(chroma_dist * 1.6 + luma_dist * 0.35)

    color_delta = float(np.mean(region_deltas)) if region_deltas else float(np.abs(base_rgb - out_rgb).mean() / 255.0)
    notes: list[str] = []
    passed = True
    if edge_overlap < 0.52:
        passed = False
        notes.append(f"结构边缘吻合度偏低（{edge_overlap:.0%} < 52%），可能存在门窗或墙线偏移。")
    if color_delta > 0.24:
        passed = False
        notes.append(f"表面材质色度偏移较大（{color_delta:.2f} > 0.24），请核对真实样板。")
    if passed:
        notes.append(f"结构边缘吻合度 {edge_overlap:.0%}，材质色度偏移 {color_delta:.2f}，通过基础几何与样板校验。")

    return {
        "verification": "ai_reviewed" if passed else "concept",
        "edgeOverlap": round(edge_overlap, 3),
        "colorDelta": round(color_delta, 3),
        "notes": notes,
    }


def call_gemini_image(
    prompt: str,
    images: list[bytes],
    requested_model: str | None = None,
    on_provider_success: Callable[[str, Decimal], None] | None = None,
) -> tuple[bytes, str, Decimal]:
    ai_policy.require_cloud_ai_allowed("空间效果图生成")
    key = os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY")
    if not key:
        raise RuntimeError("未配置 GEMINI_API_KEY，请使用本地免费三维基准证据卡或配置密钥。")

    env_model = os.getenv("AURORA_GEMINI_IMAGE_MODEL", "").strip()
    candidates = [m for m in (requested_model, env_model, *DEFAULT_GEMINI_IMAGE_MODELS) if m]
    seen: set[str] = set()
    models = [m for m in candidates if not (m in seen or seen.add(m))]

    parts: list[dict[str, Any]] = [{"text": prompt}]
    for raw in images[:10]:
        parts.append({
            "inline_data": {
                "mime_type": "image/png",
                "data": base64.b64encode(raw).decode("ascii"),
            }
        })
    payload = {
        "contents": [{"parts": parts}],
        "generationConfig": {"responseModalities": ["TEXT", "IMAGE"]},
    }

    last_err = ""
    for model in models:
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
        res = httpx.post(url, headers={"x-goog-api-key": key}, json=payload, timeout=90.0)
        if res.status_code == 404:
            last_err = f"Model {model} unavailable (404)"
            continue
        res.raise_for_status()
        data = res.json()
        for cand in data.get("candidates", []):
            for part in cand.get("content", {}).get("parts", []):
                inline = part.get("inlineData") or part.get("inline_data")
                if inline and inline.get("data"):
                    if on_provider_success is not None:
                        on_provider_success(model, GEMINI_ESTIMATED_COST_USD)
                    img_bytes = base64.b64decode(inline["data"])
                    # Re-encode cleanly to PNG
                    im = Image.open(io.BytesIO(img_bytes)).convert("RGB")
                    out = io.BytesIO()
                    im.save(out, format="PNG")
                    return out.getvalue(), model, GEMINI_ESTIMATED_COST_USD
        last_err = f"Model {model} returned no image payload"
    raise RuntimeError(f"Gemini 图像生成未返回有效图片：{last_err}")


def call_openai_image(
    prompt: str,
    images: list[bytes],
    requested_model: str | None = None,
    on_provider_success: Callable[[str, Decimal], None] | None = None,
) -> tuple[bytes, str, Decimal]:
    ai_policy.require_cloud_ai_allowed("空间效果图生成")
    key = os.getenv("OPENAI_API_KEY")
    if not key:
        raise RuntimeError("未配置 OPENAI_API_KEY，请切换 Gemini 或使用本地免费三维基准证据卡。")

    model = requested_model or os.getenv("AURORA_OPENAI_IMAGE_MODEL", DEFAULT_OPENAI_IMAGE_MODEL)
    files = [("image[]", (f"ref-{idx}.png", raw, "image/png")) for idx, raw in enumerate(images[:6])]
    res = httpx.post(
        "https://api.openai.com/v1/images/edits",
        headers={"Authorization": f"Bearer {key}"},
        data={"model": model, "prompt": prompt, "size": "1536x1024"},
        files=files,
        timeout=120.0,
    )
    res.raise_for_status()
    data = res.json()
    first = (data.get("data") or [{}])[0]
    b64 = first.get("b64_json")
    if not b64:
        raise RuntimeError("OpenAI 图像接口未返回 b64_json 数据。")
    if on_provider_success is not None:
        on_provider_success(model, OPENAI_ESTIMATED_COST_USD)
    im = Image.open(io.BytesIO(base64.b64decode(b64))).convert("RGB")
    out = io.BytesIO()
    im.save(out, format="PNG")
    return out.getvalue(), model, OPENAI_ESTIMATED_COST_USD


def extract_vision_hints(image_bytes: bytes, bounds: dict[str, Any]) -> dict[str, Any]:
    """Optional cloud vision helper extracting non-authoritative room names and printed dimension hints."""
    ai_policy.require_cloud_ai_allowed("平面图视觉房名与尺寸辅助识别")
    im = Image.open(io.BytesIO(image_bytes)).convert("RGB")
    im.thumbnail((1536, 1536), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    im.save(buf, format="JPEG", quality=85)
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")

    prompt = (
        "Analyze this architectural floorplan image. Return ONLY valid JSON with keys:\n"
        '{"labels": [{"text": "客厅", "nx": 0.35, "ny": 0.42}], '
        '"dimensions": [{"text": "4200", "unit": "mm", "valueMm": 4200}]}\n'
        "nx and ny are normalized coordinates in [0, 1] from top-left. Include only clearly readable room names and main wall dimensions."
    )

    gemini_key = os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY")
    openai_key = os.getenv("OPENAI_API_KEY")
    raw_text = ""
    provider = ""

    if gemini_key:
        model = os.getenv("AURORA_GEMINI_VISION_MODEL", "gemini-2.5-flash")
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
        res = httpx.post(
            url,
            headers={"x-goog-api-key": gemini_key},
            json={
                "contents": [{"parts": [{"text": prompt}, {"inline_data": {"mime_type": "image/jpeg", "data": b64}}]}],
                "generationConfig": {"responseMimeType": "application/json"},
            },
            timeout=30.0,
        )
        res.raise_for_status()
        parts = res.json().get("candidates", [{}])[0].get("content", {}).get("parts", [])
        raw_text = "".join(p.get("text", "") for p in parts)
        provider = f"gemini:{model}"
    elif openai_key:
        model = os.getenv("AURORA_VISION_MODEL", "gpt-4.1-mini")
        res = httpx.post(
            "https://api.openai.com/v1/chat/completions",
            headers={"Authorization": f"Bearer {openai_key}"},
            json={
                "model": model,
                "response_format": {"type": "json_object"},
                "messages": [{"role": "user", "content": [
                    {"type": "text", "text": prompt},
                    {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{b64}"}},
                ]}],
                "max_tokens": 800,
            },
            timeout=30.0,
        )
        res.raise_for_status()
        raw_text = res.json()["choices"][0]["message"]["content"]
        provider = f"openai:{model}"
    else:
        raise RuntimeError("未配置 GEMINI_API_KEY 或 OPENAI_API_KEY。")

    match = re.search(r"\{.*\}", raw_text, re.S)
    parsed = json.loads(match.group(0) if match else raw_text)
    bw = float(bounds.get("width") or 1.0)
    bh = float(bounds.get("height") or 1.0)
    x0 = float(bounds.get("x_min") or 0.0)
    y0 = float(bounds.get("y_min") or 0.0)
    y_up = bounds.get("coordinate_system") == "source_xy_y_up"

    labels = []
    for item in parsed.get("labels") or []:
        text = str(item.get("text") or "").strip()[:40]
        nx = float(item.get("nx", 0.5))
        ny = float(item.get("ny", 0.5))
        if not text or not (0.0 <= nx <= 1.0 and 0.0 <= ny <= 1.0):
            continue
        sx = x0 + nx * bw
        sy = (y0 + (1.0 - ny) * bh) if y_up else (y0 + ny * bh)
        labels.append({"text": text, "point": [round(sx, 3), round(sy, 3)], "nx": round(nx, 4), "ny": round(ny, 4)})

    dims = []
    for d in parsed.get("dimensions") or []:
        val = d.get("valueMm")
        if val is not None:
            try:
                fval = float(val)
                if 200 <= fval <= 100000:
                    dims.append({"text": str(d.get("text") or val), "unit": str(d.get("unit") or "mm"), "valueMm": fval})
            except (TypeError, ValueError):
                pass

    return {
        "provider": provider,
        "labels": labels[:30],
        "dimensions": dims[:30],
        "authoritative": False,
        "note": "以上房名与尺寸为视觉辅助建议，不直接参与计价，请人工核对。",
    }
