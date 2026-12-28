"""Sync curated architectural finish EPD records from 4 zero-auth EN 15804 nodes (ÖKOBAUDAT + Environdec + IBU + EPD Norway) + verify bSDD URIs."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import date
import json
from pathlib import Path
import re
import sys
from uuid import uuid4

import httpx

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.knowledge_base import (
    BSDD_PROPERTIES,
    EPD_NODES,
    OPEN_KB_PATH,
    _parse_oekobaudat_detail,
    fetch_bsdd_property,
)

# (node_id, surface, query, category_zh, swatch_hex, grain, take)
CURATED_NODE_QUERIES: list[tuple[str, str, str, str, str, str, int]] = [
    # --- Node 1: ÖKOBAUDAT (German Federal EN 15804 benchmark) ---
    ("oekobaudat", "floor", "parquet", "实木复合地板", "#B79672", "wood", 3),
    ("oekobaudat", "floor", "ceramic tile", "陶瓷地砖", "#BEBDB7", "matte", 3),
    ("oekobaudat", "floor", "linoleum", "亚麻油地板", "#9FA49E", "matte", 3),
    ("oekobaudat", "floor", "carpet tile", "商用方块地毯", "#7D838A", "ribbed", 3),
    ("oekobaudat", "floor", "laminate floor", "强化木地板", "#C1A480", "wood", 2),
    ("oekobaudat", "floor", "vinyl floor", "弹性 PVC 地材", "#AEB2B5", "speckle", 2),
    ("oekobaudat", "floor", "rubber floor", "橡胶地材", "#5E6268", "speckle", 2),
    ("oekobaudat", "floor", "terrazzo", "无机水磨石", "#CFCBC2", "speckle", 2),
    ("oekobaudat", "wall", "gypsum plasterboard", "石膏板隔墙面材", "#E9E7E2", "matte", 3),
    ("oekobaudat", "wall", "interior dispersion paint", "内墙乳胶漆", "#F2F0EB", "matte", 3),
    ("oekobaudat", "wall", "silicate paint", "无机硅酸盐涂料", "#E5E2DB", "matte", 2),
    ("oekobaudat", "wall", "HPL", "高压装饰耐火板 HPL", "#B9B3A9", "matte", 3),
    ("oekobaudat", "wall", "clay plaster", "天然黏土艺术抹灰", "#C9B9A6", "matte", 2),
    ("oekobaudat", "ceiling", "mineral ceiling", "矿棉吸声吊顶板", "#ECECE8", "speckle", 3),
    ("oekobaudat", "ceiling", "acoustic ceiling", "声学吊顶系统", "#D8D9D5", "ribbed", 3),
    ("oekobaudat", "ceiling", "wood wool", "木丝吸声吊顶板", "#C8B594", "ribbed", 3),
    # --- Node 2: Environdec (International EPD System - 21,700+ manufacturer EPDs) ---
    ("environdec", "floor", "porcelain tile", "瓷质抛釉砖", "#C7C3BA", "matte", 4),
    ("environdec", "floor", "terrazzo", "水磨石地材", "#D1CCC2", "speckle", 3),
    ("environdec", "floor", "wooden floor", "实木/复合地板", "#B2906C", "wood", 3),
    ("environdec", "floor", "carpet tile", "商用方块地毯", "#78808A", "ribbed", 3),
    ("environdec", "wall", "ceramic wall tile", "陶瓷内墙砖", "#DFDDD7", "gloss", 3),
    ("environdec", "wall", "gypsum board", "石膏板", "#EBE9E4", "matte", 3),
    ("environdec", "wall", "interior paint", "建筑内墙涂料", "#F3F1EC", "matte", 3),
    ("environdec", "ceiling", "acoustic ceiling", "声学吸声吊顶", "#E4E5E2", "speckle", 4),
    ("environdec", "ceiling", "metal ceiling", "金属吊顶板", "#CFD4DA", "matte", 3),
    # --- Node 3: IBU (Institut Bauen und Umwelt - 7,500+ European brand product EPDs) ---
    ("ibu", "floor", "carpet tiles", "品牌方块地毯", "#6F7680", "ribbed", 4),
    ("ibu", "floor", "linoleum", "亚麻弹性地板", "#99A29A", "matte", 3),
    ("ibu", "floor", "laminate", "强化复合地板", "#BA9C78", "wood", 3),
    ("ibu", "wall", "HPL", "耐火饰面板 HPL", "#B5AFA4", "matte", 3),
    ("ibu", "wall", "gypsum", "石膏饰面系统", "#EAE7E0", "matte", 3),
    ("ibu", "ceiling", "mineral", "矿棉声学吊顶", "#E9E9E5", "speckle", 3),
    ("ibu", "ceiling", "acoustic", "吸声吊顶板", "#D4D6D2", "ribbed", 3),
    # --- Node 4: EPD Norway (Nordic architectural finishes - 14,300+ EPDs) ---
    ("epdnorway", "floor", "parquet", "北欧实木地板", "#C4A682", "wood", 3),
    ("epdnorway", "floor", "vinyl", "商用弹性地材", "#A6ACB0", "speckle", 3),
    ("epdnorway", "wall", "wall panel", "装饰护墙板", "#C8B8A2", "wood", 3),
    ("epdnorway", "wall", "paint", "北欧建筑涂料", "#F0EFEA", "matte", 3),
    ("epdnorway", "ceiling", "ceiling", "北欧声学/建筑吊顶", "#E5E6E3", "speckle", 4),
]

_SKIP_RE = re.compile(
    r"adhesive|mortar|cement|screed|level+ing|primer|grout|sealant|bitumen|membrane|profile|substructure|stud|screw|fastener"
    r"|stair|glulam|beam|column|precast\s*concrete|concrete\s*element|ready-?mix|aggregate|window|door|curtain\s*wall"
    r"|roof\s*tile|paving\s*block|kerb|pipe|cable|duct|baltoflake|anti-?corros|marine\s*coat|offshore|heavy[\s-]*duty|工业防腐|铝格栅|永裕|yoyu",
    re.I,
)

# Positive relevance guards checked strictly against ORIGINAL raw EPD name + classification (NEVER self-prepended category_zh!)
_REQUIRED_HINTS: dict[str, str] = {
    "HPL": r"hpl|high[\s-]*pressure|laminate|compact|phenolic",
    "laminate": r"laminate|floor|plank|parquet",
    "laminate floor": r"laminate|floor|plank",
    "terrazzo": r"terrazzo|tile|stone|floor",
    "mineral": r"mineral|wool|fibre|fiber|acoustic|ceiling",
    "mineral ceiling": r"mineral|wool|fibre|fiber|acoustic|ceiling",
    "acoustic": r"acoustic|ceiling|sound|absor|panel|baffle",
    "acoustic ceiling": r"acoustic|ceiling|sound|absor|panel",
    "porcelain tile": r"porcelain|ceramic|tile|slab",
    "ceramic tile": r"ceramic|porcelain|tile",
    "ceramic wall tile": r"ceramic|porcelain|tile",
    "paint": r"interior|wall|dispersion|latex|emulsion|silicate|indoor|acrylic|ceiling\s*paint|lady|sense|jotaplast",
    "interior paint": r"interior|wall|dispersion|latex|emulsion|silicate|indoor",
    "interior dispersion paint": r"interior|wall|dispersion|latex|emulsion|indoor",
}

# Category exclusion rules so e.g. plasterboard never enters HPL and metal ceiling never enters mineral-wool ceiling
_CATEGORY_EXCLUDE: dict[str, str] = {
    "HPL": r"plasterboard|gypsum|gips|drywall",
    "mineral": r"\bmetal\b|steel|alumin",
    "mineral ceiling": r"\bmetal\b|steel|alumin",
}


def main() -> None:
    items: list[dict] = []
    seen_uuids: set[str] = set()
    seen_sigs: set[str] = set()

    print("1. Verifying bSDD canonical property URIs...")
    verified_bsdd: dict[str, dict] = {}
    for key in BSDD_PROPERTIES:
        info = fetch_bsdd_property(key)
        if info:
            verified_bsdd[key] = info
            print(f"   [OK] bSDD {key}: {info['name']}")

    print("2. Pulling verified m² EN 15804 architectural finishes concurrently from 4 open EPD nodes...", flush=True)

    def _sync_node(node_id: str) -> tuple[str, list[dict], dict[str, object]]:
        cfg = EPD_NODES[node_id]
        api_url = cfg["api"]
        node_queries = [q for q in CURATED_NODE_QUERIES if q[0] == node_id]
        local_items: list[dict] = []
        local_uuids: set[str] = set()
        local_sigs: set[str] = set()
        stats: dict[str, object] = {
            "queries": len(node_queries),
            "listHits": 0,
            "listErrors": 0,
            "detailErrors": 0,
            "rejectedUnit": 0,
            "rejectedFilter": 0,
            "accepted": 0,
            "lastError": None,
        }
        try:
            with httpx.Client(timeout=10.0, follow_redirects=True) as cli:
                for _, surface, query, cat_zh, hex_color, grain, take in node_queries:
                    params: dict[str, str | int] = {"search": "true", "name": query, "format": "json", "pageSize": take * 3}
                    if node_id == "oekobaudat":
                        params["lang"] = "en"
                    try:
                        res = cli.get(api_url, params=params)
                        res.raise_for_status()
                        rows = (res.json() or {}).get("data") or []
                        stats["listHits"] = int(stats["listHits"]) + len(rows)
                    except Exception as exc:
                        stats["listErrors"] = int(stats["listErrors"]) + 1
                        stats["lastError"] = f"{type(exc).__name__}: {str(exc)[:120]}"
                        print(f"   [WARN] node={node_id} query={query}: {exc}", flush=True)
                        continue
                    added = 0
                    for row in rows[: take * 3]:
                        if added >= take:
                            break
                        if not isinstance(row, dict):
                            continue
                        uuid = row.get("uuid")
                        if not uuid or uuid in local_uuids:
                            continue
                        raw_name = str(row.get("name") or "")
                        if not raw_name or _SKIP_RE.search(raw_name):
                            stats["rejectedFilter"] = int(stats["rejectedFilter"]) + 1
                            continue
                        det_params = {"format": "json", "view": "extended"}
                        if node_id == "oekobaudat":
                            det_params["lang"] = "en"
                        try:
                            det = cli.get(f"{api_url}/{uuid}", params=det_params).raise_for_status().json()
                        except Exception as exc:
                            stats["detailErrors"] = int(stats["detailErrors"]) + 1
                            stats["lastError"] = f"detail {type(exc).__name__}"
                            continue
                        if not isinstance(det, dict):
                            continue
                        try:
                            card = _parse_oekobaudat_detail(
                                det,
                                uuid=uuid,
                                surface=surface,
                                category_zh=cat_zh,
                                swatch_hex=hex_color,
                                grain=grain,
                                owner_fallback=str(row.get("owner") or ""),
                                node_id=node_id,
                            )
                        except Exception as exc:
                            stats["detailErrors"] = int(stats["detailErrors"]) + 1
                            stats["lastError"] = f"parse {type(exc).__name__}"
                            continue
                        if not card:
                            continue
                        if card.get("epdUnit") != "m²":
                            stats["rejectedUnit"] = int(stats["rejectedUnit"]) + 1
                            continue
                        # Validate strictly against raw EPD name + classification (NEVER self-prepended cat_zh!)
                        orig_hay = f"{raw_name} {card.get('materialComposition', '')}"
                        req_pat = _REQUIRED_HINTS.get(query)
                        exc_pat = _CATEGORY_EXCLUDE.get(query)
                        if (req_pat and not re.search(req_pat, orig_hay, re.I)) or (exc_pat and re.search(exc_pat, orig_hay, re.I)) or _SKIP_RE.search(orig_hay):
                            stats["rejectedFilter"] = int(stats["rejectedFilter"]) + 1
                            continue
                        if card.get("epdGwpA1A3") is None and card.get("thickness") == "待补充":
                            stats["rejectedFilter"] = int(stats["rejectedFilter"]) + 1
                            continue
                        sig = f"{surface}|{card['brand'].casefold()}|{card['name'].casefold()}"
                        if sig in local_sigs:
                            continue
                        local_uuids.add(uuid)
                        local_sigs.add(sig)
                        local_items.append(card)
                        added += 1
                    print(f"   [{node_id:10s}][{surface:7s}] {query:25s} -> +{added}", flush=True)
        except Exception as exc:
            stats["lastError"] = f"node {type(exc).__name__}: {str(exc)[:120]}"
        stats["accepted"] = len(local_items)
        return node_id, local_items, stats

    node_diagnostics: dict[str, dict[str, object]] = {}
    pool = ThreadPoolExecutor(max_workers=4)
    try:
        from concurrent.futures import wait as cf_wait
        futs = [pool.submit(_sync_node, nid) for nid in ("oekobaudat", "environdec", "ibu", "epdnorway")]
        done, pending = cf_wait(futs, timeout=90.0)
        for fut in pending:
            fut.cancel()
        for fut in futs:
            if fut not in done:
                continue
            try:
                nid, batch, nstat = fut.result(timeout=0)
            except Exception:
                continue
            node_diagnostics[nid] = nstat
            for card in batch:
                uid = card.get("epdUuid") or card["id"]
                sig = f"{card['domain']}|{card['brand'].casefold()}|{card['name'].casefold()}"
                if uid not in seen_uuids and sig not in seen_sigs:
                    seen_uuids.add(uid)
                    seen_sigs.add(sig)
                    items.append(card)
    finally:
        pool.shutdown(wait=False, cancel_futures=True)

    by_node: dict[str, int] = {nid: 0 for nid in ("oekobaudat", "environdec", "ibu", "epdnorway")}
    for it in items:
        n = str(it.get("epdNode") or "oekobaudat")
        by_node[n] = by_node.get(n, 0) + 1

    prev_count = 0
    if OPEN_KB_PATH.is_file():
        try:
            prev_count = len(json.loads(OPEN_KB_PATH.read_text(encoding="utf-8")).get("items") or [])
        except Exception:
            prev_count = 0
    if len(items) < 25 or (prev_count >= 30 and len(items) < int(prev_count * 0.7)):
        raise RuntimeError(f"Synced only {len(items)} valid m² finish EPD cards (prev={prev_count}); refusing to overwrite snapshot.")

    payload = {
        "schemaVersion": "open-knowledge-epd-4nodes-v3",
        "source": "4-Node EN 15804 Open EPD Federation (ÖKOBAUDAT + Environdec + IBU + EPD Norway) + buildingSMART bSDD",
        "syncedAt": date.today().isoformat(),
        "byNode": by_node,
        "nodeDiagnostics": node_diagnostics,
        "bsddVerified": verified_bsdd,
        "count": len(items),
        "items": items,
    }
    OPEN_KB_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = OPEN_KB_PATH.parent / f".{OPEN_KB_PATH.name}.{uuid4().hex[:8]}.tmp"
    try:
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(OPEN_KB_PATH)
    finally:
        tmp.unlink(missing_ok=True)
    print(f"\nSaved {len(items)} verified 4-node EN 15804 EPD finish cards ({by_node}) -> {OPEN_KB_PATH}")


if __name__ == "__main__":
    main()
