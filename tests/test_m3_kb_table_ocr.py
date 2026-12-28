"""Tests for MIC-229 / KB-3: table-aware cross-page PDF chunking, multi-column unit isolation, and scanned OCR bypass."""
from __future__ import annotations

from pathlib import Path

from server.rag_engine import citation, query_rag
from server.rag_index import get_index, pdf_chunks


def _build_pdf_with_pages(page_lines: list[list[str]]) -> bytes:
    """Build a minimal valid multi-page PDF with Helvetica text streams (empty list -> scanned/image-only page)."""
    objs: list[bytes] = []
    # 1: Catalog, 2: Pages, 3: Font
    objs.append(b"<< /Type /Catalog /Pages 2 0 R >>")
    page_ids = []
    # Reserve slot 2 for Pages
    objs.append(b"")
    objs.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")

    def _pdf_escape(s: str) -> str:
        return s.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")

    for lines in page_lines:
        content_parts = [b"BT /F1 10 Tf 40 760 Td 14 TL"]
        for idx, line in enumerate(lines):
            esc = _pdf_escape(line).encode("latin-1", errors="ignore")
            content_parts.append((b"(" + esc + b") Tj") if idx == 0 else (b" T* (" + esc + b") Tj"))
        content_parts.append(b" ET")
        stream = b"".join(content_parts) if lines else b""
        content_id = len(objs) + 1
        objs.append(f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream")
        page_id = len(objs) + 1
        page_ids.append(page_id)
        objs.append(
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {content_id} 0 R >>".encode()
        )

    kids = " ".join(f"{pid} 0 R" for pid in page_ids)
    objs[1] = f"<< /Type /Pages /Kids [{kids}] /Count {len(page_ids)} >>".encode()

    out = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for idx, body in enumerate(objs, 1):
        offsets.append(len(out))
        out.extend(f"{idx} 0 obj\n".encode() + body + b"\nendobj\n")
    xref_pos = len(out)
    out.extend(f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode())
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode())
    out.extend(f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode())
    return bytes(out)


def test_cross_page_table_header_inheritance_and_scanned_page_bypass(tmp_path):
    pdf_path = tmp_path / "catalog_multipage.pdf"
    pdf_path.write_bytes(
        _build_pdf_with_pages(
            [
                [
                    "MARAZZI TECHNICAL PACKING TABLE",
                    "Code Format Thickness Pcs/Box Sq.m/Box Slip",
                    "R900 60x60cm 9.5mm 3 1.08 R10",
                ],
                [
                    # Continuation page: NO table header repeated!
                    "R901 60x60cm 9.5mm 3 1.08 R11",
                    "R902 30x60cm 9.5mm 6 1.08 R10",
                ],
                [
                    # Page 3: Scanned image-only page (empty text layer)
                ],
            ]
        )
    )

    # 1. Without OCR runner: Page 2 inherits Page 1 header, Page 3 is NOT dropped (flagged scanned_review)
    chunks_no_ocr = list(pdf_chunks(pdf_path))
    p2_chunks = [c for c in chunks_no_ocr if c.page == 2]
    assert len(p2_chunks) == 1
    assert "Code Format Thickness Pcs/Box Sq.m/Box Slip" in p2_chunks[0].header
    assert p2_chunks[0].fields.get("tableHeaderInherited") is True
    assert "R901 60x60cm 9.5mm 3 1.08 R11" in p2_chunks[0].text
    assert p2_chunks[0].start == 1 and p2_chunks[0].end == 2

    p3_chunks = [c for c in chunks_no_ocr if c.page == 3]
    assert len(p3_chunks) == 1
    assert p3_chunks[0].fields["reviewStatus"] == "scanned_review"
    assert p3_chunks[0].fields["priceTier"] == "unpriced"
    assert p3_chunks[0].fields["unitPrice"] is None
    assert citation(p3_chunks[0])["verified"] is False

    # 2. With OCR runner: Page 3 emits ocr_unverified chunk, NEVER auto-promotes formal price
    chunks_ocr = list(
        pdf_chunks(
            pdf_path,
            ocr_runner=lambda path, page_no, page: "R999 Scanned Porcelain 199.00 CNY/m2 R10" if page_no == 3 else "",
        )
    )
    p3_ocr = [c for c in chunks_ocr if c.page == 3]
    assert len(p3_ocr) == 1
    assert p3_ocr[0].fields["reviewStatus"] == "ocr_unverified"
    assert p3_ocr[0].fields["ocrSource"] is True
    assert p3_ocr[0].fields["priceTier"] == "unpriced"
    assert p3_ocr[0].fields["unitPrice"] is None
    assert citation(p3_ocr[0])["verified"] is False

    # Querying formal price against OCR-only overlay MUST abstain!
    idx = get_index(tmp_path / "idx", as_of="2026-12-18")
    res = query_rag("R999 正式报价单价", surface="floor", top_k=5, mode="hybrid", index=idx, overlay=p3_ocr)
    assert res["abstained"] is True


def test_real_gz_gov_info_pdf_isolates_piece_vs_m2_schedule_columns():
    gz_pdf = Path(__file__).resolve().parents[1] / "verification" / "phase1_samples" / "pdfs" / "gz_gov_info_2025_09.pdf"
    docs = list(pdf_chunks(gz_pdf))
    schedule_rows = [d for d in docs if d.fields.get("priceTier") == "gov_info"]
    assert len(schedule_rows) >= 20
    units_found = {d.fields["unit"] for d in schedule_rows}
    assert "piece" in units_found and "m2" in units_found
    assert all(d.fields["unitPrice"] is None for d in schedule_rows)
