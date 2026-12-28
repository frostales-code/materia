export type Bbox = [number, number, number, number];

export type PdfEvidence = {
  docId: string;
  docSha256: string;
  page: number;
  pageCount: number;
  bbox?: Bbox;
  extractedPages?: number[];
  layoutKind: 'multi_sku_page' | 'single_sku_page' | 'cross_page_table' | 'scanned_review' | 'render_only' | 'llm_structured_pdf';
  reviewStatus: 'ready' | 'needs_review' | 'scanned_review' | 'render_crop_suggested' | 'crop_reviewed';
  fieldCitations: Record<string, { page: number; snippet: string; verified?: boolean; matchMode?: string }>;
  unverifiedFields?: string[];
};

export type PdfLlmTelemetry = {
  filename?: string;
  provider?: string;
  model?: string;
  pagesProcessed?: number[];
  totalPdfPages?: number;
  extractedCardCount?: number;
  citationsChecked?: number;
  citationsVerified?: number;
  citationVerificationRate?: number;
  unverifiedPriceBlockedCount?: number;
  totalMs?: number;
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
  estimatedCostUsd?: number;
  estimatedCostCny?: number;
  pricingBasis?: string;
};

export function validBbox(b: number[]): b is Bbox {
  return b.length === 4 && b.every(Number.isFinite) &&
    0 <= b[0] && b[0] < b[2] && b[2] <= 1 && 0 <= b[1] && b[1] < b[3] && b[3] <= 1;
}

export function drawnBox(a: number[], b: number[]): Bbox {
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
}

export const fieldLabel: Record<string, string> = {
  sku: '型号', spec: '规格', thickness: '厚度', fireRating: '防火', slipGrade: '防滑',
  packSizeM2: '箱规', packPiecesPerBox: '每箱片数', nrc: '吸声', coverage: '涂布率',
  unitPrice: '单价', priceRange: '参考区间', moq: '起订量',
};
