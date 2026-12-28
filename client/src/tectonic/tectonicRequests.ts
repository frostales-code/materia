import { RequestInterruptedError, withRequestDeadline } from '../api';
import type { ProjectedSeamSegment, TectonicShowcaseBundle, VeProjectSummaryJson } from './types';

// A catalog-only response has cases and prices but lacks the rendered tiers.
export function readShowcase(data: TectonicShowcaseBundle): TectonicShowcaseBundle {
  if (!Array.isArray(data?.assemblies) || !Array.isArray(data.lint_rules) ||
      !Array.isArray(data.cases) || !data.cases.length ||
      !data.cases.every(c => c?.scale_anchor && Array.isArray(c.tiers) && c.tiers.length &&
        c.tiers.every(t => t?.image_url && t.summary && Array.isArray(t.zones) && t.zones.length &&
          t.zones.every(z => z?.visual_binding && Array.isArray(z.engineering_state?.assembly_layers)) &&
          Number.isFinite(t.homography_projection?.vertical_vanishing_deviation_deg) &&
          Number.isFinite(t.relight_metrics?.non_mask_psnr_db) &&
          Number.isFinite(t.relight_metrics?.shadow_luma_corr)))) {
    throw new Error('建构案例数据不完整');
  }
  return data;
}

export function readVeSummary(data: { summary: VeProjectSummaryJson }): VeProjectSummaryJson {
  const s = data?.summary;
  if (!s || !Number.isInteger(s.blocking_alerts_count) || s.blocking_alerts_count < 0 ||
      !Number.isInteger(s.max_lead_time_days) || s.max_lead_time_days < 0 ||
      typeof s.has_missing_prices !== 'boolean' ||
      s.cost_status !== (s.has_missing_prices ? 'PARTIAL_UNKNOWN_PRICE_MISSING' : 'CALCULATED') ||
      typeof s.known_subtotal_cny !== 'string' || !s.known_subtotal_cny.trim() ||
      !Number.isFinite(Number(s.known_subtotal_cny)) || Number(s.known_subtotal_cny) < 0) {
    throw new Error('核算回执不完整');
  }
  return s;
}

export type ProjectedSeamsPayload = {
  seam_segments: ProjectedSeamSegment[];
  edge_stretch_ratio: number;
  vertical_vanishing_deviation_deg: number;
  extreme_tilt_warning?: boolean;
};

export function readProjectedSeams(data: ProjectedSeamsPayload): ProjectedSeamsPayload {
  const validPt = (p: unknown): p is { x: number; y: number } =>
    Boolean(p && typeof p === 'object' && Number.isFinite((p as { x?: unknown }).x) && Number.isFinite((p as { y?: unknown }).y));
  if (
    !data ||
    !Array.isArray(data.seam_segments) ||
    !data.seam_segments.every(
      s => s && validPt(s.start) && validPt(s.end) && (s.orientation === 'vertical' || s.orientation === 'horizontal'),
    ) ||
    !Number.isFinite(data.edge_stretch_ratio) ||
    !Number.isFinite(data.vertical_vanishing_deviation_deg)
  ) {
    throw new Error('透视投影回执不完整');
  }
  return data;
}

// Keep the deadline active through body consumption, including stalled JSON.
export async function fetchTectonic<Body, T>(
  url: string, read: (body: Body) => T,
  signal: AbortSignal, timeoutMs: number, init?: RequestInit,
): Promise<T> {
  try {
    return await withRequestDeadline(async requestSignal => {
      const response = await fetch(url, { ...init, signal: requestSignal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return read(await response.json());
    }, { signal, timeoutMs });
  } catch (error) {
    if (error instanceof RequestInterruptedError && error.reason === 'timeout') {
      throw new Error('建构请求超时');
    }
    throw error;
  }
}
