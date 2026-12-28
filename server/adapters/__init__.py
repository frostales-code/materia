"""External & local real-material ingestion adapters for MATERIA Phase 1+."""

from .pdf_llm_extractor import (
    MODEL_PRICING_USD_PER_1M,
    extract_pdf_skus_with_llm,
    find_matching_pdf_pages,
    verify_citation_against_page,
)
from .merchant_adapter import (
    ingest_merchant_csv_bytes,
    ingest_public_url_with_telemetry,
    parse_tier_spec,
)

__all__ = [
    "MODEL_PRICING_USD_PER_1M",
    "extract_pdf_skus_with_llm",
    "find_matching_pdf_pages",
    "verify_citation_against_page",
    "ingest_merchant_csv_bytes",
    "ingest_public_url_with_telemetry",
    "parse_tier_spec",
]
