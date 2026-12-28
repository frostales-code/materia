import type { RagResult } from './ragClient';

export type Phase1Benchmark = {
  recordedAt: string;
  totalRealSkus: number;
  sourcesBreakdown: string;
  citationVerified: string;
  pdfLatencyP50Ms: number;
  pdfLatencyP95Ms: number;
  totalTokens: number;
  totalCostCny: number;
  avgCostPerPdfCny: number;
  csvImportMs: number;
  badCases: number;
};

export type RagBenchmark = {
  recordedAt: string;
  mode: string;
  queries: number;
  hitAt5: number;
  pdfAt5: number;
  complianceAt5: number;
  grounding: number;
  falsePriceRate: number;
  latencyP50Ms: number;
  latencyP95Ms: number;
  verifiedCitations: string;
};

export type GuestBenchmarks = {
  phase1: Phase1Benchmark;
  rag: RagBenchmark;
};

export type RagTraceRecord = {
  id: number;
  query: string;
  recordedAt: string;
  engine: 'live' | 'guest';
  result: RagResult;
};

export type EngineTraceEvent = {
  id: number;
  at: string;
  op: string;
  engine: 'live' | 'guest';
  latencyMs: number;
  detail: string;
};

export type InspectabilitySnapshot = {
  mode: 'live' | 'guest';
  guestReason: string | null;
  realSkuCount: number;
  realSkuTierCounts: Record<'formal' | 'public' | 'range' | 'inquiry', number>;
  benchmarks: GuestBenchmarks;
  ragTraces: RagTraceRecord[];
  events: EngineTraceEvent[];
};

// Measured repo benchmarks from verification/phase1_real_catalog_report_2026-12-14.md
// and verification/rag_eval_report_2026-12-15.md (shown alongside live session traces).
export const DEFAULT_BENCHMARKS: GuestBenchmarks = {
  phase1: {
    recordedAt: '2026-12-14',
    totalRealSkus: 42,
    sourcesBreakdown: '品牌手册 PDF 16 + 广州官方信息价 PDF 14 + 标准商家 CSV 10 + 品牌官网公开页 2',
    citationVerified: '161/161 (100.0%)',
    pdfLatencyP50Ms: 6199.6,
    pdfLatencyP95Ms: 21101.0,
    totalTokens: 22703,
    totalCostCny: 0.1161,
    avgCostPerPdfCny: 0.0232,
    csvImportMs: 34.95,
    badCases: 0,
  },
  rag: {
    recordedAt: '2026-12-15',
    mode: 'M3 Hybrid (FTS5 BM25 + Char TF-IDF/SVD + RRF k=60 + Rule Verification)',
    queries: 40,
    hitAt5: 1.0,
    pdfAt5: 1.0,
    complianceAt5: 1.0,
    grounding: 1.0,
    falsePriceRate: 0.0,
    latencyP50Ms: 11.73,
    latencyP95Ms: 43.12,
    verifiedCitations: '90/90',
  },
};

let seq = 0;
let snapshot: InspectabilitySnapshot = {
  mode: 'live',
  guestReason: null,
  realSkuCount: 42,
  realSkuTierCounts: { formal: 4, public: 16, range: 2, inquiry: 20 },
  benchmarks: DEFAULT_BENCHMARKS,
  ragTraces: [],
  events: [],
};

const listeners = new Set<() => void>();

function emit() {
  snapshot = { ...snapshot };
  for (const fn of listeners) fn();
}

export function getInspectabilitySnapshot(): InspectabilitySnapshot {
  return snapshot;
}

export function subscribeInspectability(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setInspectabilityRuntime(
  mode: 'live' | 'guest',
  meta?: {
    guestReason?: string | null;
    realSkuCount?: number;
    realSkuTierCounts?: Record<'formal' | 'public' | 'range' | 'inquiry', number>;
    benchmarks?: GuestBenchmarks;
  },
) {
  snapshot = {
    ...snapshot,
    mode,
    guestReason: meta?.guestReason !== undefined ? meta.guestReason : snapshot.guestReason,
    realSkuCount: meta?.realSkuCount ?? snapshot.realSkuCount,
    realSkuTierCounts: meta?.realSkuTierCounts ?? snapshot.realSkuTierCounts,
    benchmarks: meta?.benchmarks ?? snapshot.benchmarks,
  };
  emit();
}

export function recordRagTrace(query: string, result: RagResult, engine?: 'live' | 'guest') {
  const entry: RagTraceRecord = {
    id: ++seq,
    query,
    recordedAt: new Date().toISOString(),
    engine: engine ?? snapshot.mode,
    result,
  };
  snapshot = {
    ...snapshot,
    ragTraces: [entry, ...snapshot.ragTraces].slice(0, 8),
  };
  emit();
}

export function recordEngineEvent(op: string, latencyMs: number, detail: string, engine?: 'live' | 'guest') {
  const entry: EngineTraceEvent = {
    id: ++seq,
    at: new Date().toISOString(),
    op,
    engine: engine ?? snapshot.mode,
    latencyMs: Math.round(latencyMs * 100) / 100,
    detail,
  };
  snapshot = {
    ...snapshot,
    events: [entry, ...snapshot.events].slice(0, 16),
  };
  emit();
}
