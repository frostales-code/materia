import { request } from '@/api';
import type { Workspace } from '@/types';
import { recordRagTrace } from './inspectabilityStore';

export type RagResult = {
  answer: string;
  abstained: boolean;
  abstentionReason: string | null;
  priceSafetyNotice: string;
  candidates: Array<{
    id: string;
    name: string;
    sku?: string;
    spec?: string;
    priceTier: string;
    ruleViolations: string[];
  }>;
  citations: Array<{
    sourceId: string;
    title: string;
    sourceFile: string;
    sourceType: 'pdf' | 'card';
    quote: string;
    verified: boolean;
    page: number | null;
  }>;
  trace: {
    latencyMs: number;
    intent: string;
    constraints: Record<string, string | number | boolean | null>;
    synonyms: string[];
    ranking: Array<{ id: string; bm25Rank: number | null; vectorRank: number | null; rrf: number | null; score: number; scoringMethod?: string }>;
    llm?: string;
    dlp?: {
      blocked: boolean;
      reason: string | null;
      allowExternalLlm: boolean;
      privateDocCount: number;
    };
    rerank?: {
      seriesCoherenceApplied: boolean;
      leadMarkers?: string[];
      prunedDriftCount: number;
      prunedViolationCount: number;
    };
    standardComparison?: {
      domain: 'fire' | 'slip';
      equivalenceType: string;
      canSubstituteAcceptance: boolean;
      requiresLocalReinspection: boolean;
      sourceStandard: string;
      sourceRating: string;
      targetStandard: string;
      targetRating: string;
      screeningNote: string;
      domesticAction: string | null;
    } | null;
  };
};

export async function searchEvidence(workspace: Workspace, query: string, studyId?: string) {
  const result = await request<RagResult>(workspace, 'poc/materials/rag/query', 'POST', {
    query, study_id: studyId, top_k: 5, mode: 'hybrid', use_llm: false,
  });
  recordRagTrace(query, result);
  return result;
}
