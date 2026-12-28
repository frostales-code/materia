/**
 * Zero-backend Static Guest Provider (Phase 2).
 *
 * Preloads the desensitized 42-SKU Phase 1 real-catalog bundle (`data/guest_demo_bundle_v1.json`)
 * and runs deterministic in-browser spatial costing via `calculateSpatial()` / `DecimalValue`,
 * 4-tier price isolation, client-side hybrid RAG with strict abstention, and immutable frozen
 * reports with live `STALE_FROZEN` freshness evaluation.
 */
import { calculateSpatial, DecimalValue, type SpatialChanges, type SpatialInputs, type SpatialZone } from '../spatialCost';
import type { PriceTier } from '../detailLibrary';
import type { FrozenReport, ReportSummary } from './frozenReports';
import type { RagResult } from './ragClient';
import {
  DEFAULT_BENCHMARKS,
  recordEngineEvent,
  setInspectabilityRuntime,
  type GuestBenchmarks,
} from './inspectabilityStore';

type AnyRecord = Record<string, any>;

export type StaticRagIndexSlice = {
  schemaVersion: string;
  docIds: string[];
  docCount: number;
  avgDocLen: number;
  synonyms: string[][];
  standardsGraph?: AnyRecord;
  invertedIndex: Record<string, number[]>;
  pdfCitations: Array<{
    id: string;
    sourceId: string;
    field?: string;
    title: string;
    sourceFile: string;
    page: number | null;
    quote: string;
    verified: boolean;
    sku?: string | null;
    domain?: string | null;
  }>;
};

export type GuestDemoBundle = {
  schemaVersion: string;
  generatedFrom: string;
  realSkuCount: number;
  realSkuIds: string[];
  realSkuTierCounts: Record<'formal' | 'public' | 'range' | 'inquiry', number>;
  studyResult: AnyRecord;
  state: AnyRecord;
  priceCalibration: AnyRecord;
  knowledgeStats: AnyRecord;
  catalogBySurface: Record<'floor' | 'wall' | 'ceiling', AnyRecord[]>;
  frozenReports: FrozenReport[];
  frozenSummaries: ReportSummary[];
  ragIndex?: StaticRagIndexSlice;
  benchmarks?: GuestBenchmarks;
};

type FrozenBundleRecord = {
  report: FrozenReport;
  frozenMeasurements: Record<string, string | null>;
  frozenAssignments: Record<string, string>;
  frozenMaterials: Record<string, string>;
};

const TIER_BLOCK_REASONS = {
  public: 'HAS_PUBLIC_REFERENCE_PRICES',
  trial: 'HAS_TRIAL_PRICES',
  range: 'HAS_RANGE_ONLY_ITEMS',
};

function clone<T>(v: T): T {
  return typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v));
}

function nowIso(): string {
  return new Date().toISOString();
}

function dText(n: unknown): string | null {
  if (n === null || n === undefined || n === '') return null;
  try {
    return DecimalValue.from(String(n)).text();
  } catch {
    return null;
  }
}

function simpleSha256Hex(text: string): string {
  // Deterministic 64-hex fallback when SubtleCrypto is unavailable (e.g. non-HTTPS / Node test).
  let h1 = 0xdeadbeef ^ text.length;
  let h2 = 0x41c6ce57 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  const part = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
  return (part(h1) + part(h2)).repeat(4);
}

async function computeSha256Hex(text: string): Promise<string> {
  try {
    if (typeof globalThis.crypto?.subtle?.digest === 'function') {
      const encoded = new TextEncoder().encode(text);
      const buf = await globalThis.crypto.subtle.digest('SHA-256', encoded);
      return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, '0')).join('');
    }
  } catch {
    /* fallback below */
  }
  return simpleSha256Hex(text);
}

function parseMoqNumber(raw: unknown): string | null {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return String(raw);
  const m = String(raw).match(/(\d+(?:\.\d+)?)/);
  return m ? m[1] : null;
}

function extractTiers(card: AnyRecord): { min_quantity: string; unit_price: string }[] {
  const quotes = Array.isArray(card.priceQuotes) ? card.priceQuotes : [];
  for (const q of quotes) {
    if (Array.isArray(q?.tiers) && q.tiers.length > 0) {
      return q.tiers
        .filter((t: AnyRecord) => t && t.min_quantity != null && t.unit_price != null)
        .map((t: AnyRecord) => ({ min_quantity: String(t.min_quantity), unit_price: String(t.unit_price) }));
    }
  }
  return [];
}

function cardToFloorRule(card: AnyRecord) {
  const tier = (card.priceTier ?? null) as PriceTier | null;
  const isRange = tier === 'range' && card.priceRangeLow != null && card.priceRangeHigh != null;
  const hasUnit = card.unitPrice != null && Number.isFinite(Number(card.unitPrice)) && Number(card.unitPrice) > 0;
  const moqFromQuotes = (Array.isArray(card.priceQuotes) ? card.priceQuotes : []).find((q: AnyRecord) => q?.minOrderQty)?.minOrderQty;
  const moq = parseMoqNumber(card.moq ?? moqFromQuotes);
  const pack = card.packSizeM2 != null && Number(card.packSizeM2) > 0 ? String(card.packSizeM2) : null;
  const packUnit = pack ? (card.packUnit || '箱') : (card.packUnit === 'm²(净量)' ? 'm²(净量)' : null);
  return {
    id: String(card.id),
    name: String(card.name),
    pack,
    packUnit,
    unitPrice: !isRange && hasUnit ? String(card.unitPrice) : null,
    priceTier: isRange ? 'range' : (hasUnit ? (tier ?? 'trial') : null),
    source: card.priceBasis || card.sources?.[0]?.title || null,
    sourceUrl: card.sourceUrl || card.sources?.[0]?.url || null,
    quoteId: hasUnit ? `guest-quote-${card.id}` : null,
    priceUnit: 'm2' as const,
    tiers: hasUnit ? extractTiers(card) : [],
    moq,
    freight: null,
    taxRate: null,
    incompleteBoundary: false,
    rangeLow: isRange ? String(card.priceRangeLow) : null,
    rangeHigh: isRange ? String(card.priceRangeHigh) : null,
  };
}

function materialFingerprint(rule: AnyRecord | undefined, card: AnyRecord | undefined): string {
  return JSON.stringify({
    unitPrice: dText(rule?.unitPrice ?? card?.unitPrice),
    priceTier: rule?.priceTier ?? card?.priceTier ?? null,
    pack: dText(rule?.pack ?? card?.packSizeM2),
    moq: dText(rule?.moq ?? parseMoqNumber(card?.moq)),
    tiers: rule?.tiers ?? [],
    rangeLow: dText(rule?.rangeLow ?? card?.priceRangeLow),
    rangeHigh: dText(rule?.rangeHigh ?? card?.priceRangeHigh),
    spec: card?.spec ?? null,
  });
}

function summarizeSpatial(spatial: ReturnType<typeof calculateSpatial>) {
  return {
    knownSubtotal: spatial.knownSubtotal,
    total: spatial.total,
    formalTotal: spatial.formalTotal,
    formalBlockedReasons: spatial.formalBlockedReasons,
    unpricedCount: spatial.unpricedCount,
    rangeOnlyCount: spatial.rangeOnlyCount,
    incompleteCount: spatial.incompleteCount,
    budgetGap: spatial.budgetGap,
    tierSubtotals: spatial.tierSubtotals,
    tierCounts: spatial.tierCounts,
  };
}

function normalizeQueryTokens(q: string): string[] {
  const lower = q.trim().toLowerCase();
  if (!lower) return [];
  const raw = lower.split(/[\s,，、；;\/|+]+/).filter(Boolean);
  const out = new Set<string>(raw);
  // Add CJK 2-grams for Chinese descriptive briefs
  for (const part of raw) {
    if (/[\u4e00-\u9fff]{3,}/.test(part)) {
      for (let i = 0; i < part.length - 1; i++) out.add(part.slice(i, i + 2));
    }
  }
  return [...out];
}

const SYNONYM_MAP: Record<string, string[]> = {
  防滑: ['r10', 'r11', 'r12', 'slip', 'ptv', 'dcof'],
  哑光: ['柔光', 'matte', 'natural', 'matt'],
  大理石: ['marble', '卡拉拉', '爵士白', '鱼肚白', '石材', '通体砖'],
  水磨石: ['terrazzo', '无机'],
  木纹: ['wood', '橡木', '胡桃', 'parquet'],
  防火: ['a1', 'a1fl', 'b1', 'fire'],
  吸声: ['nrc', '矿棉', '声学', 'acoustic'],
  医院: ['抗菌', 'r10', 'a1', '静音'],
  后厨: ['r11', 'r12', '防滑', 'a1'],
};

export function createGuestRuntime(initialBundle: GuestDemoBundle) {
  let studyResult: AnyRecord = clone(initialBundle.studyResult);
  const stateData: AnyRecord = clone(initialBundle.state);
  const priceCalibration: AnyRecord = clone(initialBundle.priceCalibration);
  const knowledgeStats: AnyRecord = clone(initialBundle.knowledgeStats);
  const catalogBySurface: Record<'floor' | 'wall' | 'ceiling', AnyRecord[]> = clone(initialBundle.catalogBySurface);
  const cardIndex = new Map<string, AnyRecord>();

  for (const surface of ['floor', 'wall', 'ceiling'] as const) {
    for (const c of catalogBySurface[surface] || []) {
      cardIndex.set(String(c.id), c);
    }
  }
  for (const c of Object.values(studyResult.study?.pool_materials || {}) as AnyRecord[]) {
    cardIndex.set(String(c.id), c);
  }

  function snapshotDependencies(sr: AnyRecord) {
    const ch = sr.study.changes;
    const meas: Record<string, string | null> = {};
    for (const [zid, m] of Object.entries(ch.measurements || {}) as [string, AnyRecord][]) {
      meas[zid] = dText(m?.quantity);
    }
    const assigns: Record<string, string> = { ...(ch.assignments || {}) };
    const mats: Record<string, string> = {};
    const rules = sr.spatial_inputs?.floorRules || {};
    const pool = sr.study?.pool_materials || {};
    for (const mid of new Set([...Object.values(assigns), ...Object.keys(pool)])) {
      mats[mid] = materialFingerprint(rules[mid], pool[mid] ?? cardIndex.get(mid));
    }
    return { frozenMeasurements: meas, frozenAssignments: assigns, frozenMaterials: mats };
  }

  const frozenRecords: FrozenBundleRecord[] = (initialBundle.frozenReports || []).map(rep => ({
    report: clone(rep),
    ...snapshotDependencies(studyResult),
  }));

  function evaluateFreshness(rec: FrozenBundleRecord): Pick<ReportSummary, 'freshnessStatus' | 'isStale' | 'staleReasons' | 'currentStudyRevision'> {
    const cur = snapshotDependencies(studyResult);
    const curRev = Number(studyResult.study.revision);
    const reasons: string[] = [];
    if (curRev !== rec.report.studyRevision) reasons.push('STUDY_REVISION_DRIFT');
    const allZones = new Set([...Object.keys(rec.frozenMeasurements), ...Object.keys(cur.frozenMeasurements)]);
    for (const zid of allZones) {
      if (rec.frozenMeasurements[zid] !== cur.frozenMeasurements[zid]) {
        reasons.push('ZONE_MEASUREMENT_CHANGED');
        break;
      }
    }
    const allAssignZones = new Set([...Object.keys(rec.frozenAssignments), ...Object.keys(cur.frozenAssignments)]);
    for (const zid of allAssignZones) {
      if (rec.frozenAssignments[zid] !== cur.frozenAssignments[zid]) {
        reasons.push('MATERIAL_ASSIGNMENT_CHANGED');
        break;
      }
    }
    for (const [mid, fp] of Object.entries(rec.frozenMaterials)) {
      if (cur.frozenMaterials[mid] !== fp) {
        reasons.push('MATERIAL_SPEC_OR_PRICE_CHANGED');
        break;
      }
    }
    const stale = reasons.length > 0;
    return {
      freshnessStatus: stale ? 'STALE_FROZEN' : 'FRESH',
      isStale: stale,
      staleReasons: reasons,
      currentStudyRevision: curRev,
    };
  }

  function recompute(changes: AnyRecord, bumpRevision: boolean): AnyRecord {
    const next = clone(studyResult);
    next.study.changes = clone(changes);
    if (bumpRevision) {
      next.study.revision = Number(next.study.revision || 1) + 1;
      next.study.updated_at = nowIso();
    }
    const zones: SpatialZone[] = next.study.source.zones;
    const inputs: SpatialInputs = next.spatial_inputs;
    const spatial = calculateSpatial(next.study.changes as SpatialChanges, zones, inputs);
    next.spatial = spatial;
    next.spatial_summary = summarizeSpatial(spatial);

    // Sync replacement board zone finish/quantities & totals for Edition A/B compatibility
    const floorSub = spatial.surfaces.floor;
    if (next.replacement?.computed) {
      next.replacement.computed.total = floorSub.total;
      next.replacement.computed.known_subtotal = floorSub.knownSubtotal;
      next.replacement.computed.status = floorSub.total != null ? 'complete' : 'partial';
    }
    const baseTotal = next.baseline?.computed?.total;
    if (baseTotal != null && floorSub.total != null) {
      next.difference = DecimalValue.from(floorSub.total).subtract(DecimalValue.from(baseTotal)).divide(DecimalValue.from(1), 2, 'half').text(true);
    } else {
      next.difference = null;
    }

    if (bumpRevision) {
      studyResult = next;
    }
    return next;
  }

  function ensureCardRegistered(targetSr: AnyRecord, card: AnyRecord) {
    const pool = (targetSr.study.pool_materials = targetSr.study.pool_materials || {});
    pool[card.id] = clone(card);
    if (card.domain === 'floor') {
      targetSr.spatial_inputs.floorRules[card.id] = cardToFloorRule(card);
    } else if (card.domain === 'wall') {
      const walls = targetSr.spatial_inputs.catalog.walls as AnyRecord[];
      if (!walls.some(w => w.id === card.id)) {
        walls.push({
          id: card.id,
          code: card.sku || card.id,
          name: card.name,
          category: 'other',
          spec: card.spec || '待核',
          unit: 'm2',
          packSizeM2: card.packSizeM2 ?? null,
          packUnit: card.packUnit || '箱',
          unitPrice: card.unitPrice ?? null,
          priceTier: card.priceTier ?? (card.unitPrice != null ? 'trial' : null),
          priceBasis: card.priceBasis || '待询价',
          rangeLow: card.priceRangeLow ?? null,
          rangeHigh: card.priceRangeHigh ?? null,
          moq: parseMoqNumber(card.moq),
          tiers: extractTiers(card),
        });
      }
    } else if (card.domain === 'ceiling') {
      const ceilings = targetSr.spatial_inputs.catalog.ceilings as AnyRecord[];
      if (!ceilings.some(c => c.id === card.id)) {
        ceilings.push({
          id: card.id,
          code: card.sku || card.id,
          name: card.name,
          category: 'other',
          spec: card.spec || '待核',
          unit: 'm2',
          packSizeM2: card.packSizeM2 ?? null,
          packUnit: card.packUnit || '箱',
          unitPrice: card.unitPrice ?? null,
          priceTier: card.priceTier ?? (card.unitPrice != null ? 'trial' : null),
          priceBasis: card.priceBasis || '待询价',
          rangeLow: card.priceRangeLow ?? null,
          rangeHigh: card.priceRangeHigh ?? null,
          moq: parseMoqNumber(card.moq),
          tiers: extractTiers(card),
        });
      }
    }
    // Keep replacement board materials aware of the new card for name/swatch lookup
    const boardMats = targetSr.replacement?.board?.materials as AnyRecord[] | undefined;
    if (boardMats && !boardMats.some(m => m.id === card.id)) {
      boardMats.push({
        id: card.id,
        revision: 1,
        name: card.name,
        brand: card.brand,
        sku: card.sku,
        category: card.materialType || 'tile',
        spec: card.spec || '待核',
        unit: 'm2',
        pack_size: card.packSizeM2 != null ? String(card.packSizeM2) : null,
        pack_unit: card.packUnit || '箱',
        color: card.color || '#C8C3B8',
      });
    }
    cardIndex.set(String(card.id), clone(card));
  }

  function normalizeFireSys(raw: unknown): string | null {
    const s = String(raw || '').toUpperCase().replace(/[\s_\-]+|ISO/g, '');
    if (!s) return null;
    if (s.includes('GB8624')) return 'GB8624';
    if (s.includes('EN13501') || s.includes('EUROCLASS')) return 'EN13501';
    if (s.includes('ASTME84') || s.includes('UL723')) return 'ASTME84';
    return s;
  }

  function normalizeFireGrade(raw: unknown): string | null {
    const s = String(raw || '').trim().toUpperCase();
    if (!s) return null;
    if (/\bCLASS\s*A\b/.test(s)) return 'CLASS A';
    if (/\bCLASS\s*B\b/.test(s)) return 'CLASS B';
    if (/\bCLASS\s*C\b/.test(s)) return 'CLASS C';
    const m = s.match(/(A1FL|A2FL-S[12]|A2FL|BFL-S[12]|BFL|CFL-S[12]|CFL|DFL-S[12]|DFL|A1|A2-S[1-3]|A2|B1|B2|B-S[1-3]|\bA\b|\bB\b)/);
    return m ? m[1] : s;
  }

  function parseGuestDateStrict(raw: unknown): { iso: string | null; malformed: boolean } {
    if (raw === null || raw === undefined) return { iso: null, malformed: false };
    if (typeof raw !== 'string') return { iso: null, malformed: true };
    const s = raw.trim();
    if (!s) return { iso: null, malformed: false };
    const ym = s.match(/^(\d{4})-(\d{2})$/);
    if (ym) {
      const y = Number(ym[1]);
      const mo = Number(ym[2]);
      if (y < 1 || mo < 1 || mo > 12) return { iso: null, malformed: true };
      const lastDay = new Date(Date.UTC(y, mo, 0)).getUTCDate();
      return { iso: `${ym[1]}-${ym[2]}-${String(lastDay).padStart(2, '0')}`, malformed: false };
    }
    const ymd = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (ymd) {
      const y = Number(ymd[1]);
      const mo = Number(ymd[2]);
      const d = Number(ymd[3]);
      if (y < 1 || mo < 1 || mo > 12 || d < 1 || d > 31) return { iso: null, malformed: true };
      const dt = new Date(Date.UTC(y, mo - 1, d));
      if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== mo || dt.getUTCDate() !== d) {
        return { iso: null, malformed: true };
      }
      return { iso: s, malformed: false };
    }
    return { iso: null, malformed: true };
  }

  function isCardFormalEligible(card: AnyRecord, asOfIso: string, reqRegion: string | null, reqUnit: string | null): boolean {
    if (card.priceCleared || card.priceTier !== 'formal' || card.unitPrice == null || Number(card.unitPrice) <= 0) {
      return false;
    }
    const quotes: AnyRecord[] = Array.isArray(card.priceQuotes) ? card.priceQuotes : [];
    const activeId = card.activeQuoteId;
    const matching = quotes.filter(
      q =>
        (!activeId || q.id === activeId) &&
        q.amount != null &&
        Number(q.amount) === Number(card.unitPrice),
    );
    // P1-25: Never fall back to quotes[0] when unitPrice does not match any ledger entry
    const q = matching[0];
    if (!q) return false;
    const kind = String(q.priceKind || card.priceKind || '').toLowerCase();
    if (!['project_quote', 'vendor_quote', 'verified_quote', 'bid_line'].includes(kind)) return false;
    if (q.currency && q.currency !== 'CNY') return false;
    if (q.comparableM2 === false) return false;
    const rawUnit = String(q.priceUnit ?? card.priceUnit ?? card.unit ?? 'm2').trim().toLowerCase();
    const qUnit = ['块', '元/块', '片', '元/片', 'pcs', 'piece'].includes(rawUnit)
      ? 'piece'
      : ['箱', '元/箱', 'box', 'carton'].includes(rawUnit)
        ? 'box'
        : ['张', '元/张', 'sheet'].includes(rawUnit)
          ? 'sheet'
          : ['m2', 'm²', '㎡', '元/m²', '元/m2', '元/㎡', '平米', '平方米'].includes(rawUnit)
            ? 'm2'
            : rawUnit;
    if (qUnit !== 'm2') return false;
    if (reqUnit && reqUnit !== qUnit) return false;
    const qOn = parseGuestDateStrict(q.quotedOn);
    const vUntil = parseGuestDateStrict(q.validUntil);
    if (qOn.malformed || vUntil.malformed) return false;
    if (qOn.iso && qOn.iso > asOfIso) return false;
    if (vUntil.iso && vUntil.iso < asOfIso) return false;
    if (reqRegion) {
      const cardRegion = String(q.region || card.region || '');
      if (cardRegion !== reqRegion) return false;
    }
    return true;
  }

  function extractGuestAffirmativeSlip(text: string, system: 'DCOF' | 'PTV'): number | null {
    const sysL = system.toLowerCase();
    if (
      new RegExp(
        `(?:no|not|without|non|无|未测|未检|缺)\\s*[-]?\\s*(?:${sysL}|measurement|test|data|report|实测|检测)|(?:requirement|required|require|需满足|要求)\\s*[:：]?\\s*(?:ansi\\s*a326\\.3\\s*|bs\\s*7976\\s*)?${sysL}`,
        'i',
      ).test(text)
    ) {
      return null;
    }
    if (system === 'DCOF') {
      const m = text.match(/dcof(?:\s*(?:wet|value|test|>=|≥|>|:|=|达到|为))*\s*(?:>=|≥|>|:|=)?\s*(0?\.\d+|1\.0+)/i);
      return m ? Number(m[1]) : null;
    }
    const m = text.match(/ptv(?:\s*(?:wet|value|test|>=|≥|>|:|=|达到|为))*\s*(?:>=|≥|>|:|=)?\s*(\d+(?:\.\d+)?)/i);
    return m ? Number(m[1]) : null;
  }

  function parseGuestFireQuery(q: string): {
    targetSys: string | null;
    targetGrade: string | null;
    foreignSys: string | null;
    foreignGrade: string | null;
  } {
    const re = /(gb[\s\-]*8624|en[\s\-]*(?:iso[\s\-]*)?13501|astm[\s\-]*e84|ul[\s\-]*723)(?:-\d+)?\s*(?:防火|燃烧性能|等级|[:： ])*\s*(class\s*[a-f]|a1fl|a2fl|bfl(?:-s\d)?|cfl(?:-s\d)?|dfl(?:-s\d)?|efl|ffl|a1|a2|b1|b2|b3|[a-f](?:-s\d(?:,d\d)?)?)?(?![a-z0-9])/gi;
    const matches = [...q.matchAll(re)];
    if (matches.length === 0) return { targetSys: null, targetGrade: null, foreignSys: null, foreignGrade: null };
    if (matches.length === 1) {
      return {
        targetSys: normalizeFireSys(matches[0][1]),
        targetGrade: normalizeFireGrade(matches[0][2]),
        foreignSys: null,
        foreignGrade: null,
      };
    }
    const splitMatch = q.match(/能否满足|是否满足|能否替代|可否替代|达到|符合|满足|用于|验收|vs|to\b/i);
    let targetM = matches[matches.length - 1];
    let sourceM = matches[0];
    if (splitMatch && splitMatch.index != null) {
      const after = matches.filter(m => (m.index ?? 0) >= splitMatch.index!);
      const before = matches.filter(m => (m.index ?? 0) + m[0].length <= splitMatch.index! + splitMatch[0].length);
      if (after.length > 0) {
        targetM = after[0];
        sourceM = before[0] ?? matches[0];
      }
    } else {
      const gbEn = matches.filter(m => {
        const sys = normalizeFireSys(m[1]);
        return sys === 'GB8624' || sys === 'EN13501';
      });
      if (gbEn.length > 0) {
        targetM = gbEn[gbEn.length - 1];
        sourceM = matches.find(m => m !== targetM) ?? matches[0];
      }
    }
    const targetSys = normalizeFireSys(targetM[1]);
    const targetGrade = normalizeFireGrade(targetM[2]);
    const rawForeignSys = normalizeFireSys(sourceM[1]);
    const foreignSys = rawForeignSys && rawForeignSys !== targetSys ? rawForeignSys : null;
    const foreignGrade = foreignSys ? normalizeFireGrade(sourceM[2]) : null;
    return { targetSys, targetGrade, foreignSys, foreignGrade };
  }

  function evaluateGuestCrossStandard(
    leadCard: AnyRecord,
    targetFireSys: string | null,
    targetFireGrade: string | null,
    targetSlipSys: string | null,
    targetSlipThr: number | null,
    foreignFireSys: string | null = null,
    foreignFireGrade: string | null = null,
  ) {
    const graph = initialBundle.ragIndex?.standardsGraph;
    if (targetSlipSys && !targetFireSys) {
      const slipStr = String(leadCard.slipGrade || leadCard.slipRating || '').toUpperCase();
      const rMatch = slipStr.match(/R(9|1[0-3])/);
      const rGrade = rMatch ? `R${rMatch[1]}` : null;
      const gradeInfo = rGrade ? graph?.slipStandards?.systems?.DIN51130?.grades?.[rGrade] : null;
      let screeningNote = graph?.slipStandards?.crossSystemNote || 'DIN 51130 与 DCOF/PTV 测试机理不同，严禁互代验收。';
      let equivalenceType = 'non_equivalent_acceptance';
      if (gradeInfo && targetSlipSys === 'DCOF' && Array.isArray(gradeInfo.typicalDcofRange)) {
        const [lo, hi] = gradeInfo.typicalDcofRange;
        equivalenceType = 'screening_reference_only';
        screeningNote = `初筛参考：DIN 51130 ${rGrade} 经验湿态 DCOF 约 ${Number(lo).toFixed(2)}–${Number(hi).toFixed(2)}${targetSlipThr != null ? `（目标 >= ${targetSlipThr}）` : ''}，不可直接替代 ANSI A326.3 DCOF 实测验收。`;
      } else if (gradeInfo && targetSlipSys === 'PTV' && Array.isArray(gradeInfo.typicalPtvRange)) {
        const [lo, hi] = gradeInfo.typicalPtvRange;
        equivalenceType = 'screening_reference_only';
        screeningNote = `初筛参考：DIN 51130 ${rGrade} 经验湿摆锤 PTV 约 ${lo}–${hi}${targetSlipThr != null ? `（目标 >= ${targetSlipThr}）` : ''}，不可直接替代 BS 7976 PTV 实测验收。`;
      }
      return {
        domain: 'slip' as const,
        equivalenceType,
        canSubstituteAcceptance: false,
        requiresLocalReinspection: true,
        sourceStandard: rGrade ? 'DIN51130' : 'unknown',
        sourceRating: rGrade || slipStr || '',
        targetStandard: targetSlipSys,
        targetRating: targetSlipThr != null ? String(targetSlipThr) : '',
        screeningNote,
        domesticAction: `需补充按 ${targetSlipSys} 实测的防滑检测报告，不可用 DIN 51130 换算替代验收。`,
      };
    }

    const srcSys = foreignFireSys || normalizeFireSys(leadCard.fireStandard || leadCard.fireRating);
    const srcGrade = foreignFireGrade || normalizeFireGrade(leadCard.fireRating);
    if (!srcGrade) {
      return {
        domain: 'fire' as const,
        equivalenceType: 'indeterminate_missing_rating',
        canSubstituteAcceptance: false,
        requiresLocalReinspection: true,
        sourceStandard: srcSys || String(leadCard.fireStandard || 'unknown'),
        sourceRating: '',
        targetStandard: targetFireSys || 'unknown',
        targetRating: targetFireGrade || '',
        screeningNote: `分级缺失无法初筛：${srcSys || '来源标准'} 未提供明确燃烧分级，禁止推定满足 ${targetFireSys} ${targetFireGrade || ''}。`,
        domesticAction: `需补充原件燃烧分级并按 ${targetFireSys} 送检。`,
      };
    }
    const edges: AnyRecord[] = graph?.fireStandards?.crossSystemEdges || [];
    const matched = edges.find(
      e =>
        e.sourceSystem === srcSys &&
        e.targetSystem === targetFireSys &&
        Array.isArray(e.sourceGrades) &&
        e.sourceGrades.includes(srcGrade) &&
        (!targetFireGrade || (e.targetGrades || []).includes(targetFireGrade)),
    );
    return {
      domain: 'fire' as const,
      equivalenceType: matched?.equivalenceType || 'non_equivalent_acceptance',
      canSubstituteAcceptance: false,
      requiresLocalReinspection: true,
      sourceStandard: srcSys || String(leadCard.fireStandard || 'unknown'),
      sourceRating: srcGrade,
      targetStandard: targetFireSys || 'unknown',
      targetRating: targetFireGrade || '',
      screeningNote:
        matched?.screeningNote ||
        `不可等效：${srcSys || '来源标准'} ${srcGrade} 不能直接替代 ${targetFireSys} ${targetFireGrade || ''} 验收。`,
      domesticAction:
        matched?.domesticAction || `需按 ${targetFireSys} 国内第三方送检并出具检验报告。`,
    };
  }

  function runOfflineRag(queryText: string, topK = 5, explicitSurface?: string | null): RagResult {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const q = (queryText || '').trim();
    const qLower = q.toLowerCase();
    const asOfIso = String(studyResult.study?.source?.as_of || '2026-12-15');
    const tokens = normalizeQueryTokens(q);
    const expanded = new Set<string>(tokens);
    const synonymsUsed: string[] = [];

    const syncedSynonyms = initialBundle.ragIndex?.synonyms;
    if (Array.isArray(syncedSynonyms) && syncedSynonyms.length > 0) {
      for (const group of syncedSynonyms) {
        if (group.some((term: string) => qLower.includes(term.toLowerCase()))) {
          for (const term of group) {
            const tl = term.toLowerCase();
            if (!qLower.includes(tl)) {
              expanded.add(tl);
              synonymsUsed.push(tl);
            }
          }
        }
      }
    } else {
      for (const [key, syns] of Object.entries(SYNONYM_MAP)) {
        if (qLower.includes(key)) {
          for (const s of syns) {
            expanded.add(s);
            synonymsUsed.push(`${key}→${s}`);
          }
        }
      }
    }

    const wantsTotal = /总价|总额|总预算|预算总|总计|总成本|多少钱一共/.test(q);
    const reqUnit = /元\s*\/\s*(块|片|piece)|每块|per piece/i.test(q)
      ? 'piece'
      : /元\s*\/\s*(箱|box)|每箱(?:多少钱|单价|价格|报价|价)/i.test(q)
        ? 'box'
        : /元\s*\/\s*(m2|平米|平方米|平)|每平方|每平米|每平价/i.test(q)
          ? 'm2'
          : /元\s*\/\s*张/.test(q)
            ? 'sheet'
            : null;
    const budgetSanitized = q.replace(/(?:厚度|高度|宽度|长度|尺寸|规格|nrc)\s*(?:不超过|低于|小于|≤|<=|<|控制在|上限|最多)?\s*\d+(?:\.\d+)?\s*(?:mm|cm|m\b|m²|㎡|kg|%)?/gi, ' ');
    const budgetMatch = budgetSanitized.match(
      /(?:不超过|以内限价|控制在|上限|预算|≤|<=|<|低于|小于|最多|限价)\s*[:：]?\s*[¥￥]?\s*(\d+(?:\.\d+)?)(?!\d|\.\d)(?!\s*(?:mm|cm|m²|㎡|kg|%|pcs|片|块|毫米|厘米|公分|米(?!色|白|灰|黄|棕)))|(\d+(?:\.\d+)?)(?!\d|\.\d)\s*元(?:\s*\/[^以\s]{1,4})?以内/i,
    );
    const maxBudget = budgetMatch ? Number(budgetMatch[1] || budgetMatch[2]) : null;
    const strictBudget = maxBudget != null && /(?:(?<!<)<(?!=)|低于|小于)\s*[:：]?\s*[¥￥]?\s*\d/.test(budgetSanitized);
    const reqRegion = (['广州', '上海', '北京', '深圳', '杭州', '成都'] as const).find(r => q.includes(r)) ?? null;
    const wantsReferencePrice = /参考价|公开价|参考区间|区间|信息价/.test(q) && !/正式|项目|合同|工程|预算|含税实价|实价/.test(q);
    const wantsFormalPrice = wantsTotal || maxBudget != null ||
      (!wantsReferencePrice && (
        reqUnit != null ||
        /正式报价|合同价|项目报价|含税实价|正式单价|预算总价|项目单价|单价|多少钱|价格|报价/.test(q)
      ));
    const slipReq = q.match(/\b(R9|R10|R11|R12|R13)\b/i)?.[1]?.toUpperCase() ?? null;
    const dcofMatch = q.match(/(?:ansi\s*a326\.3\s*)?dcof(?:\s*(?:>=|≥|>|达到|不低于|至少)?\s*(\d*\.?\d+))?/i);
    const ptvMatch = q.match(/(?:bs\s*7976(?:-\d+)?\s*)?ptv(?:\s*(?:>=|≥|>|达到|不低于|至少)?\s*(\d+(?:\.\d+)?))?/i);
    const slipStdReq = dcofMatch ? 'DCOF' : ptvMatch ? 'PTV' : null;
    const slipStdThr = dcofMatch?.[1] ? Number(dcofMatch[1]) : ptvMatch?.[1] ? Number(ptvMatch[1]) : null;
    const { targetSys: targetFireSys, targetGrade: targetFireGrade, foreignSys: foreignFireSys, foreignGrade: foreignFireGrade } = parseGuestFireQuery(q);
    const fireReq = targetFireGrade || (q.match(/\b(A1fl|A2fl|Bfl(?:-s1)?|A1|A2|B1)\b/i)?.[1]?.toUpperCase() ?? null);
    const parsedSurface = /墙面|墙砖|护墙|乳胶漆/.test(q) ? 'wall' : /吊顶|顶面|天花|吸声/.test(q) ? 'ceiling' : /地面|地砖|地板|石材/.test(q) ? 'floor' : null;
    const surfaceReq = (explicitSurface === 'floor' || explicitSurface === 'wall' || explicitSurface === 'ceiling') ? explicitSurface : parsedSurface;

    // P2-07: Detect requested field for PDF citation prioritization
    const requestedPdfFields: string[] = [];
    if (/厚度|thickness/i.test(q)) requestedPdfFields.push('thickness');
    if (/箱规|每箱|装箱|packing/i.test(q)) requestedPdfFields.push('packSizeM2', 'packPiecesPerBox');
    if (/防滑|slip|r1[0-3]/i.test(q)) requestedPdfFields.push('slipGrade', 'slipRating');
    if (/防火|燃烧|fire/i.test(q)) requestedPdfFields.push('fireRating');
    if (/规格|尺寸|spec/i.test(q)) requestedPdfFields.push('spec');

    const allCards: AnyRecord[] = [];
    const seen = new Set<string>();
    for (const c of [
      ...(Object.values(studyResult.study?.pool_materials || {}) as AnyRecord[]),
      ...catalogBySurface.floor,
      ...catalogBySurface.wall,
      ...catalogBySurface.ceiling,
    ]) {
      if (!seen.has(c.id)) {
        seen.add(c.id);
        allCards.push(c);
      }
    }

    const invIndex = initialBundle.ragIndex?.invertedIndex;
    const invDocIds = initialBundle.ragIndex?.docIds || [];
    const totalDocs = Math.max(1, initialBundle.ragIndex?.docCount || allCards.length);
    const idfBonusById = new Map<string, number>();
    if (invIndex && invDocIds.length > 0) {
      for (const tok of expanded) {
        const postings = invIndex[tok];
        if (!postings || postings.length === 0) continue;
        const idf = Math.log((totalDocs - postings.length + 0.5) / (postings.length + 0.5) + 1);
        const w = tokens.includes(tok) ? idf * 1.4 : idf * 0.7;
        for (const docIdx of postings) {
          const cid = invDocIds[docIdx];
          if (cid) idfBonusById.set(cid, (idfBonusById.get(cid) || 0) + w);
        }
      }
    }

    const knownSkus = new Set(
      allCards.map(c => String(c.sku || '').trim().toLowerCase()).filter(s => s.length >= 3),
    );
    const explicitCodes = Array.from(new Set(
      (qLower.match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) || []).filter(
        w =>
          (w.length >= 4 &&
            /[a-z]/.test(w) &&
            /\d/.test(w) &&
            !/^\d+x\d+|^\d+mm$|^r(?:9|1[0-3])$|^a[12]fl$|^bfl-s[12]$|^(?:gb|en|iso|astm|ul)\d/.test(w)) ||
          (knownSkus.has(w) && /\d/.test(w)),
      ),
    ));

    const scored = allCards.map(c => {
      const hay = [
        c.name, c.brand, c.sku, c.spec, c.materialType, c.thickness,
        c.fireStandard, c.fireRating, c.slipGrade, c.slipRating, c.notes, c.priceBasis,
        c.pdfEvidence ? JSON.stringify(c.pdfEvidence.fieldCitations) : '',
      ].filter(Boolean).join(' ').toLowerCase();
      if (explicitCodes.length > 0 && !explicitCodes.some(code => hay.includes(code))) {
        return { card: c, score: 0, violations: [] as string[], skuMatch: false, brandMatch: false };
      }
      let lexicalScore = idfBonusById.get(String(c.id)) || 0;
      for (const tok of expanded) {
        if (tok.length >= 2 && hay.includes(tok)) lexicalScore += tokens.includes(tok) ? 3 : 1.5;
      }
      const skuMatch = Boolean(c.sku && String(c.sku).length >= 3 && qLower.includes(String(c.sku).toLowerCase()));
      const brandMatch = Boolean(c.brand && String(c.brand).length >= 2 && qLower.includes(String(c.brand).toLowerCase()));
      if (skuMatch) lexicalScore += 14;
      if (brandMatch) lexicalScore += 4;
      // P2-06: Establish genuine lexical or identity relevance BEFORE adding metadata/surface bonuses!
      if (lexicalScore <= 0) {
        return { card: c, score: 0, violations: [] as string[], skuMatch: false, brandMatch: false };
      }
      let score = lexicalScore;
      if (surfaceReq && c.domain === surfaceReq) score += 1.5;
      if (c.pdfEvidence) score += 0.5;

      const violations: string[] = [];
      // P1-27: Enforce explicit or parsed surface as a hard constraint, including missing domain
      if (surfaceReq && c.domain !== surfaceReq) {
        violations.push('SURFACE_MISMATCH');
      }
      if (slipReq) {
        const rank = (s: string) => ({ R9: 9, R10: 10, R11: 11, R12: 12, R13: 13 }[s.toUpperCase()] ?? 0);
        const cardSlip = rank(String(c.slipGrade || c.slipRating || ''));
        if (cardSlip === 0) violations.push(`防滑未声明（需 ≥ ${slipReq}）`);
        else if (cardSlip < rank(slipReq)) violations.push(`防滑不足（${c.slipGrade || c.slipRating} < ${slipReq}）`);
      }
      if (slipStdReq) {
        // P1-21: Require cited/verified slip evidence, rejecting explicitly unverified PDF citations or unverified prose
        const slipCites = c.pdfEvidence?.fieldCitations;
        const slipCiteUnverified =
          slipCites?.slipGrade?.verified === false || slipCites?.slipRating?.verified === false;
        const hasCitedSlip =
          !slipCiteUnverified &&
          (c.slipEvidence === 'cited' ||
            Boolean(c.slipCite) ||
            slipCites?.slipGrade?.verified === true ||
            slipCites?.slipRating?.verified === true);
        const slipSourceText = [
          c.slipStandard,
          c.slipRating,
          c.slipCite,
          slipCites?.slipGrade?.verified === true ? slipCites.slipGrade.snippet : '',
          slipCites?.slipRating?.verified === true ? slipCites.slipRating.snippet : '',
        ].filter(Boolean).join(' ').toLowerCase();
        const measured = hasCitedSlip ? extractGuestAffirmativeSlip(slipSourceText, slipStdReq) : null;
        if (measured === null) {
          violations.push('STANDARD_NON_EQUIVALENT');
        } else if (slipStdThr != null && measured < slipStdThr) {
          violations.push(`防滑未达标（${slipStdReq} ${measured} < ${slipStdThr}）`);
        }
      }
      const hasUnresolvedFireConflict =
        (Array.isArray(c.evidenceConflicts) && c.evidenceConflicts.some(
          (e: AnyRecord) => e && (e.field === 'fireRating' || e.field === 'fireStandard') && e.resolved !== true && e.status !== 'resolved',
        )) ||
        c.provenance?.fireRating?.state === 'pending' ||
        c.provenance?.fireStandard?.state === 'pending';
      if (targetFireSys) {
        const cardFireSys = normalizeFireSys(c.fireStandard || c.fireRating);
        const rawCardGrade = normalizeFireGrade(c.fireRating);
        const cardFireGrade =
          cardFireSys === 'GB8624' && rawCardGrade?.startsWith('CLASS ')
            ? rawCardGrade.replace(/^CLASS\s+/, '')
            : rawCardGrade;
        const gbSatisfiesA =
          targetFireSys === 'GB8624' && targetFireGrade === 'A' && (cardFireGrade === 'A' || cardFireGrade === 'A1' || cardFireGrade === 'A2');
        const enS1BaseOk =
          targetFireSys === 'EN13501' &&
          Boolean(targetFireGrade) &&
          !/-S[1-3]$/.test(targetFireGrade!) &&
          cardFireGrade === `${targetFireGrade}-S1`;
        if (hasUnresolvedFireConflict) {
          violations.push(`防火证据存在冲突或待核验`);
        } else if (foreignFireSys || (cardFireSys && cardFireSys !== targetFireSys)) {
          violations.push('STANDARD_NON_EQUIVALENT');
        } else if (!cardFireSys || (c.fireEvidence && c.fireEvidence !== 'cited')) {
          violations.push(`防火标准未核验（需 ${targetFireSys}）`);
        } else if (targetFireGrade && cardFireGrade !== targetFireGrade && !gbSatisfiesA && !enS1BaseOk) {
          violations.push(`防火分级不符（${cardFireGrade || '未标注'} ≠ ${targetFireGrade}）`);
        }
      } else if (fireReq) {
        const cardFireGrade = normalizeFireGrade(c.fireRating);
        const reqFireGrade = normalizeFireGrade(fireReq);
        if (hasUnresolvedFireConflict || (c.fireEvidence && c.fireEvidence !== 'cited') || !cardFireGrade || cardFireGrade !== reqFireGrade) {
          violations.push(`防火未核实满足 ${fireReq}`);
        }
      }
      if (reqUnit && reqUnit !== 'm2') {
        violations.push('UNIT_MISMATCH_BLOCKED');
      }
      if (wantsFormalPrice) {
        const formalOk = isCardFormalEligible(c, asOfIso, reqRegion, reqUnit);
        if (wantsTotal || !formalOk) {
          violations.push('PRICE_UNVERIFIED_ABSTAIN');
        } else if (maxBudget != null && (strictBudget ? Number(c.unitPrice) >= maxBudget : Number(c.unitPrice) > maxBudget)) {
          violations.push(`BUDGET_EXCEEDED（¥${c.unitPrice} vs ¥${maxBudget}）`);
        }
      }
      return { card: c, score, violations, skuMatch, brandMatch };
    }).filter(x => x.score > 0).sort((a, b) => {
      // P1-27: Compliant candidates strictly rank before violating candidates!
      const av = a.violations.length > 0 ? 1 : 0;
      const bv = b.violations.length > 0 ? 1 : 0;
      if (av !== bv) return av - bv;
      return b.score - a.score;
    });

    const skuAnchored = scored.filter(x => x.skuMatch);
    const brandAnchored = scored.filter(x => x.brandMatch);
    const scoped = skuAnchored.length > 0 ? skuAnchored : brandAnchored.length > 0 ? brandAnchored : scored;
    let compliant = scoped.filter(x => x.violations.length === 0);

    // P1-25: Multi-SKU formal price queries require ALL explicitly requested SKUs to be eligible
    if (wantsFormalPrice && explicitCodes.length > 1) {
      const compliantSkus = new Set(compliant.map(x => String(x.card.sku || '').toLowerCase()));
      if (!explicitCodes.every(code => compliantSkus.has(code))) {
        compliant = [];
      }
    }

    const top = (compliant.length > 0 ? compliant : scoped).slice(0, topK);
    const pdfByCard = new Map<string, StaticRagIndexSlice['pdfCitations']>();
    for (const pc of initialBundle.ragIndex?.pdfCitations || []) {
      const list = pdfByCard.get(pc.sourceId) || [];
      list.push(pc);
      pdfByCard.set(pc.sourceId, list);
    }

    const citations: RagResult['citations'] = [];
    for (const item of top) {
      const c = item.card;
      const syncedPdfs = [...(pdfByCard.get(String(c.id)) || [])];
      if (syncedPdfs.length > 0) {
        // P2-07: Prioritize PDF citations matching the requested field (e.g. thickness)
        if (requestedPdfFields.length > 0) {
          syncedPdfs.sort((a, b) => {
            const am = a.field && requestedPdfFields.includes(a.field) ? 0 : 1;
            const bm = b.field && requestedPdfFields.includes(b.field) ? 0 : 1;
            return am - bm;
          });
        }
        for (const pc of syncedPdfs.slice(0, 2)) {
          citations.push({
            sourceId: pc.sourceId,
            title: pc.title,
            sourceFile: pc.sourceFile,
            sourceType: 'pdf',
            quote: pc.quote,
            // P2-08: Require explicit verified === true
            verified: pc.verified === true,
            page: pc.page,
          });
        }
        continue;
      }
      const cites = c.pdfEvidence?.fieldCitations || {};
      const entries = Object.entries(cites) as [string, AnyRecord][];
      if (entries.length > 0) {
        if (requestedPdfFields.length > 0) {
          entries.sort(([fa], [fb]) => {
            const am = requestedPdfFields.includes(fa) ? 0 : 1;
            const bm = requestedPdfFields.includes(fb) ? 0 : 1;
            return am - bm;
          });
        }
        for (const [, cite] of entries.slice(0, 2)) {
          citations.push({
            sourceId: c.id,
            title: `${c.brand} · ${c.name}`,
            sourceFile: c.brochureTitle || c.sources?.[0]?.url || 'Phase 1 PDF Snapshot',
            sourceType: 'pdf',
            quote: String(cite.snippet || c.spec || c.name),
            verified: cite.verified === true,
            page: typeof cite.page === 'number' ? cite.page : (c.pdfEvidence?.page ?? null),
          });
        }
      } else {
        citations.push({
          sourceId: c.id,
          title: `${c.brand} · ${c.name}`,
          sourceFile: c.sources?.[0]?.kind || c.priceBasis || '42-SKU 静态快照',
          sourceType: 'card',
          quote: [c.sku, c.spec, c.thickness, c.packSizeM2 ? `${c.packSizeM2} m²/${c.packUnit || '箱'}` : null, c.priceBasis].filter(Boolean).join(' · '),
          verified: true,
          page: null,
        });
      }
    }

    let abstained = false;
    let abstentionReason: string | null = null;
    let answer = '';
    let standardComparison: NonNullable<RagResult['trace']['standardComparison']> | null = null;

    if (top.length === 0) {
      abstained = true;
      abstentionReason = 'NO_EVIDENCE_MATCH';
      answer = '当前 42 条实材证据库中未检索到与查询匹配的规格或引文，已拒答（不编造参数与报价）。';
    } else if (compliant.length === 0) {
      abstained = true;
      // Match FastAPI rag_engine: inspect the first violating candidate's gaps (prefer matching-surface candidate)
      const surfaceMatchedViolator = top.find(x => x.violations.length > 0 && !x.violations.includes('SURFACE_MISMATCH'));
      const leadViolations = (surfaceMatchedViolator || top.find(x => x.violations.length > 0) || top[0]).violations;
      if (leadViolations.includes('UNIT_MISMATCH_BLOCKED')) {
        abstentionReason = 'UNIT_MISMATCH_BLOCKED';
        answer = `原始计价单位与请求单位（${reqUnit}）不一致，禁止直接换算。`;
      } else if (leadViolations.includes('STANDARD_NON_EQUIVALENT')) {
        abstentionReason = 'STANDARD_NON_EQUIVALENT';
        standardComparison = evaluateGuestCrossStandard(
          (surfaceMatchedViolator || top[0]).card,
          targetFireSys,
          targetFireGrade,
          slipStdReq,
          slipStdThr,
          foreignFireSys,
          foreignFireGrade,
        );
        answer = `标准体系不一致，禁止跨体系替代验收。${standardComparison.screeningNote} ${standardComparison.domesticAction}`;
      } else if (leadViolations.includes('SURFACE_MISMATCH')) {
        abstentionReason = 'SURFACE_MISMATCH';
        answer = `未核验命中材料适用于指定部位（${surfaceReq}），已拒答。`;
      } else if (leadViolations.includes('PRICE_UNVERIFIED_ABSTAIN')) {
        abstentionReason = 'PRICE_UNVERIFIED_ABSTAIN';
        const lead = (surfaceMatchedViolator || top[0]).card;
        answer = `命中「${lead.name}」（${lead.sku || lead.spec}），但缺少满足地区/有效期/口径的已核验正式项目报价，按价格诚实红线拒绝输出确定正式单价或总价。`;
      } else {
        abstentionReason = 'CONSTRAINT_UNMET_ABSTAIN';
        answer = `检索到 ${top.length} 条相关候选，但均未满足硬性约束（${[slipReq, fireReq, targetFireSys, slipStdReq].filter(Boolean).join(' / ')}），已拒答推荐。`;
      }
    } else {
      const displayLimit = wantsFormalPrice && explicitCodes.length > 3 ? explicitCodes.length : 3;
      const lines = compliant.slice(0, displayLimit).map((x, idx) => {
        const c = x.card;
        const formalActive = isCardFormalEligible(c, asOfIso, reqRegion, reqUnit);
        const priceDesc = c.priceTier === 'formal'
          ? (formalActive ? `已核验报价 ¥${c.unitPrice}/m²` : '报价已过期或待复核（null）')
          : c.priceTier === 'public'
            ? `公开参考 ¥${c.unitPrice}/m²（非正式合同价）`
            : c.priceTier === 'range'
              ? `仅参考区间 ¥${c.priceRangeLow}–${c.priceRangeHigh}/m²`
              : '待询价（null）';
        const displayTitle = c.brand && c.name?.startsWith(c.brand) ? c.name : `${c.brand} ${c.name}`.trim();
        return `${idx + 1}. ${displayTitle}（${c.spec || '待核'} · ${priceDesc}）`;
      });
      answer = `在 Static Guest 同源索引片（${totalDocs} 条实材）中命中 ${compliant.length} 条合规记录：\n${lines.join('\n')}`;
    }

    const latencyMs = Math.max(0.2, Math.round(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) * 100) / 100);
    return {
      answer,
      abstained,
      abstentionReason,
      priceSafetyNotice: '静态 Guest 模式严格沿用四层价格隔离与规范图谱红线：仅 formal 报价可计入正式总账，跨标准体系严禁替代验收。',
      candidates: top.map(x => ({
        id: x.card.id,
        name: x.card.name,
        sku: x.card.sku,
        spec: x.card.spec,
        priceTier: x.card.priceTier || 'inquiry',
        ruleViolations: x.violations,
      })),
      citations: citations.slice(0, 8),
      trace: {
        latencyMs,
        intent: targetFireSys || slipStdReq ? 'compliance_check' : wantsFormalPrice ? 'price_verification' : 'material_lookup',
        constraints: { surface: surfaceReq, slip: slipReq, slipStandard: slipStdReq, fire: fireReq, fireStandard: targetFireSys, wantsFormalPrice },
        synonyms: synonymsUsed.slice(0, 6),
        llm: 'offline',
        dlp: {
          blocked: false,
          reason: null,
          allowExternalLlm: false,
          privateDocCount: top.filter(x => x.card.priceTier === 'formal').length,
        },
        standardComparison,
        // P2-09: Honest lexical/heuristic ranking trace (no fabricated vectorRank or RRF)
        ranking: top.map((x, idx) => ({
          id: x.card.id,
          bm25Rank: idx + 1,
          vectorRank: null,
          rrf: null,
          score: Number(x.score.toFixed(2)),
          scoringMethod: 'static-inverted-bm25-heuristic',
        })),
      },
    };
  }

  async function buildFrozenReport(payload: AnyRecord): Promise<FrozenReport> {
    const zoneId = String(payload.zone_id || studyResult.study.changes.selected_zone);
    const surface = (payload.surface || 'floor') as 'floor' | 'wall' | 'ceiling';
    const zone = studyResult.study.source.zones.find((z: AnyRecord) => z.id === zoneId) ?? studyResult.study.source.zones[0];
    const currentId = studyResult.study.changes.assignments?.[zone.id];
    const extraIds: string[] = Array.isArray(payload.candidate_ids) ? payload.candidate_ids : [];
    const candidateIds = [currentId, ...extraIds.filter(id => id && id !== currentId)].filter(Boolean).slice(0, 4);
    const regionOpt = (priceCalibration.regions || []).find((r: AnyRecord) => r.id === payload.region_key) ?? { label: '全国基准', factor: 1 };
    const baseSpatial = studyResult.spatial;
    const baseTotal = baseSpatial.total;
    const baseZoneRow = baseSpatial.rows.find((r: AnyRecord) => r.surface === surface && r.zoneIds.includes(zone.id));
    const baseZoneAmt = baseZoneRow?.amount ?? null;

    const candidates = candidateIds.map((cid, idx) => {
      const card = studyResult.study.pool_materials?.[cid] ?? cardIndex.get(cid) ?? { id: cid, name: cid };
      const simSr = clone(studyResult);
      ensureCardRegistered(simSr, card);
      simSr.study.changes.assignments[zone.id] = cid;
      const simSpatial = calculateSpatial(simSr.study.changes as SpatialChanges, simSr.study.source.zones as SpatialZone[], simSr.spatial_inputs as SpatialInputs);
      const zRow = simSpatial.rows.find(r => r.surface === surface && r.zoneIds.includes(zone.id));
      const amt = zRow?.amount ?? null;
      const deltaZone = amt != null && baseZoneAmt != null
        ? DecimalValue.from(amt).subtract(DecimalValue.from(baseZoneAmt)).divide(DecimalValue.from(1), 2, 'half').text(true)
        : null;
      const deltaProj = simSpatial.total != null && baseTotal != null
        ? DecimalValue.from(simSpatial.total).subtract(DecimalValue.from(baseTotal)).divide(DecimalValue.from(1), 2, 'half').text(true)
        : null;
      const cites = card.pdfEvidence?.fieldCitations || {};
      const evidence = Object.entries(cites).slice(0, 3).map(([, cite]: [string, any]) => ({
        level: 'public_cited' as const,
        label: card.brochureTitle || card.brand || 'PDF 原文引证',
        url: card.sourceUrl || null,
        page: typeof cite.page === 'number' ? cite.page : null,
        snippet: String(cite.snippet || ''),
      }));
      if (evidence.length === 0 && card.sourceUrl) {
        evidence.push({
          level: 'public_cited' as const,
          label: card.sources?.[0]?.title || card.brand || '公开来源',
          url: card.sourceUrl,
          page: null,
          snippet: card.spec || null,
        });
      }
      return {
        id: cid,
        isCurrent: idx === 0,
        card: {
          name: card.name,
          sku: card.sku,
          spec: card.spec,
          thickness: card.thickness,
          fireRating: card.fireRating,
          slipRating: card.slipRating || card.slipGrade,
          unitPrice: card.unitPrice ?? null,
          evidence,
          quoteEligibility: {
            eligible: card.priceTier === 'formal',
            issues: card.priceTier === 'formal' ? [] : [TIER_BLOCK_REASONS[card.priceTier as keyof typeof TIER_BLOCK_REASONS] || 'HAS_UNPRICED_ITEMS'],
            priceUnit: 'm2',
          },
          priceAnchor: {
            basisLabel: card.priceAnchor?.basisLabel || card.priceBasis || '待询价',
            anchorM2: Number(card.priceAnchor?.anchorM2 ?? card.unitPrice ?? 0),
          },
        },
        zonePurchase: {
          amount: amt,
          deltaVsCurrent: deltaZone,
          includesAnchor: false,
          missingReasons: amt == null ? [zRow?.status || 'unpriced'] : [],
          rangeAmountLow: zRow?.rangeAmountLow ?? null,
          rangeAmountHigh: zRow?.rangeAmountHigh ?? null,
          scenarioEstimate: zRow?.scenarioEstimate ?? null,
          rows: zRow ? [{
            name: zRow.name,
            packCount: zRow.packCount,
            packUnit: zRow.packUnit,
            purchaseQuantity: zRow.purchaseQuantity,
            unitPrice: zRow.unitPrice,
            status: zRow.status,
            rangeAmountLow: zRow.rangeAmountLow,
            rangeAmountHigh: zRow.rangeAmountHigh,
            scenarioEstimate: zRow.scenarioEstimate,
          }] : [],
        },
        projectOutcome: {
          total: simSpatial.total,
          knownSubtotal: simSpatial.knownSubtotal,
          deltaVsCurrent: deltaProj,
          missingCount: simSpatial.incompleteCount,
        },
        sharedSkuNote: '',
      };
    });

    const createdAt = nowIso();
    const reportCore = {
      reportId: `rpt-guest-${Date.now().toString(36)}`,
      studyRevision: Number(studyResult.study.revision),
      createdAt,
      title: `${zone.name} · ${surface === 'floor' ? '地面' : surface === 'wall' ? '墙面' : '吊顶'}材料比选快照 (Guest)`,
      zoneName: zone.name,
      surface,
      regionLabel: regionOpt.label || '全国基准',
      regionFactor: Number(regionOpt.factor ?? 1),
      costLens: (payload.cost_lens || 'material_only') as 'material_only' | 'installed_ref',
      anchorFillEnabled: Boolean(payload.anchor_fill_enabled),
      candidateCount: candidates.length,
      studyName: studyResult.study.name,
      asOf: studyResult.study.source.as_of || '2026-12-15',
      includePrivateLinks: Boolean(payload.include_private_links),
      includeInternalReview: Boolean(payload.include_internal_review),
      candidates,
    };
    const contentSha256 = await computeSha256Hex(JSON.stringify(reportCore));
    const frozen: FrozenReport = { ...reportCore, contentSha256 };
    frozenRecords.unshift({
      report: frozen,
      ...snapshotDependencies(studyResult),
    });
    return frozen;
  }

  async function handle(workspace: string, rawPath: string, method = 'GET', body?: unknown): Promise<unknown> {
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const [cleanPath, queryString = ''] = rawPath.split('?');
    const m = method.toUpperCase();
    const finish = (op: string, result: unknown, detail: string) => {
      const ms = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
      recordEngineEvent(op, ms, detail, 'guest');
      return result;
    };

    // 1. State & Study list
    if (cleanPath === 'state' && m === 'GET') {
      return finish('GET /state', clone(stateData), '静态访客工作区状态');
    }
    if (cleanPath === 'workbenches' && m === 'GET') {
      return finish('GET /workbenches', [], '静态访客模式');
    }
    if (cleanPath === 'poc/studies' && m === 'GET') {
      const list = workspace === 'demo'
        ? [{
            id: studyResult.study.id,
            name: `${studyResult.study.name} (42实材静态试算)`,
            revision: studyResult.study.revision,
            updated_at: studyResult.study.updated_at || nowIso(),
          }]
        : [];
      return finish('GET /poc/studies', list, `workspace=${workspace}`);
    }

    // 1b. Static vector CAD/DXF drawing view bounds (enables full 60fps interactive 4-zone floorplan in Guest Mode)
    const drawViewMatch = /^drawings\/([^/]+)\/view$/.exec(cleanPath);
    if (drawViewMatch && m === 'GET') {
      const drawingId = drawViewMatch[1];
      const drawings = (stateData.drawings || []) as AnyRecord[];
      const drawing = drawings.find((d) => String(d.id) === drawingId);
      if (!drawing) {
        throw new Error(`图纸不存在（${drawingId}）。`);
      }
      const params = new URLSearchParams(queryString);
      const expectedRevRaw = params.get('expected_revision');
      const actualRev = Number(drawing.revision || 1);
      if (expectedRevRaw !== null) {
        const expectedRev = Number(expectedRevRaw);
        if (!Number.isInteger(expectedRev) || expectedRev !== actualRev) {
          throw new Error(`图纸版本冲突（期望 v${expectedRevRaw}，当前 v${actualRev}），请刷新。`);
        }
      }
      const pts: [number, number][] = [];
      for (const r of (drawing.regions || []) as AnyRecord[]) {
        for (const pt of (r.points || []) as number[][]) {
          if (Array.isArray(pt) && pt.length >= 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
            pts.push([pt[0], pt[1]]);
          }
        }
      }
      if (pts.length === 0) {
        for (const z of (studyResult?.study?.source?.zones || []) as AnyRecord[]) {
          for (const pt of (z.points || []) as number[][]) {
            if (Array.isArray(pt) && pt.length >= 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
              pts.push([pt[0], pt[1]]);
            }
          }
        }
      }
      const xs = pts.length ? pts.map((p) => p[0]) : [0, 800];
      const ys = pts.length ? pts.map((p) => p[1]) : [0, 600];
      const rawMinX = Math.min(...xs);
      const rawMaxX = Math.max(...xs);
      const rawMinY = Math.min(...ys);
      const rawMaxY = Math.max(...ys);
      const span = Math.max(rawMaxX - rawMinX, rawMaxY - rawMinY, 100);
      const pad = Math.round(span * 0.12);
      const pageBounds = {
        page: 1,
        x_min: rawMinX - pad,
        y_min: rawMinY - pad,
        width: rawMaxX - rawMinX + pad * 2,
        height: rawMaxY - rawMinY + pad * 2,
        coordinate_system: 'source_xy_y_up',
      };
      return finish('GET /drawings/{id}/view', {
        drawing_id: drawing.id,
        revision: actualRev,
        filename: String(drawing.filename || 'guest-floorplan.dxf'),
        format: String(drawing.format || 'dxf'),
        document_id: String(drawing.document_id || ''),
        pages: [pageBounds],
        warnings: Array.isArray(drawing.warnings) ? drawing.warnings : [],
        preview_supported: true,
      }, `vector floorplan ${Math.round(pageBounds.width)}×${Math.round(pageBounds.height)}`);
    }

    // 2. Study load / create / preview / save / snapshots
    if ((cleanPath === 'poc/studies' || cleanPath === 'poc/studies/quick') && m === 'POST') {
      throw new Error('当前处于零后端静态访客模式，新建持久化本地项目需连接本地 FastAPI 服务。');
    }
    const isStudyBase = cleanPath === 'poc' || /^poc\/studies\/(?!quick$)[^/]+$/.test(cleanPath);
    if (isStudyBase && (m === 'GET' || m === 'POST')) {
      return finish(`${m} /${cleanPath}`, clone(studyResult), `v${studyResult.study.revision} · 4-tier active`);
    }
    if (isStudyBase && m === 'PATCH') {
      const payload = (body || {}) as AnyRecord;
      const updated = recompute(payload.changes || studyResult.study.changes, true);
      return finish('PATCH /poc', clone(updated), `v${updated.study.revision} · known=${updated.spatial.knownSubtotal}`);
    }
    if (/^(?:poc|poc\/studies\/[^/]+)\/preview$/.test(cleanPath) && m === 'POST') {
      const payload = (body || {}) as AnyRecord;
      const preview = recompute(payload.changes || studyResult.study.changes, false);
      return finish('POST /preview', clone(preview), `DecimalValue 同构预演 · known=${preview.spatial.knownSubtotal}`);
    }
    if (/^(?:poc|poc\/studies\/[^/]+)\/snapshots$/.test(cleanPath) && m === 'POST') {
      const payload = (body || {}) as AnyRecord;
      const snaps = (studyResult.study.snapshots = studyResult.study.snapshots || []);
      snaps.unshift({
        id: `snap-guest-${Date.now().toString(36)}`,
        name: payload.name || `方案快照 #${snaps.length + 1}`,
        created_at: nowIso(),
        revision: studyResult.study.revision,
        changes: clone(studyResult.study.changes),
        spatial_summary: clone(studyResult.spatial_summary),
      });
      studyResult.study.revision = Number(studyResult.study.revision || 1) + 1;
      return finish('POST /snapshots', clone(studyResult), `已存方案快照 v${studyResult.study.revision}`);
    }

    // 3. Materials: calibration, knowledge stats, discover, substitutes, RAG, commit, patch
    if (/^(?:poc|poc\/studies\/[^/]+)\/materials\/price-calibration$/.test(cleanPath) && m === 'GET') {
      return finish('GET /price-calibration', clone(priceCalibration), `${(priceCalibration.regions || []).length} regions`);
    }
    if (/^(?:poc|poc\/studies\/[^/]+)\/materials\/knowledge\/stats$/.test(cleanPath) && m === 'GET') {
      const stats = clone(knowledgeStats);
      if (stats.providers) stats.providers.freeZeroKeyMode = true;
      return finish('GET /knowledge/stats', stats, '42 real SKUs ready');
    }
    if (/^(?:poc|poc\/studies\/[^/]+)\/materials\/discover\/jobs$/.test(cleanPath) && m === 'GET') {
      return [];
    }
    if (/^(?:poc|poc\/studies\/[^/]+)\/materials\/discover$/.test(cleanPath) && m === 'POST') {
      const q = (body || {}) as AnyRecord;
      const surface = (q.surface === 'wall' || q.surface === 'ceiling' ? q.surface : 'floor') as 'floor' | 'wall' | 'ceiling';
      const brief = String(q.brief || '').trim().toLowerCase();
      const limit = Math.min(100, Number(q.limit || 100));
      const baseList = catalogBySurface[surface] || [];
      const filtered = !brief
        ? baseList
        : baseList.filter(c => {
            const hay = [c.name, c.brand, c.sku, c.spec, c.materialType, c.fireRating, c.slipGrade, c.notes, c.priceBasis]
              .filter(Boolean).join(' ').toLowerCase();
            return brief.split(/\s+/).every(tok => hay.includes(tok));
          });
      return finish('POST /discover', {
        items: clone(filtered.slice(0, limit)),
        source: 'Static Guest 42 实材快照',
        note: '零后端静态试用模式（已预载 42 条 Phase 1 真实 SKU；联网爬网与云端 PDF 抽取需本地 FastAPI）',
        detectedBrand: null,
        crossSurfaceHits: [],
        parsedIntent: { chips: [] },
        liveMeta: {
          available: false,
          providers: [],
          triggered: false,
          cacheHit: true,
          provider: 'static-guest',
          searchQueries: [],
          checkedAt: '2026-12-15',
          addedCount: 0,
          verifiedUrlCount: 0,
          droppedUrlCount: 0,
          error: null,
        },
      }, `${surface} · ${filtered.length} hits`);
    }
    if (/^(?:poc|poc\/studies\/[^/]+)\/materials\/substitutes$/.test(cleanPath) && m === 'POST') {
      const q = (body || {}) as AnyRecord;
      const surface = (q.surface === 'wall' || q.surface === 'ceiling' ? q.surface : 'floor') as 'floor' | 'wall' | 'ceiling';
      const target = cardIndex.get(String(q.material_id)) ?? catalogBySurface[surface]?.[0];
      const targetAnchor = Number(target?.priceAnchor?.anchorM2 ?? target?.unitPrice ?? 150);
      const maxRatio = Number(q.max_ratio ?? 0.85);
      const subs = (catalogBySurface[surface] || [])
        .filter(c => c.id !== target?.id)
        .filter(c => {
          const a = Number(c.priceAnchor?.anchorM2 ?? c.unitPrice ?? 0);
          return a > 0 && a <= targetAnchor * maxRatio;
        })
        .slice(0, Number(q.limit ?? 6));
      return finish('POST /substitutes', { target: clone(target), targetNormM2: targetAnchor, items: clone(subs) }, `${subs.length} substitutes`);
    }
    if (/^(?:poc|poc\/studies\/[^/]+)\/materials\/rag\/query$/.test(cleanPath) && m === 'POST') {
      const q = (body || {}) as AnyRecord;
      const rag = runOfflineRag(String(q.query || ''), Number(q.top_k || 5), typeof q.surface === 'string' ? q.surface : null);
      return finish('POST /rag/query', rag, `${rag.abstained ? `ABSTAIN(${rag.abstentionReason})` : `${rag.candidates.length} hits`} · ${rag.trace.latencyMs}ms`);
    }
    if (/^(?:poc|poc\/studies\/[^/]+)\/materials$/.test(cleanPath) && m === 'POST') {
      const payload = (body || {}) as AnyRecord;
      const mats: AnyRecord[] = Array.isArray(payload.materials) ? payload.materials : [];
      const next = clone(studyResult);
      const addedIds: string[] = [];
      for (const item of mats) {
        const cid = String(item?.material_id ?? item?.id ?? '');
        const full = cardIndex.get(cid) ?? (item?.name ? item : null);
        if (!full) continue;
        ensureCardRegistered(next, full);
        addedIds.push(full.id);
      }
      if (payload.compare) {
        const curCompare: string[] = Array.isArray(next.study.compare_ids) ? [...next.study.compare_ids] : [];
        for (const id of addedIds) {
          if (!curCompare.includes(id)) curCompare.push(id);
        }
        next.study.compare_ids = curCompare.slice(-4);
      }
      if (payload.apply && addedIds.length > 0) {
        const targetZone = payload.zone_id || next.study.changes.selected_zone;
        const firstCard = cardIndex.get(addedIds[0]);
        if (firstCard?.domain === 'floor' && targetZone) {
          next.study.changes.assignments[targetZone] = addedIds[0];
        }
      }
      studyResult = next;
      const updated = recompute(next.study.changes, true);
      return finish('POST /materials', clone(updated), `committed ${addedIds.length} card(s) -> v${updated.study.revision}`);
    }
    const patchMatMatch = cleanPath.match(/^(?:poc|poc\/studies\/[^/]+)\/materials\/([^/]+)$/);
    if (patchMatMatch && m === 'PATCH') {
      const mid = decodeURIComponent(patchMatMatch[1]);
      const patch = (body || {}) as AnyRecord;
      const next = clone(studyResult);
      const card = next.study.pool_materials?.[mid] ?? clone(cardIndex.get(mid));
      if (!card) throw new Error('静态访客模式下未找到该材料。');
      if ('unit_price' in patch) {
        if (patch.unit_price === null || patch.unit_price === '') {
          card.unitPrice = null;
          card.priceTier = null;
          card.priceCleared = true;
          card.priceRangeLow = null;
          card.priceRangeHigh = null;
          card.priceBasis = '待询价';
        } else {
          card.unitPrice = Number(patch.unit_price);
          card.priceTier = 'trial';
          card.priceCleared = false;
          card.priceRangeLow = null;
          card.priceRangeHigh = null;
          card.priceBasis = '手动录入价';
          card.priceQuotes = [];
        }
      }
      if ('pack_size' in patch && patch.pack_size !== undefined) {
        card.packSizeM2 = patch.pack_size === null || patch.pack_size === '' ? null : Number(patch.pack_size);
      }
      if ('spec' in patch && typeof patch.spec === 'string') {
        card.spec = patch.spec;
      }
      ensureCardRegistered(next, card);
      studyResult = next;
      const updated = recompute(next.study.changes, true);
      return finish('PATCH /materials', { ...clone(updated), material: clone(card) }, `edited ${mid} -> v${updated.study.revision}`);
    }

    // 4. Frozen reports & freshness evaluation
    if (/^(?:poc|poc\/studies\/[^/]+)\/reports$/.test(cleanPath) && m === 'GET') {
      const summaries: ReportSummary[] = frozenRecords.map(rec => ({
        reportId: rec.report.reportId,
        studyRevision: rec.report.studyRevision,
        createdAt: rec.report.createdAt,
        title: rec.report.title,
        zoneName: rec.report.zoneName,
        surface: rec.report.surface,
        regionLabel: rec.report.regionLabel,
        regionFactor: rec.report.regionFactor,
        costLens: rec.report.costLens,
        anchorFillEnabled: rec.report.anchorFillEnabled,
        candidateCount: rec.report.candidateCount,
        ...evaluateFreshness(rec),
      }));
      return finish('GET /reports', { reports: summaries }, `${summaries.length} frozen report(s)`);
    }
    if (/^(?:poc|poc\/studies\/[^/]+)\/reports$/.test(cleanPath) && m === 'POST') {
      const created = await buildFrozenReport((body || {}) as AnyRecord);
      return finish('POST /reports', clone(created), `froze ${created.reportId} (${created.contentSha256.slice(0, 10)})`);
    }
    const repGetMatch = cleanPath.match(/^(?:poc|poc\/studies\/[^/]+)\/reports\/([^/]+?)(?:\/(freshness))?$/);
    if (repGetMatch && m === 'GET') {
      const rid = decodeURIComponent(repGetMatch[1]);
      const isFreshnessOnly = repGetMatch[2] === 'freshness';
      const rec = frozenRecords.find(r => r.report.reportId === rid);
      if (!rec) throw new Error('未找到该冻结报告快照。');
      const fresh = evaluateFreshness(rec);
      if (isFreshnessOnly) {
        return finish('GET /reports/freshness', { reportId: rid, ...fresh }, fresh.freshnessStatus || 'FRESH');
      }
      const includeFresh = queryString.includes('include_freshness=true');
      return finish('GET /reports/{id}', includeFresh ? { ...clone(rec.report), ...fresh } : clone(rec.report), `immutable replay ${rid}`);
    }

    // 5. Explicitly disclose server-only features in static guest mode
    throw new Error('当前处于零后端静态访客模式，该操作（本机 CAD/PDF 解析或联网爬网）需连接本地 FastAPI 服务。');
  }

  return {
    handle,
    getBundleMeta: () => ({
      realSkuCount: initialBundle.realSkuCount,
      realSkuTierCounts: initialBundle.realSkuTierCounts,
      benchmarks: initialBundle.benchmarks ?? DEFAULT_BENCHMARKS,
    }),
  };
}

let guestActive = false;
let guestReason: string | null = null;
let runtimePromise: Promise<ReturnType<typeof createGuestRuntime>> | null = null;

export function isGuestForced(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const params = new URLSearchParams(window.location.search);
    return params.get('guest') === '1' || params.get('demo') === 'static';
  } catch {
    return false;
  }
}

export function isGuestModeActive(): boolean {
  if (guestActive) return true;
  if (isGuestForced()) {
    guestActive = true;
    guestReason = 'URL 参数显式开启 Static Guest Demo';
    setInspectabilityRuntime('guest', { guestReason });
    return true;
  }
  return false;
}

export function activateGuestMode(reason: string): void {
  guestActive = true;
  guestReason = reason;
  setInspectabilityRuntime('guest', { guestReason });
}

export function buildGuestFloorplanPreviewUrl(
  drawing: { regions?: Array<{ points?: number[][] }>; filename?: string },
  bounds: { x_min: number; y_min: number; width: number; height: number; coordinate_system: string },
): string {
  const xMin = Number.isFinite(bounds.x_min) ? bounds.x_min : 0;
  const yMin = Number.isFinite(bounds.y_min) ? bounds.y_min : 0;
  const w = Number.isFinite(bounds.width) && bounds.width > 0 ? bounds.width : 1000;
  const h = Number.isFinite(bounds.height) && bounds.height > 0 ? bounds.height : 1000;
  const toSvg = (pt: number[]): [number, number] => [
    pt[0] - xMin,
    bounds.coordinate_system === 'source_xy_y_up' ? yMin + h - pt[1] : pt[1] - yMin,
  ];
  const regions = (drawing.regions || [])
    .map((r) => (Array.isArray(r.points) ? r.points.filter((pt) => Array.isArray(pt) && pt.length >= 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) : []))
    .filter((pts) => pts.length >= 3);
  const allPts: [number, number][] = [];
  const roomPaths = regions
    .map((pts) => {
      const mapped = pts.map(toSvg);
      allPts.push(...mapped);
      const d = mapped.map(([x, y], idx) => `${idx === 0 ? 'M' : 'L'}${x.toFixed(2)},${y.toFixed(2)}`).join(' ') + ' Z';
      return `<path d="${d}" fill="rgba(100,116,139,0.05)" stroke="#5b6775" stroke-width="1.6" vector-effect="non-scaling-stroke"/>`;
    })
    .join('');

  let shellRect = '';
  let gridLines = '';
  if (allPts.length >= 3) {
    const minX = Math.min(...allPts.map((p) => p[0]));
    const maxX = Math.max(...allPts.map((p) => p[0]));
    const minY = Math.min(...allPts.map((p) => p[1]));
    const maxY = Math.max(...allPts.map((p) => p[1]));
    const wall = Math.max(Math.min(w, h) * 0.012, 4);
    shellRect =
      `<rect x="${(minX - wall).toFixed(2)}" y="${(minY - wall).toFixed(2)}" width="${(maxX - minX + wall * 2).toFixed(2)}" height="${(maxY - minY + wall * 2).toFixed(2)}" fill="none" stroke="#334155" stroke-width="2.4" vector-effect="non-scaling-stroke"/>` +
      `<rect x="${(minX - wall * 1.9).toFixed(2)}" y="${(minY - wall * 1.9).toFixed(2)}" width="${(maxX - minX + wall * 3.8).toFixed(2)}" height="${(maxY - minY + wall * 3.8).toFixed(2)}" fill="none" stroke="#94a3b8" stroke-width="0.8" stroke-dasharray="4 4" vector-effect="non-scaling-stroke"/>`;

    const ticks = [0.25, 0.5, 0.75];
    gridLines = ticks
      .map((t) => {
        const gx = minX + (maxX - minX) * t;
        const gy = minY + (maxY - minY) * t;
        return (
          `<line x1="${gx.toFixed(1)}" y1="${(minY - wall * 3.2).toFixed(1)}" x2="${gx.toFixed(1)}" y2="${(maxY + wall * 3.2).toFixed(1)}" stroke="#94a3b8" stroke-opacity="0.22" stroke-width="0.7" stroke-dasharray="3 5" vector-effect="non-scaling-stroke"/>` +
          `<line x1="${(minX - wall * 3.2).toFixed(1)}" y1="${gy.toFixed(1)}" x2="${(maxX + wall * 3.2).toFixed(1)}" y2="${gy.toFixed(1)}" stroke="#94a3b8" stroke-opacity="0.22" stroke-width="0.7" stroke-dasharray="3 5" vector-effect="non-scaling-stroke"/>`
        );
      })
      .join('');
  }

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w.toFixed(2)} ${h.toFixed(2)}" width="1200" height="${Math.round((1200 * h) / w)}">` +
    `<g>${gridLines}${shellRect}${roomPaths}</g>` +
    `</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function resetGuestRuntimeForTests(): void {
  guestActive = false;
  guestReason = null;
  runtimePromise = null;
}

async function getBrowserGuestRuntime() {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const base = typeof document !== 'undefined' ? document.baseURI : 'http://localhost/';
      const bundleUrl = new URL('data/guest_demo_bundle_v1.json', base).toString();
      const res = await fetch(bundleUrl);
      if (!res.ok) throw new Error(`静态演示包加载失败 (HTTP ${res.status})`);
      const bundle = (await res.json()) as GuestDemoBundle;
      const runtime = createGuestRuntime(bundle);
      const meta = runtime.getBundleMeta();
      setInspectabilityRuntime('guest', {
        guestReason: guestReason || '未检测到本地 FastAPI，已自动切换零后端 Static Guest Demo',
        realSkuCount: meta.realSkuCount,
        realSkuTierCounts: meta.realSkuTierCounts,
        benchmarks: meta.benchmarks,
      });
      return runtime;
    })();
  }
  return runtimePromise;
}

export async function handleGuestRequest<T>(
  workspace: string,
  path: string,
  method = 'GET',
  body?: unknown,
): Promise<T> {
  const runtime = await getBrowserGuestRuntime();
  return (await runtime.handle(workspace, path, method, body)) as T;
}
