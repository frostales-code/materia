"""Zero-cost, zero-API-key CC0 PBR architectural texture sync from ambientCG Public JSON API.

Stores curated CC0 1.0 architectural material texture previews into resources/free-pbr-textures-v1.json
for honest generic material texture reference & 3D swatch visualization (never misrepresented as brand SKU scans).
"""
from __future__ import annotations

from datetime import date
import json
from pathlib import Path
import sys
from typing import Any
from uuid import uuid4

import httpx

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.knowledge_base import FREE_TEXTURES_PATH

AMBIENTCG_API = "https://ambientcg.com/api/v2/full_json"

# (surface, query, category_zh, take)
TEXTURE_QUERIES: list[tuple[str, str, str, int]] = [
    ("floor", "terrazzo", "水磨石质感", 5),
    ("floor", "tiles", "瓷砖质感", 6),
    ("floor", "wood floor", "木地板质感", 6),
    ("floor", "marble", "石材质感", 5),
    ("wall", "concrete", "混凝土/微水泥质感", 5),
    ("wall", "plaster", "涂料/抹灰质感", 5),
    ("wall", "wood", "木饰面质感", 5),
    ("wall", "fabric", "织物/墙布质感", 4),
    ("ceiling", "metal", "金属质感", 5),
    ("ceiling", "acoustic", "吸声面层质感", 4),
]


def main() -> None:
    items: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    headers = {"User-Agent": "AuroraMaterialPOC/1.0 (+https://localhost)"}
    print("Syncing curated CC0 architectural PBR textures from ambientCG (0 cost, 0 key)...")
    with httpx.Client(timeout=18.0, follow_redirects=True, headers=headers) as cli:
        for surface, query, cat_zh, take in TEXTURE_QUERIES:
            try:
                r = cli.get(
                    AMBIENTCG_API,
                    params={"type": "Material", "q": query, "include": "imageData,tagData", "limit": take * 2},
                )
                r.raise_for_status()
                assets = (r.json() or {}).get("foundAssets") or []
            except Exception as exc:
                print(f"   [WARN] q={query}: {exc}")
                continue
            added = 0
            for a in assets:
                if added >= take:
                    break
                aid = str(a.get("assetId") or "").strip()
                if not aid or aid in seen_ids:
                    continue
                previews = a.get("previewImage") or {}
                thumb = previews.get("512-JPG-FFFFFF") or previews.get("256-JPG-FFFFFF") or previews.get("256-PNG")
                source_url = a.get("shortLink") or f"https://ambientcg.com/a/{aid}"
                if not thumb:
                    continue
                seen_ids.add(aid)
                items.append({
                    "id": f"cc0-acg-{aid.lower()}",
                    "assetId": aid,
                    "name": f"{cat_zh} · {aid}",
                    "surface": surface,
                    "categoryZh": cat_zh,
                    "tags": (a.get("tags") or [])[:8],
                    "previewUrl": thumb,
                    "sourceUrl": source_url,
                    "license": "CC0 1.0 Public Domain (ambientCG)",
                    "provider": "ambientCG",
                    "note": "通用 CC0 PBR 材质质感参考（非特定品牌实物扫描）",
                })
                added += 1
            print(f"   [{surface:7s}] {query:12s} -> +{added} (total {len(items)})")

    by_surface = {"floor": 0, "wall": 0, "ceiling": 0}
    for it in items:
        by_surface[it["surface"]] = by_surface.get(it["surface"], 0) + 1

    if len(items) < 20:
        raise RuntimeError(f"Synced only {len(items)} CC0 textures; refusing to overwrite snapshot.")

    payload = {
        "schemaVersion": "free-pbr-textures-v2",
        "source": "ambientCG Public CC0 1.0 Material Library",
        "syncedAt": date.today().isoformat(),
        "bySurface": by_surface,
        "count": len(items),
        "items": items,
    }
    FREE_TEXTURES_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = FREE_TEXTURES_PATH.parent / f".{FREE_TEXTURES_PATH.name}.{uuid4().hex[:8]}.tmp"
    try:
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(FREE_TEXTURES_PATH)
    finally:
        tmp.unlink(missing_ok=True)
    print(f"\nSaved {len(items)} CC0 PBR texture previews ({by_surface}) -> {FREE_TEXTURES_PATH}")


if __name__ == "__main__":
    main()
