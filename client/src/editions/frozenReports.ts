type Amount = string | null;
type Source = { level: 'public_cited' | 'private_archive' | 'internal_review_only'; label: string;
  url: string | null; page: number | null; snippet: string | null };
export type ReportSummary = {
  reportId: string; studyRevision: number; createdAt: string; title: string; zoneName: string;
  surface: 'floor' | 'wall' | 'ceiling'; regionLabel: string; regionFactor: number;
  costLens: 'material_only' | 'installed_ref'; anchorFillEnabled: boolean; candidateCount: number;
  freshnessStatus?: 'FRESH' | 'STALE_FROZEN'; isStale?: boolean; staleReasons?: string[]; currentStudyRevision?: number;
};
export type FrozenReport = ReportSummary & {
  studyName: string; contentSha256: string; asOf: string; includePrivateLinks: boolean; includeInternalReview: boolean;
  candidates: Array<{
    id: string; isCurrent: boolean;
    card: { name: string; sku?: string; spec?: string; thickness?: string; fireRating?: string; slipRating?: string;
      unitPrice: Amount | number; evidence: Source[]; quoteEligibility: { eligible: boolean; issues: string[]; priceUnit: string };
      priceAnchor: { basisLabel: string; anchorM2: number } };
    zonePurchase: { amount: Amount; deltaVsCurrent: Amount; includesAnchor: boolean; missingReasons: string[];
      rangeAmountLow?: Amount; rangeAmountHigh?: Amount;
      scenarioEstimate?: { unitPrice: string; amount: string; source: string } | null;
      rows: {name: string; packCount: Amount; packUnit: string | null; purchaseQuantity: Amount; unitPrice: Amount;
        status?: string; rangeAmountLow?: Amount; rangeAmountHigh?: Amount;
        scenarioEstimate?: { unitPrice: string; amount: string; source: string } | null}[] };
    projectOutcome: { total: Amount; knownSubtotal: string; deltaVsCurrent: Amount; missingCount: number };
    sharedSkuNote: string;
  }>;
};
