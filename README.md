# MATERIA (材研) · Architectural Material Knowledge Base, Hybrid RAG & Real-Time Spatial Costing Workbench

**MATERIA (材研)** is a local-first architectural material selection, evidence verification, and real-time spatial costing workbench built for interior/architectural designers and studio procurement teams.

It unifies **4-tier price isolation**, **Python `Decimal` ↔ TypeScript 60fps costing parity**, **immutable frozen client reports (`contentSha256`)**, **Hybrid Material RAG with cross-standard building-code guardrails**, and a **zero-backend Static Guest Demo** that runs directly in any modern browser.

---

## Core Capabilities

1. **60fps Real-Time Spatial Costing (`Decimal` Parity)**
   - Drag room polygon vertices or adjust drawing scale at 60fps via an in-memory TypeScript `DecimalValue` + Shoelace micro-kernel (`< 0.1ms/frame`, zero HTTP requests mid-drag), reconciling with the authoritative Python `Decimal` backend (`/api/poc/studies`) after a `300ms` debounce.
   - Whole-carton ceiling (`ceil(netArea * (1 + waste) / packSizeM2)`), MOQ enforcement, multi-zone pooled procurement, and honest `null` handling for unknown pack sizes or unpriced materials (unknowns are never silently coerced to `¥0`).
2. **Strict 4-Tier Price Isolation (`formal` / `public` / `range` / `inquiry`)**
   - Only active, region-matched, `CNY` comparable `m²` project quotes (`formal`) enter formal BOQ totals.
   - Public list / government info prices (`public`), indicative bands (`range`), and unpriced SKUs (`inquiry`) stay strictly isolated with explicit `formalBlockedReasons`.
   - Fail-closed date validation rejects malformed or falsy dates (`0`, `False`, `2026-02-30`, `2026/01/31`) across backend ingestion, costing, RAG, and Guest mode.
3. **Hybrid Material RAG + Building Standards Graph + Local-First DLP**
   - Combines SQLite FTS5 BM25 + pluggable `EmbeddingBackend` (`char-tfidf-svd`, `bilingual-concept-svd`, or HTTP `bge-m3` with automatic offline `LocalSVD` fallback) + RRF + Series-Coherence Top-K Reranker.
   - Encodes cross-jurisdiction building standards (`GB 8624`, `EN 13501-1` with `-S1/-S2/-S3` smoke classes, `ASTM E84 / UL 723`, `DIN 51130` vs `ANSI A326.3 DCOF / BS 7976 PTV`) — providing screening guidance while **always refusing illegal cross-standard acceptance substitution**.
   - **DLP by default**: private workspace PDFs and formal quotes are blocked from external LLM synthesis (`allow_external_llm=False`) and external HTTP embedding calls.
4. **Immutable Frozen Reports (`FRESH → STALE_FROZEN`) & Inspectability Drawer**
   - Freeze 1–3 explicit comparison candidates into an append-only `contentSha256`-hashed client board (HTML / CSV export). Later edits to live drawings or materials flip the historical snapshot badge from `FRESH` to `STALE_FROZEN` without rewriting historical numbers.
5. **Zero-Backend Static Guest Demo + Privacy-First PostHog Funnel**
   - Ships a desensitized `992.8 KiB` static bundle (`client/public/data/guest_demo_bundle_v1.json`) with **42 real tile/stone SKUs** and **161 verified PDF citations**, plus an opt-in, allowlist-sanitized 6-step B2B trial funnel (`demo_opened → study_ready → material_selected → comparison_completed → evidence_opened → report_exported`).

---

## System Architecture

```mermaid
flowchart TD
    User["Designer / Reviewer"] --> UI["React 19 + Vite Edition B (60fps Spatial Glass Table)"]
    UI --> API["Transport Router (client/src/api.ts)"]
    API -->|"Local Server (127.0.0.1:8767)"| Backend["FastAPI + Decimal Engine + Hybrid RAG + SQLite"]
    API -->|"Static Deploy Fallback (Zero Backend)"| Guest["GuestProvider + 42-SKU Static RAG Bundle"]
    UI --> Funnel["Privacy-First Telemetry (Air-Gapped When VITE_POSTHOG_KEY Unset)"]
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for detailed Mermaid diagrams (Hybrid RAG + DLP flow, Frozen Report replay sequence, PostHog funnel) and [DECISIONS.md](DECISIONS.md) for Architecture Decision Records (ADR-001 through ADR-008).

---

## Verified Benchmarks (`measured`)

| Gate / Benchmark | Measured Result | Evidence |
|---|---|---|
| Backend Automated Suite (`pytest`) | **504 passed, 0 failed** (full standalone CI run in clean exported snapshot) | `verification/m5_logs/GOAL_clean_export_full_pytest.log`, `verification/m5_logs/MIC-234_hygiene_pytest.log` |
| Frontend Build & All Node Contract Tests | **`tsc -b = 0`, `vite build = 0`, `38/38` Node tests passed (9/9 suites)** | `client/tests/*.test.mjs` |
| RAG v1 Benchmark (40Q, M3 Hybrid) | **`Hit@5 / Recall@5 / MRR@5 / NDCG@5 / PDF@5 / Compliance@5 / F1 / Grounding = 1.0`**, `79/79` verified, `FalsePrice = 0.0`, **`issues = 0`**, `P50 = 13.50 ms` | `verification/codex_m3_m4_audit/post_fix_final_rag_v1_v2.log` |
| RAG Holdout v2 Benchmark (60Q) | **`Hit@5 = 1.0`, `Precision@5 = 0.964`, `Recall@5 = 0.99`, `ClaimCitationAlignment = 1.0`, `FalsePrice = 0`**, `Abstention TP=10 / FP=0 / FN=0`, `P50 = 14.74 ms` | `verification/codex_m3_m4_audit/post_fix_final_rag_v1_v2.log` |
| Static Guest Demo Bundle | **`992.8 KiB`**, **`42/42` real SKUs**, `161` verified PDF citations, **`0` local/PII leaks** | `scripts/build_guest_demo_bundle.py` |
| Cross-Family Adversarial Audit | **`4/4` P0 & `29/29` P1 closed — Codex (`gpt-6.3-astra`) Verdict: `SHIP` ✅** | `verification/codex_m3_m4_audit/AUDIT_CLOSURE_REPORT.md` |

---

## Quickstart

### 1. Local Studio Workbench (Windows PowerShell)
```powershell
# Run backend + prebuilt Edition B UI on http://127.0.0.1:8767/#poc
.\.venv\Scripts\python.exe scripts\start.py

# Legacy P1 workbench entry (optional)
.\.venv\Scripts\python.exe scripts\start.py --port 8765 --entry workbench
```

### 2. Local Studio Workbench (macOS / Linux)
```bash
python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt
npm --prefix client ci && npm --prefix client run build
.venv/bin/python scripts/start.py
```

### 3. Zero-Backend Static Guest Deployment (Vercel / Cloudflare Pages / GitHub Pages)
```bash
# Regenerate desensitized 42-SKU static bundle (optional)
python scripts/build_guest_demo_bundle.py

# Build static assets (client/dist/)
npm --prefix client ci
npm --prefix client run build
```
To enable the privacy-first B2B trial funnel on a public deployment, set `VITE_POSTHOG_KEY` (and optionally `VITE_POSTHOG_HOST`) at build time. See [.env.example](.env.example). When `VITE_POSTHOG_KEY` is unset, zero external telemetry requests are made.

### 4. Verification & Open-Source Hygiene Checks
```powershell
# Isolated backend regression suite (Windows PowerShell)
$env:MATERIAL_ALPHA_DATA_DIR = "$env:TEMP\materia-test"
.\.venv\Scripts\python.exe -m pytest -q

# Frontend typecheck, build, and all Node contract + telemetry tests
npm --prefix client run build
node --test client/tests/*.test.mjs

# Desensitization & release hygiene check (and optional clean public snapshot export)
.\.venv\Scripts\python.exe scripts\check_open_source_hygiene.py
```

---

## Scope & Honest Boundaries

| Area | Current Capability & Explicit Limits |
|---|---|
| Deployment | Local single-user studio server (`127.0.0.1`) + zero-backend public Static Guest Demo; multi-tenant auth/RBAC is out of scope for this release. |
| Costing | Exact `Decimal` carton/MOQ/shared-group calculation; unknown net area, pack size, tax, or freight stay `null` rather than `¥0`. |
| Compliance | Building standards graph supports cross-system screening and explicit abstention; never substitutes for CMA/CNAS local lab acceptance reports. |
| CAD / PDF | 2D PDF & DXF baseplan previews with manual scale & polygon confirmation; native `.dwg` files are preserved and explicitly rejected pending DXF export. |
| Telemetry | Allowlist-only PostHog funnel (`$process_person_profile: false`), respects `DoNotTrack` & `localStorage` opt-out; zero raw queries or supplier quotes transmitted. |

---

## Key Documentation
- [DECISIONS.md](DECISIONS.md) — Architecture Decision Records (ADR-001 to ADR-008)
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — System, Hybrid RAG/DLP, Frozen Report & Funnel Mermaid diagrams
- [docs/KB_AND_RAG_DESIGN_PLAN.md](docs/KB_AND_RAG_DESIGN_PLAN.md) — Knowledge Base & Hybrid RAG roadmap
- [docs/RAG_ENGINE.md](docs/RAG_ENGINE.md) — Offline RAG retrieval & verification details
- [ALPHA-FUNCTIONS.md](ALPHA-FUNCTIONS.md) — Implemented backend routes & schema reference
