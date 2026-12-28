"""Round-2 targeted PDF brochure supplement for ceiling, wall, and wood/vinyl/stone floor gaps."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server.knowledge_base import PDF_KB_PATH
from scripts.build_pdf_knowledge_base import (
    discover_pdf_urls,
    download_and_extract_pdf,
    extract_cards_from_pdf,
)

ROUND2_BATCHES = [
    {
        "id": "ceil-rockfon",
        "surface": "ceiling",
        "prompt": "Search for direct .pdf technical datasheet URLs for Rockfon Blanka, Rockfon Sonar, or Rockfon Koral stone wool acoustic ceiling tiles (rockfon.com or rockfon.co.uk or distributor .pdf).",
    },
    {
        "id": "ceil-ecophon",
        "surface": "ceiling",
        "prompt": "Search for direct .pdf technical datasheet URLs for Saint-Gobain Ecophon Focus, Ecophon Gedina, or Ecophon Solo acoustic ceiling panels (.pdf file).",
    },
    {
        "id": "ceil-troldtekt-knauf",
        "surface": "ceiling",
        "prompt": "Search for direct .pdf technical datasheet URLs for Troldtekt acoustic wood wool ceiling panels OR Knauf Cleaneo Akustik perforated gypsum ceiling (.pdf file).",
    },
    {
        "id": "ceil-armstrong-hunter",
        "surface": "ceiling",
        "prompt": "Search for direct .pdf technical datasheet URLs for Armstrong Ultima / Optima mineral fiber ceiling tiles OR Hunter Douglas linear metal ceiling baffles (.pdf file).",
    },
    {
        "id": "wall-sto-keim",
        "surface": "wall",
        "prompt": "Search for direct .pdf technical datasheet URLs for Sto StoColor interior paint OR KEIM Biosil / Optil mineral silicate wall paint (.pdf file).",
    },
    {
        "id": "wall-fenix-formica",
        "surface": "wall",
        "prompt": "Search for direct .pdf technical datasheet URLs for FENIX NTM laminate OR Formica HPL compact laminate OR Trespa architectural wall panels (.pdf file).",
    },
    {
        "id": "wall-knauf-autex",
        "surface": "wall",
        "prompt": "Search for direct .pdf technical datasheet URLs for Knauf gypsum plasterboard wallboard OR Autex Cube / Frontier acoustic wall panels (.pdf file).",
    },
    {
        "id": "wall-dekton-neolith",
        "surface": "wall",
        "prompt": "Search for direct .pdf technical datasheet URLs for Cosentino Dekton OR Neolith sintered stone architectural slabs (.pdf file).",
    },
    {
        "id": "floor-tarkett-gerflor",
        "surface": "floor",
        "prompt": "Search for direct .pdf technical datasheet URLs for Tarkett iQ Optima / iQ Granit vinyl flooring OR Gerflor Mipolam / Taralay homogeneous flooring (.pdf file).",
    },
    {
        "id": "floor-kahrs-moso",
        "surface": "floor",
        "prompt": "Search for direct .pdf technical datasheet URLs for Kahrs engineered oak parquet flooring OR MOSO Bamboo Purebamboo / Elite flooring (.pdf file).",
    },
]


def main() -> None:
    existing_payload = json.loads(PDF_KB_PATH.read_text(encoding="utf-8")) if PDF_KB_PATH.is_file() else {"items": []}
    existing_items: list[dict] = existing_payload.get("items", [])
    existing_urls = {c.get("brochureUrl") for c in existing_items if c.get("brochureUrl")}
    existing_sigs = {(c["domain"], c["brand"].casefold(), c["name"].casefold()) for c in existing_items}

    print(f"Loaded {len(existing_items)} existing PDF cards ({len(existing_urls)} unique PDFs). Running Round 2 discovery...")
    candidates: list[tuple[str, str]] = []
    with ThreadPoolExecutor(max_workers=5) as pool:
        futs = [pool.submit(discover_pdf_urls, batch) for batch in ROUND2_BATCHES]
        for fut in as_completed(futs):
            candidates.extend(fut.result())

    new_pairs: list[tuple[str, str]] = []
    seen_new: set[str] = set()
    for surf, u in candidates:
        if u not in existing_urls and u not in seen_new:
            seen_new.add(u)
            new_pairs.append((surf, u))

    print(f"\nDownloading & parsing {len(new_pairs)} new candidate PDFs...")
    verified_pdfs: list[dict] = []
    with ThreadPoolExecutor(max_workers=8) as pool:
        futs = [pool.submit(download_and_extract_pdf, surf, u) for surf, u in new_pairs]
        for fut in as_completed(futs):
            res = fut.result()
            if res:
                verified_pdfs.append(res)
                print(f"  [PDF OK] [{res['surface']:7s}] {res['filename'][:46]:46s} | {res['pageCount']:2d}p | {len(res['text']):5d} chars")

    added = 0
    with ThreadPoolExecutor(max_workers=6) as pool:
        futs = [pool.submit(extract_cards_from_pdf, info) for info in verified_pdfs]
        for fut in as_completed(futs):
            for c in fut.result():
                sig = (c["domain"], c["brand"].casefold(), c["name"].casefold())
                if sig not in existing_sigs:
                    existing_sigs.add(sig)
                    existing_items.append(c)
                    added += 1

    existing_items.sort(key=lambda c: ({"floor": 0, "wall": 1, "ceiling": 2}[c["domain"]], c["brand"].casefold(), c["name"].casefold()))
    all_pdf_urls = {c.get("brochureUrl") for c in existing_items if c.get("brochureUrl")}
    payload = {
        "schemaVersion": "verified-pdf-knowledge-v1",
        "source": "Autonomous Official Manufacturer PDF Technical Data Sheets (pdfplumber verbatim verified)",
        "builtAt": date.today().isoformat(),
        "verifiedPdfCount": len(all_pdf_urls),
        "count": len(existing_items),
        "items": existing_items,
    }
    PDF_KB_PATH.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    by_surf = {s: sum(1 for c in existing_items if c["domain"] == s) for s in ("floor", "wall", "ceiling")}
    cited_fire = sum(1 for c in existing_items if c["fireEvidence"] == "cited")
    cited_slip = sum(1 for c in existing_items if c["slipEvidence"] == "cited")
    with_nrc = sum(1 for c in existing_items if c["nrc"] is not None)
    print(f"\nRound 2 added +{added} cards -> Total {len(existing_items)} cards from {len(all_pdf_urls)} unique PDFs")
    print(f"  Surfaces: {by_surf} | Cited fire: {cited_fire} | Cited slip: {cited_slip} | NRC: {with_nrc}")


if __name__ == "__main__":
    main()
