"""Zero-cost parser for official Guangzhou Municipal Construction Cost Info Price PDF (穗建造价〔2025〕131号).

Fixes dual-column left/right independent cell inheritance (pages 19-20) and keeps generic building glass
out of `wall` (tagged `general`) so interior finishes have zero column-shift or surface pollution.
"""
from __future__ import annotations

from datetime import date
import io
import json
from pathlib import Path
import re
import sys
from typing import Any
from uuid import uuid4

import httpx
import pdfplumber

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.knowledge_base import GOV_INFO_KB_PATH

GZ_PDF_URL = "https://zfcj.gz.gov.cn/attachment/7/7915/7915462/10497230.pdf"
GZ_ISSUE = "2025-09"
GZ_DOC_NO = "穗建造价〔2025〕131 号"
GZ_TAX_NOTE = "税前综合价格（不含销项税，含税前原价、运杂费、运输损耗费及采购保管费）"
GZ_GLASS_FOOTNOTE = "钢化玻璃版面L＞3600mm的价格另计；所有玻璃均不含钻孔、开槽等特殊加工费用"


def _classify_surface(code: str, name: str, context: str, pno: int) -> str:
    hay = f"{name} {context}"
    if pno == 20 or code.startswith(("0601", "0605", "0609", "0611", "0621")):
        return "general"  # Generic architectural glass (curtain wall / partition / window) — do NOT dump into wall
    if any(k in hay for k in ("扣板", "条扣", "顶棚", "吊顶", "铝单板", "矿棉")):
        return "ceiling"
    if any(k in hay for k in ("PVC地板", "地板", "地砖", "地面系统")):
        return "floor"
    if any(k in hay for k in ("墙面板", "墙面系统", "隔墙", "硅酸钙", "踢脚线")):
        return "wall"
    return "general"


def _clean_cell(val: Any) -> str:
    s = re.sub(r"\s+", " ", str(val or "")).strip()
    # Collapse PDF line-wrap spaces between CJK characters (e.g. "装配式隔 墙系统" -> "装配式隔墙系统", "钢化Low-E中 空玻璃" -> "钢化Low-E中空玻璃")
    return re.sub(r"(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])", "", s)


def _name_from_code_and_cell(code: str, raw_name: str, fallback: str, pno: int) -> str:
    # Authoritative fallback per Guangzhou 18-digit municipal code prefixes ONLY when merged-cell fallback is absent or cross-family!
    if raw_name and not re.match(r"^(?:厚度|\d)", raw_name):
        return raw_name
    if pno == 19:
        if code.startswith("09050287001"):
            return fallback if (fallback and "扣板" in fallback and "条扣" not in fallback) else "铝扣板(含配套龙骨)"
        if code.startswith("09050287022") or code.startswith("0905028702"):
            return fallback if (fallback and "条扣" in fallback) else "铝条扣板(含配套龙骨)"
        if code.startswith("09050287"):
            return fallback or "铝扣板(含配套龙骨)"
        if code.startswith(("09050288", "09050289", "09050290")):
            return fallback or "氟碳铝单板"
    if pno == 20:
        if code.startswith("0601"):
            return fallback if (fallback and "平板" in fallback) else "平板玻璃"
        if code.startswith("0605"):
            return fallback if (fallback and "钢化" in fallback and "中空" not in fallback and "镀膜" not in fallback) else "钢化玻璃"
        if code.startswith("0621"):
            return fallback if (fallback and "镀膜" in fallback) else "钢化镀膜玻璃"
        if code.startswith("0609"):
            return fallback if (fallback and "夹层" in fallback) else "夹层玻璃"
        if code.startswith("0611"):
            return fallback if (fallback and "中空" in fallback) else "中空玻璃"
    return fallback


def parse_gz_pdf(raw: bytes) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    seen_keys: set[tuple[str, str, float]] = set()
    with pdfplumber.open(io.BytesIO(raw)) as pdf:
        for pno in (17, 18, 19, 20):
            if pno > len(pdf.pages):
                continue
            page = pdf.pages[pno - 1]
            tables = page.extract_tables() or []
            for tbl in tables:
                # Track merged name cells INDEPENDENTLY per column side (0 = left/single, 1 = right)
                col_names: dict[int, str] = {0: "", 1: ""}
                section_hint = ""
                for row in tbl:
                    cells = [_clean_cell(c) for c in row]
                    joined = " ".join(c for c in cells if c)
                    if not joined:
                        continue
                    if "铝扣板" in joined and not re.search(r"\d{18}", joined):
                        section_hint = "铝扣板"
                        col_names = {0: "", 1: ""}
                    elif "铝单板" in joined and not re.search(r"\d{18}", joined):
                        section_hint = "铝单板"
                        col_names = {0: "", 1: ""}
                    elif "玻璃" in joined and not re.search(r"\d{18}", joined):
                        section_hint = "建筑玻璃"
                        col_names = {0: "", 1: ""}

                    code_indices = [idx for idx, c in enumerate(cells) if re.fullmatch(r"\d{18}", c)]
                    if not code_indices:
                        continue

                    for side_idx, ci in enumerate(code_indices):
                        # Determine true visual side (left vs right half) when table has >= 8 columns
                        is_two_col = len(cells) >= 8
                        col_slot = (1 if ci >= len(cells) // 2 else 0) if is_two_col else 0
                        end_i = code_indices[side_idx + 1] if side_idx + 1 < len(code_indices) else len(cells)
                        chunk = cells[ci:end_i]
                        code = chunk[0]
                        unit_idx = next((idx for idx, v in enumerate(chunk) if v in ("㎡", "m²", "m2")), None)
                        if unit_idx is None or unit_idx + 1 >= len(chunk):
                            continue
                        price_raw = chunk[unit_idx + 1].replace(",", "")
                        try:
                            price = float(price_raw)
                        except ValueError:
                            continue
                        if not (1.0 <= price <= 10000.0):
                            continue

                        mid_cells = [
                            v for v in chunk[1:unit_idx]
                            if v and v not in ("装配式地面系统", "装配式墙面系统", "装配式隔墙系统", "装配式", "地面系统", "墙面系统", "面系统")
                        ]
                        raw_name = ""
                        spec = ""
                        if len(mid_cells) >= 2:
                            if not re.match(r"^(?:厚度|\d)", mid_cells[0]):
                                raw_name = mid_cells[0]
                                spec = " · ".join(mid_cells[1:])
                            else:
                                spec = " · ".join(mid_cells)
                        elif len(mid_cells) == 1:
                            spec = mid_cells[0]

                        mat_name = _name_from_code_and_cell(code, raw_name, col_names[col_slot] or section_hint, pno)
                        if mat_name:
                            col_names[col_slot] = mat_name

                        # Skip exterior aluminum windows/doors on upper half of page 19
                        if any(k in f"{mat_name} {spec}" for k in ("平开窗", "推拉窗", "平开门", "推拉门", "地弹门", "固定窗", "百页窗")):
                            continue

                        note = chunk[unit_idx + 2] if (not is_two_col and unit_idx + 2 < len(chunk)) else ""
                        if pno == 20:
                            note = f"{note} · {GZ_GLASS_FOOTNOTE}".strip(" ·") if note else GZ_GLASS_FOOTNOTE
                        dedup_key = (code, spec, round(price, 2))
                        if dedup_key in seen_keys:
                            continue
                        seen_keys.add(dedup_key)

                        surface = _classify_surface(code, mat_name, f"{section_hint} {spec}", pno)
                        records.append({
                            "id": f"gz-{pno}-{code[-8:]}-{len(records)+1}",
                            "code": code,
                            "name": mat_name or "建筑饰面材料",
                            "spec": spec,
                            "surface": surface,
                            "unit": "m2",
                            "price": round(price, 2),
                            "currency": "CNY",
                            "priceKind": "gov_info",
                            "region": "广州",
                            "quotedOn": GZ_ISSUE,
                            "taxMode": "excluded",
                            "docNo": GZ_DOC_NO,
                            "page": pno,
                            "sourceLabel": f"广州市建设工程造价管理站 · {GZ_ISSUE} 信息价 p.{pno}",
                            "sourceUrl": GZ_PDF_URL,
                            "note": (note[:120] + " · " if note else "") + GZ_TAX_NOTE,
                        })
    return records


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.{uuid4().hex[:8]}.tmp"
    try:
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)


def main() -> None:
    print(f"Downloading Guangzhou official construction info-price PDF ({GZ_DOC_NO})...")
    headers = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"}
    with httpx.Client(follow_redirects=True, timeout=25.0, headers=headers) as cli:
        r = cli.get(GZ_PDF_URL)
        r.raise_for_status()
        items = parse_gz_pdf(r.content)

    if len(items) < 20:
        raise RuntimeError(f"Parsed only {len(items)} rows from Guangzhou PDF; refusing to overwrite existing snapshot.")

    by_surface = {"floor": 0, "wall": 0, "ceiling": 0, "general": 0}
    for it in items:
        by_surface[it["surface"]] = by_surface.get(it["surface"], 0) + 1

    payload = {
        "schemaVersion": "gov-info-prices-gz-v2",
        "source": f"广州市建设工程造价管理站 ({GZ_DOC_NO} · {GZ_ISSUE})",
        "sourceUrl": GZ_PDF_URL,
        "region": "广州",
        "issue": GZ_ISSUE,
        "taxMode": "excluded",
        "taxNote": GZ_TAX_NOTE,
        "syncedAt": date.today().isoformat(),
        "bySurface": by_surface,
        "count": len(items),
        "items": items,
    }
    _atomic_write_json(GOV_INFO_KB_PATH, payload)
    print(f"Saved {len(items)} Guangzhou pre-tax interior finish info prices ({by_surface}) -> {GOV_INFO_KB_PATH}")


if __name__ == "__main__":
    main()
