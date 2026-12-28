# MATERIA (材研) · System Architecture

This document illustrates the runtime architecture, Hybrid RAG + DLP pipeline, 4-tier price isolation lifecycle, and privacy-first PostHog trial funnel.

---

## 1. Dual-Mode System Architecture (Local FastAPI + Zero-Backend Static Guest)

```mermaid
flowchart TD
    User["Designer / B2B Evaluator (Browser)"] --> UI["React 19 + Vite Edition B (Spatial Glass Table)"]
    UI --> FastCalc["60fps DecimalValue + Shoelace Micro-Kernel (<0.1ms/frame)"]
    UI --> Telemetry["Privacy-First PostHog Funnel (telemetry.ts · Allowlist + PII Scrub)"]
    UI --> ApiRouter["API Transport Layer (client/src/api.ts)"]

    ApiRouter -->|"Local Dev / Studio Server (127.0.0.1:8767)"| FastAPI["FastAPI Backend (server/app.py)"]
    ApiRouter -->|"Static Hosting Fallback (404 HTML / Offline · Never Swallows 409)"| Guest["GuestProvider (guestProvider.ts)"]

    Guest --> Bundle["Desensitized Static Bundle (guest_demo_bundle_v1.json · 42 SKUs · 992.8 KiB)"]
    Guest --> StaticRag["Offline Synced RAG Slice (Inverted Index + Standards Graph + 161 PDF Citations)"]

    FastAPI --> Engine["Decimal Costing & Spatial BOQ Engine (server/engine.py + poc_spatial.py)"]
    FastAPI --> TeamKB["Canonical Material KB & Expiry Audit (team_library.py + kb_canonicalizer.py)"]
    FastAPI --> Reports["Append-Only Frozen Reports (report_snapshots.py · contentSha256)"]
    FastAPI --> RagEngine["Hybrid RAG & Compliance Engine (rag_engine.py + rag_index.py + standards_graph.py)"]
    FastAPI --> SQLite["Local Workspace Store (.data/ · Isolated local vs demo)"]
```

---

## 2. Hybrid Material RAG & Local-First DLP Pipeline

```mermaid
flowchart LR
    Query["Designer Query (CN / EN / IT + Constraints)"] --> Parser["Constraint & Standards Parser (Surface, Size, Fire, Slip, Budget, Unit, Region)"]
    Parser --> Snapshot["Immutable Index Snapshot (Base Docs + Durable Delta + Workspace Overlay)"]

    Snapshot --> BM25["SQLite FTS5 BM25 (Effective Corpus Calibration)"]
    Snapshot --> Dense["Pluggable EmbeddingBackend (LocalSVD / BilingualConceptSVD / HTTP w/ Fallback)"]

    BM25 --> RRF["Reciprocal Rank Fusion (RRF)"]
    Dense --> RRF

    RRF --> Rules["Deterministic Rule & Expiry Gate (violations + standards_graph.py)"]
    Rules --> Rerank["Series-Coherence Top-K Reranker (Eliminates Secondary Series Drift)"]

    Rerank --> Abstain{"Compliant Evidence Found?"}
    Abstain -->|"No"| HonestAbstain["Structured Abstention (PRICE / STANDARD / UNIT / SURFACE / OCR / CONSTRAINT / NO_EVIDENCE)"]
    Abstain -->|"Yes"| DLP{"Private / Formal Docs Present & allow_external_llm=False?"}

    DLP -->|"Yes (Default)"| OfflineSynth["Deterministic Verbatim-Cited Answer (Zero External Calls)"]
    DLP -->|"No (Opt-In Public)"| GuardedLLM["Citation-Locked Synthesis + Grounding & Multi-SKU Coverage Check"]
```

---

## 3. 4-Tier Price Isolation & Frozen Report Replay Lifecycle

```mermaid
sequenceDiagram
    participant D as Designer
    participant UI as Edition B + FastCalc
    participant API as FastAPI / GuestProvider
    participant REP as Frozen Report Store

    D->>UI: Drag polygon vertex / adjust scale
    UI->>UI: DecimalValue + Shoelace (<0.1ms/frame, 0 HTTP)
    D->>UI: Pointer release (300ms debounce)
    UI->>API: PATCH /api/poc (expected_revision)
    API-->>UI: Authoritative Decimal totals + 4-tier formalBlockedReasons
    Note over UI,API: Only active CNY m2 formal quotes enter formal totals.<br/>public / range / inquiry remain isolated (null in formal ledger).

    D->>API: POST /api/poc/reports (1-3 explicit compare candidates)
    API->>REP: Store immutable snapshot (contentSha256, FRESH)
    REP-->>UI: Frozen HTML / CSV deliverable

    D->>API: Edit live study material or area (revision + 1)
    D->>REP: Reopen earlier frozen report
    REP-->>UI: Status flips FRESH -> STALE_FROZEN (original numbers & hash preserved)
```

---

## 4. Privacy-First PostHog B2B Trial Funnel

```mermaid
flowchart LR
    E1["1. demo_opened (edition, mode, viewportClass)"] --> E2["2. study_ready (mode, zoneCount, poolCount, realSkuCount)"]
    E2 --> E3["3. material_selected (mode, surface, priceTier, sourceKind, action)"]
    E3 --> E4["4. comparison_completed (mode, surface, pickCount, channel, abstained)"]
    E4 --> E5["5. evidence_opened (mode, tab, hasFrozenReport)"]
    E5 --> E6["6. report_exported (mode, format, isStale, candidateCount)"]

    E6 --> Guard["Allowlist + PII/Price/Path Scrubbing + DoNotTrack/Opt-Out"]
    Guard -->|"VITE_POSTHOG_KEY unset"| AirGap["Local Ring Buffer Only (Zero Network Calls)"]
    Guard -->|"VITE_POSTHOG_KEY set"| PostHog["PostHog /capture/ ($process_person_profile: false)"]
```
