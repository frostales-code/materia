# MATERIA (材研) · Engineering Architecture Decision Records (`DECISIONS.md`)

This document records the non-negotiable architectural decisions behind **MATERIA (材研)** — an architectural material selection, 4-tier price isolation, Hybrid RAG evidence verification, and 60fps spatial costing workbench.

---

## ADR-001: Python `Decimal` Authority + TypeScript `DecimalValue` 60fps Micro-Kernel
- **Status**: Accepted & Verified (`498/498` backend pytest + `fastCalc` high-precision parity tests)
- **Context**: Architectural procurement requires exact carton/MOQ ceiling (`ceil(netArea * (1 + waste) / packSizeM2)`), multi-zone pooled purchasing, and zero floating-point drift (e.g. `1.44 m²/box` boundary rounding). Meanwhile, dragging plan vertices or scaling drawings must stay smooth at 60fps with zero HTTP roundtrips mid-drag.
- **Decision**:
  - Backend (`server/engine.py`, `server/poc_spatial.py`) computes authoritative totals using Python `decimal.Decimal` (`ROUND_HALF_UP`).
  - Frontend (`client/src/spatialCost.ts`) locks per-material constants in memory and runs a pure TypeScript `DecimalValue` + Shoelace micro-kernel (`< 0.1ms/frame`) during live canvas drag, then reconciles once with `/api/poc/studies` on pointer release (`300ms` debounce).
- **Consequences**: Zero floating-point penny drift across Python and TypeScript; unknown quantities or pack sizes stay explicitly `null` (`pack_pending` / `quantity_pending`) and are never coerced to `¥0`.

## ADR-002: Strict 4-Tier Price Isolation & Fail-Closed Eligibility Gates
- **Status**: Accepted & Audited (`P0-03` closed via cross-family audit)
- **Context**: In interior/architectural design, mixing unverified online reference prices or expired quotes into a formal BOQ causes immediate budget failure during tender/procurement.
- **Decision**: Separate every price record into four mutually exclusive tiers:
  1. `formal` — Verifiable project/vendor quote (`CNY`, comparable `m²` unit, matching region, active `quotedOn <= as_of <= validUntil`, `taxMode != excluded`). **Only `formal` enters formal totals.**
  2. `public` — Official list price, wholesale, or government info price (`gov_info`). Displayed for screening, blocked from formal totals (`HAS_PUBLIC_REFERENCE_PRICES`).
  3. `range` — Indicative price band (`priceRangeLow`–`priceRangeHigh`). Never averaged into a point estimate (`HAS_RANGE_ONLY_ITEMS`).
  4. `inquiry` — Unpriced (`unitPrice = null`, `HAS_UNPRICED_ITEMS`).
  - All date checks (`team_library.py`, `manufacturer_search.py`, `rag_index.py`, `guestProvider.ts`) are **fail-closed**: malformed or non-string falsy values (`0`, `False`, `2026-02-30`, `2026/01/31`) reject eligibility instead of acting as open bounds.
- **Consequences**: Formal total is either 100% auditable or explicitly blocked with structured `formalBlockedReasons`.

## ADR-003: Immutable Frozen Client Reports (`contentSha256`) & `FRESH → STALE_FROZEN` Replay
- **Status**: Accepted & Verified (`test_stage23_frozen_reports.py`, `guest-provider.test.mjs`)
- **Context**: Once a material comparison board is presented to a client or tender committee, later edits to the live study or price catalog must never silently rewrite historical deliverables.
- **Decision**:
  - `POST /api/poc/reports` serializes an append-only snapshot hashed with `contentSha256` (`server/report_snapshots.py`).
  - Live study mutations never alter stored reports; reopening an older snapshot compares live revision/assignments against the frozen payload and surfaces `STALE_FROZEN` with explicit `staleReasons`.
- **Consequences**: Full audit trail for client sign-offs and deterministic HTML/CSV export parity.

## ADR-004: Hybrid Material RAG (FTS5 BM25 + Pluggable Embeddings + Series-Coherence Rerank + Standards Graph)
- **Status**: Accepted & Benchmarked (RAG v1 40Q: all metrics `1.0`, `issues=0`; Holdout v2 60Q: `Hit@5=1.0`, `Precision@5=0.964`, `Recall@5=0.99`, `ClaimCitationAlignment=1.0`, `FalsePrice=0`)
- **Context**: Pure vector retrieval misses exact SKU codes (`DP-ZS-6012W`, `1458`) and dimensions (`600×1200`), while pure keyword search fails cross-lingual queries (Chinese↔English/Italian manufacturer brochures) and multi-constraint compliance checks.
- **Decision**:
  - Fuse SQLite FTS5 BM25 + pluggable dense `EmbeddingBackend` (`char-tfidf-svd`, `bilingual-concept-svd`, or OpenAI-compatible HTTP `bge-m3` with automatic offline `LocalSVD` fallback) via Reciprocal Rank Fusion (RRF).
  - Apply deterministic rule verification (`violations()`) and a series-coherence Top-K reranker (`server/rag_engine.py`) to eliminate secondary series drift.
  - Encode cross-jurisdiction building standards in `resources/building-standards-graph.json` (`server/standards_graph.py`) covering `GB 8624`, `EN 13501-1` (preserving smoke suffixes `-S1/-S2/-S3`), `ASTM E84 / UL 723`, and `DIN 51130` vs `ANSI A326.3 DCOF / BS 7976 PTV`. Cross-system standards provide screening guidance only and **always abstain from legal acceptance substitution** (`canSubstituteAcceptance: false`).
- **Consequences**: Sub-20ms median offline query latency (`P50 = 13.5–14.7ms`) with `0.0` false-price rate and verbatim citation verification.

## ADR-005: Local-First DLP Boundary (Zero Private Data to External Models by Default)
- **Status**: Accepted & Audited (`P0-01`, `P0-02`, `Durable-Replay-Expiry` closed)
- **Context**: Design studios upload confidential supplier quote sheets and internal PDF catalogs that must not leak to cloud LLM or embedding APIs without explicit consent.
- **Decision**:
  - External LLM synthesis (`allow_external_llm: bool = False`) and external HTTP embedding fitting (`allow_external_embedding: bool = False`) are **blocked by default** whenever workspace private cards, private PDFs, or formal quotes are present.
  - Durable incremental index deltas (`durable_delta.json`) keep raw un-mutated records on disk for historical `as_of` replay while reconciling in-memory views against the active `as_of` date, scrubbing expired formal amounts from `doc.text` and retaining `isPrivate=True`.
- **Consequences**: Safe local-first operation for commercial design teams; cloud models remain strictly opt-in.

## ADR-006: Zero-Backend Static Guest Demo (`GuestProvider`) with 4-Class Abstention Parity
- **Status**: Accepted & Verified (`992.8 KiB` bundle, `42/42` real SKUs, `161` verified PDF citations, `0` leaks, `38/38` Node tests)
- **Context**: Public B2B trial users and portfolio reviewers should be able to evaluate real 42-SKU 4-tier pricing, frozen report replay, and evidence RAG immediately in a browser on Vercel/Cloudflare Pages/GitHub Pages without running Python locally.
- **Decision**:
  - Build a desensitized static bundle (`scripts/build_guest_demo_bundle.py` → `client/public/data/guest_demo_bundle_v1.json`) containing all 42 Phase-1 real SKUs, a synced `materia-static-rag-slice-v1` inverted index, synonyms, standards graph, and 161 verified PDF citations.
  - `client/src/api.ts` falls back to `GuestProvider` only on static non-JSON HTTP responses (e.g. static HTML 404/405/502) or network failure — **never** swallowing real FastAPI HTTP 409 JSON revision conflicts.
  - `GuestProvider` mirrors server abstention classes (`PRICE_UNVERIFIED_ABSTAIN`, `STANDARD_NON_EQUIVALENT`, `UNIT_MISMATCH_BLOCKED`, `SURFACE_MISMATCH`, `CONSTRAINT_UNMET_ABSTAIN`, `NO_EVIDENCE_MATCH`).
- **Consequences**: Instant public static deployment with verifiable backend parity.

## ADR-007: Canonical Entity & Variant Isolation Across CSV / PDF / Web Ingestion
- **Status**: Accepted & Audited (`server/kb_canonicalizer.py`, `server/team_library.py`)
- **Context**: Merging supplier price sheets with manufacturer PDF brochures risks silently collapsing distinct thicknesses, finishes (`Matte` vs `Polished`), or sizes onto one formal price.
- **Decision**:
  - Canonical keys preserve brand, SKU, finish, thickness/gauge, and normalized dimensions (`kb_canonicalizer.py`).
  - Provisional unknown-dimension matches store `_dimensionSources` so later arrival of a second dimension splits cleanly without leaking the quote onto the sized variant.
  - Per-field PDF citations retain their originating `docId`, `docSha256`, and `brochureTitle` across canonicalization, Guest bundle export, and frozen reports; PDF swatch recrops update only geometry/image fields in-place under `_TEAM_LOCK` without overwriting newer workspace citations.
- **Consequences**: Row-order-independent and batch-boundary-independent entity resolution.

## ADR-008: Cross-Family Adversarial Verification (`Antigravity × OpenAI Codex`)
- **Status**: Accepted (6-round audit trail archived in `verification/codex_m3_m4_audit/`)
- **Context**: Single-model self-review systematically misses correlated edge cases in regex parsing, date boundaries, concurrency, and client/server parity.
- **Decision**: Pair Gemini implementation/orchestration with independent OpenAI Codex (`gpt-6.3-astra`) isolated worktree builds and read-only adversarial reviews until `4/4` P0 blockers and `29/29` P1 defects reach an independent **`SHIP` ✅** sign-off.
- **Consequences**: Surfaced and eliminated real replay privacy leaks, digit-backtracking regex bugs, cross-instance delta clobbering, and subtle EN 13501 smoke-class gaps before open-source release.
