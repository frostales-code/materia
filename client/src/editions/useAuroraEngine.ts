import { hasOpenOverlay } from './overlayGuard';
import { compareSelection } from './compareSelection';
import { procurementStats } from '@/spatialCost';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { HttpError, LOCAL_ENGINE_ERROR, RequestInterruptedError, registerGuestFallback, request, requestServerExport, url } from '@/api';
import { guestUnavailable, providerCapabilities } from './providerCapabilities';
import { activateGuestMode, handleGuestRequest, isGuestModeActive } from './guestProvider';
import { trackFunnelEvent } from './telemetry';

registerGuestFallback({
  isActive: isGuestModeActive,
  activate: activateGuestMode,
  handle: handleGuestRequest,
});
import type { LiveGeometryCommit, LiveGeometryFrame } from '@/DrawingSurface';
import {
  DEFAULT_FLOOR_SPLICE_DETAIL_ID,
  DEFAULT_WALL_FLOOR_DETAIL_ID,
  DEFAULT_WALL_MATERIAL_ID,
  SPATIAL_CATALOG,
  PRICE_TIER_LABEL,
  type PriceTier,
} from '@/detailLibrary';
import { spatialPolygonArea, type CeilingConfig, type LaborConfig, type SpatialConfig, type SpatialEstimate, type SpatialInputs, type SpliceConfig, type Surface, type WallConfig } from '@/spatialCost';
import {
  buildLockedConstants,
  evaluateFastCalc,
  evaluateSpatialComposite,
  formatAreaForBackend,
  formatMoneyFast,
  formatQtyFast,
  type FastCalcSnapshot,
  type FloorCandidateRef,
  type Point2D,
  type RoomSpliceConfig,
  type RoomWallConfig,
  type StudySelectionSnapshot,
} from '@/fastCalc';
import { inspectSnapshot, type CatalogSnapshot } from '@/PocCatalog';
import { sameChanges as same } from '@/pocChanges';
import type { Context, State, Workspace } from '@/types';
import type { WorkbenchBoard, WorkbenchResponse } from '@/workbenchTypes';
import { involves } from '../lib/constraintSolver';
import { cadFeedback, cadOptions, type CadOptions, type CadCleanupReport, authoringZones, canPromote, editRooms, geometryHistory, crateShare, scaleFromCalibration, startCanvas, updateCanvas,
  type CadPreviewResult, type CanvasZone, type Calibration, type Floorplan, type PlanPage, type StudyCanvas } from './studyCanvas';
import { SPATIAL_SPECIMEN_PACK } from '@/spatial3d/materialSpecimens';
import { buildClientWallTopology } from '@/spatial3d/wallTopology';
import type { CapturedSpatialPasses } from '@/spatial3d/capture';
import type { CameraPreset, MagicRoomCandidate, Opening, RenderFreshness, Spatial3D, SpatialRenderSnapshot, UnitOverride } from '@/spatial3d/types';
import { AUTHENTIC_TILE_COLORS, catalogToCard, formatAreaDisplay, JOINT_NOTES, type NovaCard as BaseCard } from '@/nova/novaShared';
import { fmtArea, fmtMoney } from './fmt';
import { createCrateCrossingTracker, setDatumInteractionLock } from './edition-b/datumMotion';

export type MaterialSurface = 'floor' | 'wall' | 'ceiling';
export type NovaFinish = {
  id: string;
  label: string;
  code?: string;
  color: string;
  grain: 'matte' | 'speckle' | 'ribbed' | 'gloss' | 'wood';
  slipGrade?: string;
  feelNote?: string;
};
export type NovaPriceQuote = {
  id: string;
  priceKind: 'vendor_quote' | 'manufacturer_list' | 'gov_info' | 'bid_line' | 'retail_snapshot';
  amount?: number | null;
  priceLow?: number | null;
  priceHigh?: number | null;
  priceUnit: string;
  currency?: string;
  region?: string;
  quotedOn?: string;
  validUntil?: string | null;
  taxMode?: 'included' | 'excluded' | 'unknown';
  sourceLabel?: string;
  sourceUrl?: string | null;
  comparableM2?: boolean;
  note?: string;
};
export type NovaEvidenceConflict = {
  field: string;
  values?: string[];
  note: string;
  sourceUrl?: string;
};
export type AnchorTier =
  | 'sku_verified'
  | 'sku_converted'
  | 'market_quote'
  | 'gov_info'
  | 'category_baseline'
  | 'surface_reserve';
export type PriceScope = 'material_only' | 'with_subframe' | 'installed';
export type CostLensId = 'material_only' | 'installed_ref';
export type PriceRegionOption = {
  id: string;
  label: string;
  factor: number;
  note?: string;
};
export type PriceAnchor = {
  anchorTier: AnchorTier;
  lowM2: number;
  anchorM2: number;
  highM2: number;
  installAddonM2: number;
  subframeOffsetM2?: number;
  scope: PriceScope;
  taxMode: 'included' | 'excluded' | 'mixed';
  scalableByRegion: boolean;
  categoryKey: string;
  categoryLabel: string;
  basisLabel: string;
  formulaNote?: string | null;
  sourceUrl?: string | null;
  evidenceCount: number;
};
export type SubstituteMeta = {
  savingPerM2: number;
  savingPct: number;
  scopeComparable: boolean;
  scopeNote?: string | null;
  safetyParity: 'kept' | 'verify' | 'downgrade';
  tradeoffNote: string;
};
export type DesignerIntentChip = {
  kind: 'scene' | 'look' | 'performance' | 'budget';
  label: string;
  detail: string;
};

export const DEFAULT_PRICE_REGIONS: PriceRegionOption[] = [
  { id: 'national', label: '全国基准', factor: 1.0, note: '全国工程主材中位基准' },
  { id: 'prd_gz_sz', label: '广深珠三角', factor: 1.02, note: '对齐广州造价站及珠三角市场' },
  { id: 'jjj_bj_tj', label: '京津冀', factor: 1.06, note: '京津冀公建及商业室内系数' },
  { id: 'yrd_sh_hz', label: '江浙沪长三角', factor: 1.05, note: '沪杭苏长三角市场系数' },
  { id: 'cy_cd_cq', label: '成渝华中', factor: 0.94, note: '成渝及华中核心城市系数' },
  { id: 'tier23_other', label: '二三线城市', factor: 0.9, note: '一般地级市参考系数' },
];

function normalizeAnchorBasisLabel(pa: PriceAnchor): string {
  switch (pa.anchorTier) {
    case 'sku_verified':
      return '已填实价';
    case 'sku_converted':
      return '官网规格折算价';
    case 'market_quote':
      return '市场参考区间';
    case 'gov_info':
      return '市政信息价参考';
    case 'category_baseline':
    case 'surface_reserve':
      return '同类市场区间';
    default:
      return pa.basisLabel || '市场参考区间';
  }
}

export function resolveCalibratedAnchor(
  pa: PriceAnchor | undefined | null,
  regionFactor = 1.0,
  costLens: CostLensId = 'material_only',
): { lowM2: number; anchorM2: number; highM2: number; addonM2: number; basisLabel: string; anchorTier: AnchorTier } | null {
  if (!pa || !(pa.anchorM2 > 0)) return null;
  const scale = pa.scalableByRegion ? regionFactor : 1.0;
  const addon = costLens === 'installed_ref' && pa.scope !== 'installed' ? (pa.installAddonM2 || 0) * regionFactor : 0;
  const lowM2 = Math.round((pa.lowM2 * scale + addon) * 10) / 10;
  const anchorM2 = Math.round((pa.anchorM2 * scale + addon) * 10) / 10;
  const highM2 = Math.round((pa.highM2 * scale + addon) * 10) / 10;
  return {
    lowM2,
    anchorM2,
    highM2,
    addonM2: Math.round(addon * 10) / 10,
    basisLabel: normalizeAnchorBasisLabel(pa),
    anchorTier: pa.anchorTier,
  };
}

export function fallbackAnchorFor(card: {
  domain?: MaterialSurface;
  unitPrice?: number | null;
  materialType?: string;
  name?: string;
  priceBasis?: string;
  priceAnchor?: PriceAnchor;
}): PriceAnchor {
  if (card.priceAnchor) return card.priceAnchor;
  const hay = `${card.materialType || ''} ${card.name || ''}`;
  const isPaint = /漆|涂料|paint/i.test(hay);
  const isWood = /木|竹|wood/i.test(hay);
  const isCeil = card.domain === 'ceiling';
  const anchorM2 = isPaint ? 32 : isWood ? 185 : isCeil ? 78 : 96;
  const lowM2 = Math.round(anchorM2 * 0.68);
  const highM2 = Math.round(anchorM2 * 1.55);
  return {
    anchorTier: 'category_baseline',
    lowM2,
    anchorM2,
    highM2,
    installAddonM2: isPaint ? 38 : isWood ? 85 : isCeil ? 45 : 65,
    scope: 'material_only',
    taxMode: 'mixed',
    scalableByRegion: true,
    categoryKey: `${card.domain ?? 'floor'}_baseline`,
    categoryLabel: card.materialType || '同类市场区间',
    basisLabel: '同类市场区间',
    evidenceCount: 0,
  };
}

export type NovaCard = Omit<BaseCard, 'domain' | 'sourceKind' | 'fireEvidence' | 'slipEvidence' | 'finishes'> & {
  ocr_warning?: string;
  domain: MaterialSurface;
  sourceKind: BaseCard['sourceKind'] | 'intake' | 'web_manufacturer' | 'pdf_knowledge' | 'open_epd' | 'team_private';
  provenance?: Record<string, { state: 'vision' | 'researched' | 'pending'; basis: string }>;
  matchTier?: 'exact' | 'quote' | 'alternative';
  matchGaps?: string[];
  referenceBasis?: string;
  referenceKind?: 'category_reference';
  categoryReference?: { spec?: string; packSizeM2?: number | null; packUnit?: string; sourceUrl?: string };
  nrc?: string | null;
  moduleSize?: string;
  coverage?: string | null;
  surfaceHint?: MaterialSurface | null;
  sourceUrl?: string | null;
  materialComposition?: string;
  priceSourceUrl?: string | null;
  priceTier?: PriceTier | null;
  priceRangeLow?: number | null;
  priceRangeHigh?: number | null;
  priceQuotes?: NovaPriceQuote[];
  priceAnchor?: PriceAnchor;
  substituteMeta?: SubstituteMeta;
  packSizeDerived?: boolean;
  packSizeFormula?: string | null;
  packPiecesPerBox?: number | null;
  evidenceConflicts?: NovaEvidenceConflict[];
  pdfEvidence?: import("./pdfCatalog").PdfEvidence;
  brochureUrl?: string | null;
  brochureTitle?: string | null;
  fireEvidence?: string;
  slipEvidence?: string;
  fireStandard?: string | null;
  fireCite?: string | null;
  fireCiteUrl?: string | null;
  slipCite?: string | null;
  finishes?: NovaFinish[];
  epdNode?: string | null;
  epdGwpA1A3?: number | null;
  epdUnit?: string | null;
  grammage?: string | null;
  bsddUris?: Record<string, string>;
};
export type IntakeReview = { name: string; spec: string; surface: MaterialSurface; pack_size: string | null; unit_price: string | null };
export type Measure = { quantity: string | null; confirmed: boolean; note: string };
export type Changes = {
  measurements: Record<string, Measure>;
  assignments: Record<string, string>;
  budget: string | null;
  selected_zone: string;
  canvas?: StudyCanvas;
  spatial_config?: SpatialConfig;
};
type MaterialBinding = { zoneId: string; surface: MaterialSurface; materialId: string };
const bindingError = '返回的分区材料与所选材料不一致，请重新载入试算后核对。';

function hasMaterialBinding(changes: Changes, { zoneId, surface, materialId }: MaterialBinding) {
  if (surface === 'floor') return changes.assignments[zoneId] === materialId;
  const selected = changes.spatial_config?.[surface === 'wall' ? 'walls' : 'ceilings'][zoneId];
  return selected?.enabled === true && selected.materialId === materialId;
}

export type Study = {
  id: string;
  revision: number;
  name?: string;
  kind?: string;
  source: WorkbenchBoard;
  source_workspace?: Workspace;
  floorplan?: Floorplan | null;
  scale_factor?: string | null;
  catalog_version?: string;
  pool_materials?: Record<string, NovaCard>;
  compare_ids?: string[];
  pool_floor_selections?: Record<string, Pick<StudySelectionSnapshot, 'material' | 'quote'>>;
  changes: Changes;
  snapshots?: ArchiveSnapshot[];
  selections?: Record<string, StudySelectionSnapshot>;
  default_selection?: string;
  baseline_assignments?: Record<string, string>;
  provenance?: { drawings?: { id: string; revision: number; scale_factor?: string | null; filename?: string }[] };
  catalog_snapshots?: Record<string, CatalogSnapshot>;
};
export type StudyResult = {
  study: Study;
  baseline: WorkbenchResponse;
  replacement: WorkbenchResponse;
  difference: string | null;
  spatial: SpatialEstimate;
  spatial_inputs: SpatialInputs;
  spatial_summary: SchemeSummary;
  baseline_spatial_summary: SchemeSummary;
};
export type StudyListItem = { id: string; name: string; revision: number; workspace: Workspace };
export type StudyTarget = { kind: 'legacy' } | { kind: 'confirmed'; workspace: Workspace; studyId: string };

export interface MaterialEditPatch {
  name?: string;
  brand?: string;
  material_type?: string;
  spec?: string;
  thickness?: string;
  pack_size?: number | null;
  pack_unit?: string | null;
  unit_price?: number | null;
  fire_class?: 'A' | 'B1' | 'unknown';
  fire_rating?: string;
  slip_grade?: 'R9' | 'R10' | 'R11' | 'R12' | 'unknown';
  nrc?: number | null;
  notes?: string;
}

export type RealmMode = 'studio' | 'archive';
export type StudioTab = 'plan' | 'compare' | 'discover' | 'schedule' | 'tectonic';
export type CanvasViewMode = '2d' | '3d' | 'split';
export type RightTab = 'floor' | 'wall' | 'ceiling' | 'prov';
export type CompareScope = 'micro' | 'macro';
export type SyncState = 'idle' | 'syncing' | 'synced';

export type SchemeSummary = {
  grand_total: string | null;
  known_subtotal: string;
  unpriced_count: number;
  incomplete_count: number;
  labor_enabled: boolean;
  layers: SpatialEstimate['layers'];
  surfaces: Record<Surface, string>;
  surface_breakdown: SpatialEstimate['surfaces'];
  zone_count: number;
  zones: {
    id: string;
    name: string;
    area_m2: string | null;
    floor_material: string | null;
    floor_amount: string | null;
    wall_material: string | null;
    ceiling_material: string | null;
    total: string | null;
    known_subtotal: string;
  }[];
};

export type ArchiveSnapshot = {
  id: string;
  label: string;
  note: string | null;
  created_at: string;
  source_revision: number;
  summary: SchemeSummary;
};

export interface RevisionSnapshot {
  key: string;
  tag: string;
  targetValue: string;
  studyId: string;
  revision: number;
  label: string;
  date: string;
  grandTotal: number | null;
  diffVsBaseline: number | null;
  assignments: Record<string, string>;
  drawingsCount: number;
  summary: string;
}

const TIMEOUT = 15000;
const DEBOUNCE = 300;
const emptyState: State = {
  materials: [],
  quotes: [],
  suppliers: [],
  projects: [],
  documents: [],
  drawings: [],
  sources: [],
  audit: [],
  capabilities: {},
};

export const moneyFmt = (v: string | number | null | undefined) =>
  v == null ? '待完整计价' : fmtMoney(v, 2);

export const qtyFmt = (v: string | null | undefined) =>
  v == null ? '待确认' : Number(v).toLocaleString('zh-CN', { maximumFractionDigits: 2 });

const pricingKey = (v: Changes | null) => (v ? JSON.stringify([v.measurements, v.assignments, v.budget, v.canvas, v.spatial_config]) : '');

const errorText = (e: unknown) => {
  const m = e instanceof Error ? e.message : String(e);
  return /Failed to fetch|Load failed|NetworkError/i.test(m) ? '本地服务连接失败，草稿已保留。' : m;
};

export const defaultWallConfig = (): RoomWallConfig => ({
  enabled: false,
  materialId: DEFAULT_WALL_MATERIAL_ID,
  heightM: 2.8,
  openingDeductionM2: 2.1,
  detailId: DEFAULT_WALL_FLOOR_DETAIL_ID,
});

export const defaultSpliceConfig = (sec: string): RoomSpliceConfig => ({
  enabled: false,
  axis: 'x',
  ratio: 0.55,
  secondaryMaterialId: sec,
  detailId: DEFAULT_FLOOR_SPLICE_DETAIL_ID,
});

const emptyConfig: SpatialConfig = { walls: {}, splices: {}, ceilings: {}, labor: SPATIAL_CATALOG.defaults.labor };
const emptyInputs: SpatialInputs = { catalog: SPATIAL_CATALOG, scales: {}, floorRules: {} };
const emptySpatial = evaluateSpatialComposite([{ measurements: {}, assignments: {}, budget: null, spatial_config: emptyConfig }, [], emptyInputs]);
export const spatialSummary = (value: SpatialEstimate) => value.total != null ? '方案总额'
  : value.unpricedCount ? `已知小计 · 含 ${value.unpricedCount} 项待补价` : '已知小计 · 费用待确认';
export const spatialMoney = (subtotal: { total: string | null; knownSubtotal: string; unpricedCount: number }, showKnown = false) =>
  subtotal.total != null ? moneyFmt(subtotal.total)
    : showKnown && Number(subtotal.knownSubtotal) > 0 ? moneyFmt(subtotal.knownSubtotal)
    : subtotal.unpricedCount ? '待补价' : '待确认';

export function boxesLine(snap: FastCalcSnapshot | null, result: StudyResult | null, scheme: 'baseline' | 'replacement') {
  if (snap) {
    const s = snap[scheme];
    return s.totalBoxes == null || s.totalPurchaseQty == null
      ? '含未知包装'
      : `${Math.round(s.totalBoxes)} 箱 · ${s.totalPurchaseQty.toFixed(1)} m²`;
  }
  if (!result) return '';
  const groups = result[scheme].computed.estimate.groups as Array<{ pack_count?: string | null; purchase_quantity?: string | null }>;
  let boxes = 0;
  let purchase = 0;
  for (const g of groups) {
    if (g.pack_count == null || g.purchase_quantity == null) return '含未知包装';
    boxes += Number(g.pack_count);
    purchase += Number(g.purchase_quantity);
  }
  return groups.length ? `${Math.round(boxes)} 箱 · ${purchase.toFixed(1)} m²` : '';
}

export function spatialCrates(estimate: SpatialEstimate, zoneId: string, surface: MaterialSurface = 'floor') {
  const groups = estimate.rows.filter(row => row.layer === 'material' && row.surface === surface);
  const counts = new Map<string, number>();
  const roomUnits = new Set<string>();
  let total = 0, purchase = 0, share = 0;
  for (const row of groups) {
    purchase += Number(row.purchaseQuantity ?? 0);
    if (row.packUnit === 'm²(净量)') continue;
    const boxes = Number(row.packCount ?? 0);
    const unit = row.packUnit?.match(/箱|桶|组|张|包/)?.[0] ?? '包';
    counts.set(unit, (counts.get(unit) ?? 0) + boxes);
    if (row.zoneIds.includes(zoneId)) roomUnits.add(unit);
    total += boxes;
    const net = Number(row.netQuantity ?? 0);
    if (net > 0) share += boxes * Number(row.zoneNetQuantities[zoneId] ?? 0) / net;
  }
  const incomplete = groups.some(row => row.packCount == null && row.packUnit !== 'm²(净量)');
  const allNetEst = groups.length > 0 && counts.size === 0 && !incomplete;
  return {
    total,
    boxes: Math.round(share),
    dots: total && share > 0 ? Math.max(1, Math.round(24 * share / total)) : 0,
    roomLabel: groups.some(row => row.zoneIds.includes(zoneId) && row.packCount == null && row.packUnit !== 'm²(净量)')
      ? '本区包装待核'
      : groups.some(row => row.zoneIds.includes(zoneId) && row.packUnit === 'm²(净量)') && Math.round(share) === 0
        ? '本区按净量预估'
        : `本区 ${Math.round(share)} ${roomUnits.size === 1 ? [...roomUnits][0] : '包'}`,
    line: incomplete
      ? '含未知包装'
      : allNetEst
        ? `按工程量预估 · ${purchase.toFixed(2)} m²`
        : groups.length
          ? `${[...counts].map(([unit, n]) => `${n} ${unit}`).join(' + ')} · ${purchase.toFixed(1)} m²`
          : '未计入',
  };
}

const STUDY_KEY = 'aurora.edition-a.study';

function readTarget(): StudyTarget {
  try {
    const value = JSON.parse(sessionStorage.getItem(STUDY_KEY) ?? localStorage.getItem(STUDY_KEY) ?? 'null');
    if (value?.kind === 'confirmed' && ['demo', 'local'].includes(value.workspace) && typeof value.studyId === 'string') return value;
  } catch { /* storage may be unavailable */ }
  return { kind: 'legacy' };
}

export function useAuroraEngine(canvasEnabled = false) {
  const [target, setTarget] = useState<StudyTarget>(() => canvasEnabled ? readTarget() : { kind: 'legacy' });
  const [studies, setStudies] = useState<StudyListItem[]>([]);
  const [loaded, setLoaded] = useState<StudyResult | null>(null);
  // Every study write and export requires this committed, identity-checked snapshot.
  const saved = target.kind === 'confirmed' && loaded?.study.id !== target.studyId ? null : loaded;
  const [draft, setDraft] = useState<Changes | null>(null);
  const [preview, setPreview] = useState<StudyResult | null>(null);
  const [liveSnapshot, setLiveSnapshot] = useState<FastCalcSnapshot | null>(null);
  const [sync, setSync] = useState<SyncState>('idle');
  const [state, setState] = useState<State>(emptyState);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(false);
  const [uncertain, setUncertain] = useState<{ revision: number; changes: Changes } | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [available, setAvailable] = useState(true);
  const [attempt, setAttempt] = useState(0);

  // Navigation & UI states shared seamlessly across Edition A & Edition C
  const [realm, setRealm] = useState<RealmMode>('studio');
  const [tab, setTab] = useState<StudioTab>('plan');
  const [scheme, setScheme] = useState<'baseline' | 'replacement'>('replacement');
  const [canvasView, setCanvasView] = useState<CanvasViewMode>('2d');
  const [rightTab, setRightTab] = useState<RightTab>('floor');
  const [compareScope, setCompareScope] = useState<CompareScope>('micro');
  const [macroLeftId, setMacroLeftId] = useState('baseline');
  const [macroRightId, setMacroRightId] = useState('current');
  const [presentation, setPresentation] = useState(false);
  const [ledger3D, setLedger3D] = useState(false);

  const [area, setArea] = useState('');
  const [budget, setBudget] = useState('');
  const [formError, setFormError] = useState('');
  const [pinned, setPinned] = useState<string[]>([]);
  const pinStudy = useRef<string | null>(null);
  const pool = useMemo(() => Object.values(saved?.study.pool_materials ?? {}), [saved]);
  const [pointsByZone, setPointsByZone] = useState<Record<string, Point2D[]>>({});
  const [scaleMultiplier, setScaleMultiplier] = useState(1);

  const [snapshots, setSnapshots] = useState<RevisionSnapshot[]>([]);
  const archiveSnapshots = saved?.study.snapshots ?? [];
  const [axonYawDeg, setAxonYawDeg] = useState(34);

  // Global Price Anchor Fill & Regional/Installed Calibration Controls
  const [anchorFillEnabled, setAnchorFillState] = useState<boolean>(() => {
    try { return localStorage.getItem('aurora.anchorFillEnabled') === '1'; } catch { return false; }
  });
  const setAnchorFillEnabled = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    setAnchorFillState((prev) => {
      const val = typeof next === 'function' ? next(prev) : next;
      try { localStorage.setItem('aurora.anchorFillEnabled', val ? '1' : '0'); } catch { /* ignore */ }
      return val;
    });
  }, []);
  const [regionId, setRegionState] = useState<string>(() => {
    try { return localStorage.getItem('aurora.priceRegion') || 'national'; } catch { return 'national'; }
  });
  const setRegionId = useCallback((next: string) => {
    setRegionState(next);
    try { localStorage.setItem('aurora.priceRegion', next); } catch { /* ignore */ }
  }, []);
  const [costLens, setCostLensState] = useState<CostLensId>(() => {
    try { return localStorage.getItem('aurora.costLens') === 'installed_ref' ? 'installed_ref' : 'material_only'; } catch { return 'material_only'; }
  });
  const setCostLens = useCallback((next: CostLensId) => {
    setCostLensState(next);
    try { localStorage.setItem('aurora.costLens', next); } catch { /* ignore */ }
  }, []);
  const [regionOptions, setRegionOptions] = useState<PriceRegionOption[]>(DEFAULT_PRICE_REGIONS);
  const regionFactor = useMemo(
    () => regionOptions.find((r) => r.id === regionId)?.factor ?? 1.0,
    [regionOptions, regionId],
  );

  const opCtrl = useRef<AbortController | null>(null);
  const previewCtrl = useRef<AbortController | null>(null);
  const datumGeometryActive = useRef(false);
  const datumPreviewInterrupted = useRef(false);
  const previewTimer = useRef<number | null>(null);
  const seq = useRef(0);
  const loadSeq = useRef(0);
  const mutation = useRef(false);
  const liveTimer = useRef<number | null>(null);

  // Direct-DOM 60fps targets (zero React reconciliation during vertex drag)
  const ledgerRef = useRef<HTMLElement>(null);
  const totalAreaRef = useRef<HTMLSpanElement>(null);
  const geometryAreaRefs = useRef<Record<string, HTMLElement | null>>({});
  const geometryLabelRef = useRef<HTMLSpanElement>(null);
  const wallAreaRef = useRef<HTMLElement>(null);
  const ceilingAreaRef = useRef<HTMLElement>(null);
  const zoneAreaRefs = useRef<Record<string, HTMLElement | null>>({});
  const baselineRef = useRef<HTMLElement>(null);
  const replacementRef = useRef<HTMLElement>(null);
  const diffLabelRef = useRef<HTMLSpanElement>(null);
  const diffRef = useRef<HTMLElement>(null);
  const addonRef = useRef<HTMLElement>(null);
  const grandRef = useRef<HTMLElement>(null);
  const budgetStatusRef = useRef<HTMLSpanElement>(null);
  const budgetBarRef = useRef<HTMLSpanElement>(null);
  const spatialLabelRef = useRef<HTMLSpanElement>(null);
  const spatialBreakdownRefs = useRef<Partial<Record<Surface | 'labor', HTMLElement | null>>>({});
  const calcRef = useRef<HTMLSpanElement>(null);
  const overageRef = useRef<HTMLElement>(null);
  const packUnitsRef = useRef<HTMLSpanElement>(null);
  const boxesRef = useRef<HTMLSpanElement>(null);
  const crateDeltaRef = useRef<HTMLSpanElement>(null);
  const crossingTrackerRef = useRef(createCrateCrossingTracker());
  const crateShareRef = useRef<HTMLSpanElement>(null);
  const crateDotsRef = useRef<HTMLDivElement>(null);
  const crateEmptyRef = useRef<HTMLParagraphElement>(null);
  const crateLegendRef = useRef<HTMLDivElement>(null);
  const areaInputRef = useRef<HTMLInputElement>(null);
  const activeZoneAreaRef = useRef<HTMLSpanElement>(null);

  const capabilities = providerCapabilities[isGuestModeActive() ? 'guest' : 'local'];
  const workspace: Workspace = target.kind === 'confirmed' ? target.workspace : 'demo';
  const studyPath = target.kind === 'confirmed' ? `poc/studies/${target.studyId}` : 'poc';
  const floorplan = canvasEnabled ? saved?.study.floorplan : null;
  const defaultPlanZone = saved?.study.source.zones.find((z) => z.drawing_id);
  const planBaseScale = (drawingId: string, revision: number) => {
    const drawing = state.drawings.find((d) => d.id === drawingId && d.revision === revision);
    const frozen = saved?.study.provenance?.drawings?.find((d) => d.id === drawingId && d.revision === revision);
    const value = drawing ? (drawing.scale_confirmed ? drawing.scale_factor : null) : frozen?.scale_factor;
    return value != null && Number(value) > 0 ? value : null;
  };
  const scaleForCalibration = (calibration: Calibration) => same(saved?.study.changes.canvas?.calibration, calibration)
    ? saved?.study.scale_factor ?? scaleFromCalibration(calibration) : scaleFromCalibration(calibration);
  const [history] = useState(() => geometryHistory());
  const draftCanvas = draft?.canvas;
  const editableGeometry = canvasEnabled && (!!draftCanvas || canPromote(saved?.replacement.board.zones ?? []));
  const canvasSource = useMemo(() => {
    if (!saved || !draftCanvas) return saved?.study.source;
    const origin = floorplan ? saved.replacement.board.zones : saved.study.source.zones;
    return { ...saved.study.source, zones: authoringZones(origin, draftCanvas).map(z => ({
      ...z, quantity: draft.measurements[z.id]?.quantity ?? null,
    })) };
  }, [saved, draftCanvas, floorplan, draft?.measurements]);
  const isConfirmed = saved?.study.kind === 'confirmed_workbench_study';
  const defaultMaterial = isConfirmed ? (Object.values(saved?.study.baseline_assignments ?? {})[0] ?? saved?.study.default_selection) : 'poc-tile-01';
  const draftKey = pricingKey(draft);
  const pricingDirty = !!saved && draftKey !== pricingKey(saved.study.changes);
  const dirty = pricingDirty;
  const current = pricingDirty ? preview : saved;
  const selectedId = draft?.selected_zone ?? '';
  const source = canvasSource;
  const zone = source?.zones.find((z) => z.id === selectedId);
  const measurement = draft?.measurements[selectedId];
  const areaDirty = !draftCanvas && !!measurement && area.trim() !== formatAreaDisplay(measurement.quantity);
  const budgetDirty = budget !== (draft?.budget ?? '');
  const hasDraft = dirty || areaDirty || budgetDirty;
  const spatialConfig = draft?.spatial_config ?? emptyConfig;
  const spatialCatalog = saved?.spatial_inputs.catalog ?? SPATIAL_CATALOG;
  const roomWalls = useMemo<Record<string, RoomWallConfig>>(() => Object.fromEntries(
    Object.entries(spatialConfig.walls).map(([id, wall]) => [id, { ...wall, detailId: wall.detailId ?? '',
      heightM: Number(wall.heightM), openingDeductionM2: Number(wall.openingDeductionM2) }])
  ), [spatialConfig.walls]);
  const roomSplices = useMemo<Record<string, RoomSpliceConfig>>(() => Object.fromEntries(
    Object.entries(spatialConfig.splices).map(([id, splice]) => [id, { ...splice, detailId: splice.detailId ?? '',
      ratio: Number(splice.ratio), enabled: scheme === 'replacement' && splice.enabled }])
  ), [spatialConfig.splices, scheme]);
  const hasGeometryEdits = Object.keys(pointsByZone).length > 0 || Math.abs(scaleMultiplier - 1) > 1e-4;

  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const packSurfaceRef = useRef<MaterialSurface>('floor');
  packSurfaceRef.current = canvasEnabled && rightTab !== 'prov' ? rightTab : 'floor';
  const schemeRef = useRef(scheme);
  schemeRef.current = scheme;
  const liveAreas = useRef<Record<string, number | null>>({});
  const roomCommitRef = useRef<(commit: Extract<LiveGeometryCommit, { kind: 'vertex' }>) => boolean>(() => false);
  const previewRooms = useRef(new Set<string>());

  useEffect(() => {
    if (!notice || error || busy) return;
    const t = window.setTimeout(() => setNotice(''), 2800);
    return () => clearTimeout(t);
  }, [notice, error, busy]);

  useEffect(() => {
    if ((tab !== 'compare' || realm !== 'studio') && presentation) setPresentation(false);
  }, [tab, realm, presentation]);

  useEffect(() => {
    if (!draft) return;
    const next: Record<string, number | null> = {};
    for (const [zid, m] of Object.entries(draft.measurements)) {
      next[zid] = m.confirmed && m.quantity != null && m.quantity !== '' ? Number(m.quantity) : null;
      const el = zoneAreaRefs.current[zid];
      if (el) el.textContent = qtyFmt(m.quantity);
    }
    liveAreas.current = next;
  }, [draft]);

  const baseScaleFactor = useMemo(() => {
    const calibration = draftCanvas?.calibration;
    if (calibration && (!zone || (zone.drawing_id === calibration.drawing_id && (zone.page ?? 1) === calibration.page))) {
      return saved?.study.scale_factor && same(saved.study.changes.canvas?.calibration, calibration)
        ? Number(saved.study.scale_factor)
        : scaleFromCalibration(calibration);
    }
    if (floorplan) return null;
    const drawingId = zone?.drawing_id ?? defaultPlanZone?.drawing_id;
    if (!drawingId) return null;
    const revision = zone?.drawing_revision ?? defaultPlanZone?.drawing_revision;
    const factor = revision && planBaseScale(drawingId, revision);
    return factor ? Number(factor) : null;
  }, [zone?.drawing_id, zone?.drawing_revision, zone?.page, defaultPlanZone, state.drawings, saved, draftCanvas?.calibration, floorplan]);

  const activeScale = (baseScaleFactor ?? 0.0254) * scaleMultiplier;

  const selections = useMemo(
    () => (saved?.study.selections ? Object.entries(saved.study.selections).map(([key, s]) => ({ key, ...s })) : []),
    [saved?.study.selections],
  );
  const materials = useMemo(() => source?.materials.filter((m) => m.id.startsWith('poc-tile-')) ?? [], [source]);

  const floorCandidates = useMemo<FloorCandidateRef[]>(() => Object.entries((current ?? saved)?.spatial_inputs.floorRules ?? {})
    .map(([id, rule]) => ({
      id, name: rule.name, packSize: rule.pack == null ? null : Number(rule.pack),
      unitPrice: rule.unitPrice == null ? null : Number(rule.unitPrice),
      color: AUTHENTIC_TILE_COLORS[rule.id] ?? source?.materials.find(m => m.id === rule.id)?.color ?? '#6B859E',
    })), [current, saved, source]);
  const studyCards = useMemo<NovaCard[]>(() => {
    if (isConfirmed) {
      return selections.map((s) => {
        const rule = saved?.spatial_inputs.floorRules[s.key];
        return ({
        id: s.key,
        applyToken: s.key,
        domain: 'floor',
        sourceKind: 'study_frozen',
        brand: '工作台冻结快照',
        name: s.material.name,
        sku: s.material.sku || s.material.id.slice(0, 8),
        materialType: s.material.category || '地面材料',
        spec: s.material.spec || '见工作台规格',
        thickness: '见产品规格书',
        packSizeM2: s.material.pack_size ? Number(s.material.pack_size) : null,
        packUnit: s.material.pack_size ? `${s.material.pack_size} m²/${s.material.pack_unit || '箱'}` : '包装待核',
        unitPrice: rule?.unitPrice != null && rule.priceUnit === 'm2' ? Number(rule.unitPrice) : null,
        priceBasis: rule?.priceTier ? `${PRICE_TIER_LABEL[rule.priceTier]} · 冻结 v${s.quote?.revision}${rule.priceUnit === 'pack' ? ' · 按包装计价' : ''}` : '待补价',
        color: s.material.color || '#6B859E',
        imageUrl: s.material.image_url || undefined,
        fireClass: s.material.category === 'tile' || s.material.category === 'stone' ? 'A' : 'B1',
        fireEvidence: 'category_baseline',
        slipGrade: 'unknown',
        slipEvidence: 'unknown',
        slipRating: '未核验',
        fireRating: '未核验',
        wearAndJoint: s.material.notes || '以冻结工作台规格为准。',
        recommendedDetailId: 'dt-fl-01',
        notes: s.material.notes || '',
        sources: [{ title: `工作台冻结快照 · ${s.material.name} v${s.material.revision}`, date: saved?.study.source.as_of, kind: '冻结快照' }],
        });
      });
    }
    const mockCards: NovaCard[] = materials.map((m) => {
      const q = source?.quotes.find((i) => i.material_id === m.id);
      return {
        id: m.id,
        applyToken: m.id,
        domain: 'floor',
        sourceKind: 'study_mock',
        brand: '内置示例',
        name: m.name,
        sku: m.sku,
        materialType: '哑光瓷砖',
        spec: m.spec || '600 × 600 mm',
        thickness: '9.5 mm',
        packSizeM2: m.pack_size ? Number(m.pack_size) : 1.44,
        packUnit: '1.44 m²/箱 (4片/箱)',
        unitPrice: q ? Number(q.unit_price) : null,
        priceBasis: q ? '示例参考价 · 含税主材' : '待填单价',
        color: AUTHENTIC_TILE_COLORS[m.id] ?? m.color ?? '#8E9094',
        imageUrl: m.image_url || undefined,
        fireClass: 'A',
        fireEvidence: 'category_baseline',
        slipGrade: m.id === 'poc-tile-04' ? 'R11' : 'R10',
        slipEvidence: 'category_baseline',
        slipRating: m.id === 'poc-tile-04' ? 'R11' : 'R10',
        fireRating: 'A 级不燃',
        wearAndJoint: JOINT_NOTES[m.id] ?? (m.notes || '模拟候选，性能待现场封样核验。'),
        recommendedDetailId: m.id === 'poc-tile-02' ? 'dt-fl-02' : 'dt-fl-01',
        notes: m.notes || '',
        sources: [{ title: q?.locator || `${saved?.study.catalog_version ?? 'MOCK'} / ${m.sku}`, date: q?.quoted_on || '2026-10-10', kind: '模拟基准' }],
      };
    });
    const loaded = current ?? saved;
    const frozenCards = Object.entries(loaded?.study.catalog_snapshots ?? {}).map(([token, snap]) => {
      const { row, version } = inspectSnapshot(snap);
      const card = catalogToCard(row, version);
      const rule = loaded?.spatial_inputs.floorRules[token];
      return { ...card, id: token, applyToken: token, name: snap.material.name,
        packSizeM2: rule?.pack == null ? null : Number(rule.pack), packUnit: rule?.packUnit ?? '待核',
        unitPrice: rule?.unitPrice == null ? null : Number(rule.unitPrice),
        priceBasis: rule?.priceTier ? PRICE_TIER_LABEL[rule.priceTier] : '待补价' };
    });
    return [...mockCards, ...frozenCards];
  }, [isConfirmed, selections, materials, source, saved, current]);

  const allCards = useMemo(
    () =>
      [...studyCards.filter((c) => !pool.some((p) => p.id === c.id)), ...pool].map((c) =>
        c.priceAnchor ? c : { ...c, priceAnchor: fallbackAnchorFor(c) },
      ),
    [studyCards, pool],
  );

  const anchorMap = useMemo(() => {
    const m = new Map<string, PriceAnchor>();
    for (const c of allCards) {
      const pa = c.priceAnchor ?? fallbackAnchorFor(c);
      m.set(c.id, pa);
      if (c.applyToken) m.set(c.applyToken, pa);
    }
    return m;
  }, [allCards]);

  const resolveCardAnchor = useCallback(
    (card: NovaCard) => resolveCalibratedAnchor(card.priceAnchor ?? fallbackAnchorFor(card), regionFactor, costLens),
    [regionFactor, costLens],
  );

  useEffect(() => {
    if (!saved) return;
    let active = true;
    request<{ regions?: PriceRegionOption[] }>(workspace, `${studyPath}/materials/price-calibration`, 'GET')
      .then((res) => {
        if (active && res.regions?.length) setRegionOptions(res.regions);
      })
      .catch(() => { /* fallback regions active */ });
    return () => { active = false; };
  }, [workspace, studyPath, saved?.study.id]);

  const effectiveRuleLens: CostLensId = spatialConfig.labor.enabled ? 'material_only' : costLens;

  const locked = useMemo(() => {
    const base = current ?? saved;
    if (!base || !draft || !source) return null;
    const rawLocked = buildLockedConstants({ ...base, study: { ...base.study, source } }, draft, baseScaleFactor);
    if (!anchorFillEnabled) return rawLocked;
    // Strict 4-tier isolation: anchor fill NEVER overwrites unitPrice / priceTier on unpriced or range-only rules;
    // it only enables net-area purchaseQuantity estimation when packSize is missing.
    const fillRules = (rules: typeof rawLocked.replacement) =>
      rules.map((r) => {
        const needsPack = r.unknownPack || r.packSize == null;
        if (!needsPack) return r;
        return {
          ...r,
          packSize: null,
          unknownPack: false,
        };
      });
    return {
      ...rawLocked,
      baseline: fillRules(rawLocked.baseline),
      replacement: fillRules(rawLocked.replacement),
    };
  }, [saved, current, source, draft?.assignments, draft?.budget, baseScaleFactor, anchorFillEnabled]);
  const lockedRef = useRef(locked);
  lockedRef.current = locked;

  const recordSnapshot = useCallback((data: StudyResult, t: StudyTarget) => {
    const tv = t.kind === 'legacy' ? 'legacy' : `confirmed:${t.workspace}:${t.studyId}`;
    const snapKey = `${tv}::v${data.study.revision}`;
    const tot = data.spatial.total;
    const diff = data.difference;
    const label =
      data.study.kind === 'confirmed_workbench_study'
        ? data.study.name ?? '工作台对比研究'
        : '四区域室内试算';
    const nextSnap: RevisionSnapshot = {
      key: snapKey,
      tag: `v${data.study.revision}`,
      targetValue: tv,
      studyId: data.study.id,
      revision: data.study.revision,
      label,
      date: data.study.source.as_of || '2026-11-23',
      grandTotal: tot != null ? Number(tot) : null,
      diffVsBaseline: diff != null ? Number(diff) : null,
      assignments: { ...data.study.changes.assignments },
      drawingsCount: data.study.provenance?.drawings?.length ?? (data.study.source.zones.some((z) => z.drawing_id) ? 1 : 0),
      summary: `${data.study.source.zones.length} 个空间分区 · ${data.study.source.cost_boundary === 'landed' ? '含税运' : '仅材料含税'}`,
    };
    setSnapshots((prev) => {
      const rest = prev.filter((x) => x.key !== snapKey);
      return [...rest, nextSnap].slice(-8);
    });
  }, []);

  const refreshStudies = useCallback(async () => {
    try {
      const [l, d] = await Promise.all([
        request<Omit<StudyListItem, 'workspace'>[]>('local', 'poc/studies', 'GET'),
        request<Omit<StudyListItem, 'workspace'>[]>('demo', 'poc/studies', 'GET'),
      ]);
      setStudies([
        ...l.map((i) => ({ ...i, workspace: 'local' as Workspace })),
        ...d.map((i) => ({ ...i, workspace: 'demo' as Workspace })),
      ]);
    } catch {
      /* keep existing */
    }
  }, []);

  function beginOp() {
    const c = new AbortController();
    opCtrl.current?.abort();
    opCtrl.current = c;
    return { signal: c.signal, timeoutMs: TIMEOUT };
  }

  function adopt(data: StudyResult, t: StudyTarget = target) {
    if (t.kind === 'confirmed' && data.study.id !== t.studyId) throw new Error('研究编号不匹配，已停止同步。');
    // Server compare_ids seed a study once. Reloads, edits and restores must
    // not overwrite the user's explicit pin/unpin choices for this session.
    const key = JSON.stringify([t.kind, t.kind === 'confirmed' ? t.workspace : 'demo', data.study.id]);
    if (pinStudy.current !== key) {
      pinStudy.current = key;
      setPinned([...new Set(data.study.compare_ids ?? [])].slice(-3));
    }
    if (saved?.study.id !== data.study.id || saved?.study.floorplan?.id !== data.study.floorplan?.id) {
      history.clear();
    }
    seq.current++;
    previewCtrl.current?.abort();
    if (previewTimer.current !== null) {
      clearTimeout(previewTimer.current);
      previewTimer.current = null;
    }
    setUncertain(null);
    setLoaded(data);
    setDraft(structuredClone(data.study.changes));
    setPreview(null);
    setLiveSnapshot(null);
    setSync('idle');
    setPointsByZone({});
    setScaleMultiplier(1);
    setBudget(data.study.changes.budget ?? '');
    setError('');
    setFormError('');
    setPending(false);
    const archive = data.study.snapshots ?? [];
    const availableScheme = (id: string, fallback: string) =>
      id.startsWith('snap:') && !archive.some(snapshot => `snap:${snapshot.id}` === id) ? fallback : id;
    setMacroLeftId(id => availableScheme(id, 'baseline'));
    setMacroRightId(id => availableScheme(id, 'current'));
    recordSnapshot(data, t);
  }

  async function load(t: StudyTarget = target) {
    if (mutation.current) return;
    const ws: Workspace = t.kind === 'confirmed' ? t.workspace : 'demo';
    const s = ++loadSeq.current;
    const opts = beginOp();
    setLoading(true);
    setNotice('');
    setError('');
    try {
      const base = t.kind === 'confirmed' ? `poc/studies/${t.studyId}` : 'poc';
      const path = canvasEnabled ? `${base}?canvas=true` : base;
      const [data, catalog] = await Promise.all([
        request<StudyResult | { study: null; source_available: boolean }>(ws, path, 'GET', undefined, opts),
        request<State>(ws, 'state', 'GET', undefined, opts),
      ]);
      if (s !== loadSeq.current) return;
      if (data.study) adopt(data as StudyResult, t);
      else {
        if (t.kind === 'confirmed') throw new Error('未找到所选研究。');
        pinStudy.current = null;
        setPinned([]);
        setLoaded(null);
        setDraft(null);
        setAvailable((data as { source_available: boolean }).source_available);
      }
      setState(catalog);
      history.clear();
      setTarget(t);
      void refreshStudies();
    } catch (e) {
      if (s === loadSeq.current) {
        setError(t === target || !saved ? errorText(e) : '切换研究失败，已保留当前研究。' + errorText(e));
      }
    } finally {
      if (s === loadSeq.current) setLoading(false);
    }
  }

  useEffect(() => {
    void load(target);
    return () => {
      seq.current++;
      loadSeq.current++;
      opCtrl.current?.abort();
      previewCtrl.current?.abort();
      if (previewTimer.current !== null) clearTimeout(previewTimer.current);
    };
  }, []);

  useEffect(() => {
    if (!canvasEnabled || (!saved && target.kind === 'confirmed')) return;
    const value = JSON.stringify(target);
    try { sessionStorage.setItem(STUDY_KEY, value); } catch { /* optional navigation state */ }
    try { localStorage.setItem(STUDY_KEY, value); } catch { /* optional across launches */ }
  }, [target, canvasEnabled, saved?.study.id]);

  useEffect(() => {
    setArea(formatAreaDisplay(measurement?.quantity));
    setFormError('');
  }, [selectedId, measurement]);

  // 300ms debounced backend Decimal sync (never fires mid-drag)
  useEffect(() => {
    if (uncertain) return;
    if (!saved || !draft || !pricingDirty) {
      setPending(false);
      setPreview(null);
      if (!pricingDirty) setLiveSnapshot(null);
      return;
    }
    if (datumGeometryActive.current) {
      datumPreviewInterrupted.current = true;
      return;
    }
    const s = ++seq.current;
    const c = new AbortController();
    previewCtrl.current = c;
    setPending(true);
    setSync('syncing');
    setError('');
    const path = `${studyPath}/preview`;
    const timer = window.setTimeout(() => {
      previewTimer.current = null;
      if (c.signal.aborted) return;
      request<StudyResult>(workspace, path, 'POST', { expected_revision: saved.study.revision, changes: draft }, { signal: c.signal, timeoutMs: TIMEOUT })
        .then((d) => {
          if (s === seq.current) {
            setPreview(d);
            setLiveSnapshot(null);
            setPending(false);
            setSync('synced');
            if (draft.canvas && !mutation.current) {
              const latest = draftRef.current;
              const changes = { ...d.study.changes, selected_zone: latest?.selected_zone ?? d.study.changes.selected_zone };
              void persist({ revision: saved.study.revision, changes });
            }
          }
        })
        .catch((e) => {
          if (s === seq.current) {
            setError(errorText(e));
            setPending(false);
            setSync('idle');
          }
        })
        .finally(() => {
          if (previewCtrl.current === c) previewCtrl.current = null;
        });
    }, DEBOUNCE);
    previewTimer.current = timer;
    return () => {
      clearTimeout(timer);
      if (previewTimer.current === timer) previewTimer.current = null;
      if (previewCtrl.current === c) previewCtrl.current = null;
      seq.current++;
      c.abort();
    };
  }, [draftKey, saved, pricingDirty, attempt, target, uncertain]);

  const spatialZones = source?.zones ?? [];
  const rawSpatialInputs = useMemo<SpatialInputs>(() => {
    const base = (current ?? saved)?.spatial_inputs ?? emptyInputs;
    if (!pricingDirty || !source || !draft) return base;
    const scales = { ...base.scales };
    for (const zone of source.zones) {
      const cal = draft.canvas?.calibration;
      if (cal && cal.drawing_id === zone.drawing_id && cal.page === (zone.page ?? 1)) {
        scales[zone.id] = scaleForCalibration(cal);
      } else if (!(zone.id in scales) || saved?.study.changes.canvas?.calibration) {
        scales[zone.id] = floorplan ? null : planBaseScale(zone.drawing_id ?? '', zone.drawing_revision ?? 0);
      }
    }
    return { ...base, scales };
  }, [current, saved, source, draft, pricingDirty, state.drawings]);

  const spatialInputs = useMemo<SpatialInputs>(() => {
    if (!anchorFillEnabled) return rawSpatialInputs;
    const floorRules: SpatialInputs['floorRules'] = {};
    for (const [key, rule] of Object.entries(rawSpatialInputs.floorRules)) {
      const needsPrice = rule.unitPrice == null && !rule.incompleteBoundary;
      const needsPack = rule.pack == null && rule.priceUnit !== 'pack';
      if (!needsPrice && !needsPack) {
        floorRules[key] = rule;
      } else {
        const pa = anchorMap.get(key) ?? anchorMap.get(rule.id) ?? fallbackAnchorFor({ domain: 'floor', name: rule.name });
        const cal = resolveCalibratedAnchor(pa, regionFactor, effectiveRuleLens);
        floorRules[key] = {
          ...rule,
          ...(needsPrice && cal
            ? {
                scenarioAnchor: {
                  unitPrice: cal.anchorM2,
                  priceUnit: 'm2' as const,
                  basisLabel: cal.basisLabel,
                  source: `锚点预估 · ${cal.basisLabel}`,
                },
              }
            : {}),
          ...(needsPack ? { pack: null, packUnit: 'm²(净量)' } : {}),
        };
      }
    }
    const fillSurfaceList = <
      T extends {
        id: string;
        name: string;
        unitPrice: number | null;
        priceTier: PriceTier | null;
        packSizeM2?: number | null;
        packUnit?: string | null;
      },
    >(
      items: T[],
      dom: 'wall' | 'ceiling',
    ): T[] =>
      items.map((spec) => {
        const hasCov = 'coverage' in spec && Boolean((spec as { coverage?: string | null }).coverage);
        const hasPanels = 'panelsPerPack' in spec && Boolean((spec as { panelsPerPack?: number | null }).panelsPerPack);
        const needsPrice = spec.unitPrice == null;
        const needsPack = spec.packSizeM2 == null && !hasCov && !hasPanels;
        if (!needsPrice && !needsPack) return spec;
        const pa = anchorMap.get(spec.id) ?? fallbackAnchorFor({ domain: dom, name: spec.name });
        const cal = resolveCalibratedAnchor(pa, regionFactor, effectiveRuleLens);
        return {
          ...spec,
          ...(needsPrice && cal
            ? {
                scenarioAnchor: {
                  unitPrice: cal.anchorM2,
                  priceUnit: 'm2' as const,
                  basisLabel: cal.basisLabel,
                  source: `锚点预估 · ${cal.basisLabel}`,
                },
              }
            : {}),
          ...(needsPack ? { packSizeM2: null, packUnit: 'm²(净量)' } : {}),
        };
      });
    return {
      ...rawSpatialInputs,
      floorRules,
      catalog: {
        ...rawSpatialInputs.catalog,
        wall: fillSurfaceList(rawSpatialInputs.catalog.wall, 'wall'),
        ceiling: fillSurfaceList(rawSpatialInputs.catalog.ceiling, 'ceiling'),
      },
    };
  }, [rawSpatialInputs, anchorFillEnabled, anchorMap, regionFactor, effectiveRuleLens]);

  const rawUnanchoredSpatial = useMemo(
    () =>
      current?.spatial ??
      (draft ? evaluateSpatialComposite([{ ...draft, spatial_config: spatialConfig }, spatialZones, rawSpatialInputs]) : emptySpatial),
    [current, draft, spatialConfig, spatialZones, rawSpatialInputs],
  );
  const spatial = useMemo(
    () =>
      anchorFillEnabled
        ? draft || saved
          ? evaluateSpatialComposite([
              { ...(draft ?? saved!.study.changes), spatial_config: spatialConfig },
              spatialZones,
              spatialInputs,
            ])
          : emptySpatial
        : rawUnanchoredSpatial,
    [anchorFillEnabled, draft, saved, spatialConfig, spatialZones, spatialInputs, rawUnanchoredSpatial],
  );
  const anchorFilledCount = useMemo(
    () => (anchorFillEnabled ? spatial.rows.filter((r) => Boolean(r.scenarioEstimate)).length : 0),
    [anchorFillEnabled, spatial.rows],
  );
  const spatialFrameRef = useRef({ spatialZones, spatialInputs, spatial });
  spatialFrameRef.current = { spatialZones, spatialInputs, spatial };

  const paintBudget = (total: number | null, budgetNum: number | null | undefined, gap: number | null) => {
    if (budgetStatusRef.current) {
      budgetStatusRef.current.textContent =
        budgetNum == null ? '未设预算' : gap == null ? '费用不完整' : `${gap < 0 ? '超出' : '余量'} ${formatMoneyFast(Math.abs(gap))}`;
      budgetStatusRef.current.classList.toggle('is-over', gap != null && gap < 0);
      budgetStatusRef.current.closest('.ea-budget-chip')?.classList.toggle('is-over-chip', gap != null && gap < 0);
    }
    if (budgetBarRef.current) {
      const pct = budgetNum && total != null ? Math.min(100, (total / budgetNum) * 100) : 0;
      budgetBarRef.current.style.width = `${pct}%`;
      budgetBarRef.current.classList.toggle('is-over', gap != null && gap < 0);
    }
  };

  const paint = useCallback((snap: FastCalcSnapshot, sp: SpatialEstimate, live = true) => {
    if (totalAreaRef.current) totalAreaRef.current.textContent = formatQtyFast(snap.replacement.area, 2);
    for (const [zid, v] of Object.entries(snap.zoneAreas)) {
      const el = zoneAreaRefs.current[zid];
      if (el) el.textContent = formatQtyFast(v, 2);
    }
    const id = selectedIdRef.current;
    const room = sp.rooms[id];
    if (wallAreaRef.current) wallAreaRef.current.textContent = fmtArea(room?.wall);
    if (ceilingAreaRef.current) ceilingAreaRef.current.textContent = fmtArea(room?.ceiling);
    const selVal = snap.zoneAreas[id];
    if (areaInputRef.current && selVal != null) areaInputRef.current.value = formatAreaDisplay(formatAreaForBackend(selVal));
    if (activeZoneAreaRef.current && selVal != null) activeZoneAreaRef.current.textContent = formatQtyFast(selVal, 2);
    if (baselineRef.current) baselineRef.current.textContent = formatMoneyFast(snap.baseline.total);
    if (replacementRef.current) replacementRef.current.textContent = formatMoneyFast(snap.replacement.total);
    if (diffLabelRef.current)
      diffLabelRef.current.textContent = snap.difference == null ? '整铺差额' : snap.difference <= 0 ? '整铺较基准省' : '整铺较基准增';
    if (diffRef.current) {
      diffRef.current.textContent = snap.difference == null ? '待计价' : formatMoneyFast(Math.abs(snap.difference));
      diffRef.current.dataset.tone = snap.difference == null ? '' : snap.difference <= 0 ? 'good' : 'bad';
    }
    if (addonRef.current) addonRef.current.textContent = spatialMoney(sp.layers.linear);
    if (grandRef.current) grandRef.current.textContent = spatialMoney(sp, true);
    if (spatialLabelRef.current) spatialLabelRef.current.textContent = spatialSummary(sp);
    for (const key of Object.keys(spatialBreakdownRefs.current) as (Surface | 'labor')[]) {
      const el = spatialBreakdownRefs.current[key];
      if (el) el.textContent = spatialMoney(key === 'labor' ? sp.layers.labor : sp.surfaces[key]);
    }
    paintBudget(
      Number(sp.total ?? sp.knownSubtotal ?? 0),
      lockedRef.current?.budget,
      sp.budgetGap == null ? null : Number(sp.budgetGap),
    );
    const scheme = schemeRef.current;
    const rule = lockedRef.current?.[scheme].find((z) => z.zoneId === selectedIdRef.current);
    const packed = spatialCrates(sp, selectedIdRef.current, packSurfaceRef.current);
    const total = scheme === 'replacement' ? packed.total : snap.baseline.totalBoxes ?? 0;
    const share = scheme === 'replacement' ? packed : crateShare(total, selVal, rule?.packSize, rule?.wasteRate ?? 0);
    if (overageRef.current || packUnitsRef.current) {
      const stats = procurementStats(sp);
      if (overageRef.current) overageRef.current.textContent = stats.overagePct == null ? '待核' : '+' + stats.overagePct.toFixed(1) + '%';
      if (packUnitsRef.current) packUnitsRef.current.textContent = stats.packUnitBreakdown || '包装待核';
    }
    if (boxesRef.current) boxesRef.current.textContent = scheme === 'replacement' ? packed.line : boxesLine(snap, null, scheme);
    if (crateDotsRef.current) {
      if (crateShareRef.current) crateShareRef.current.textContent = scheme === 'replacement' ? packed.roomLabel : `本区 ${share.boxes} 箱`;
      const hasCrates = total > 0;
      crateDotsRef.current.hidden = !hasCrates;
      if (crateEmptyRef.current) crateEmptyRef.current.hidden = hasCrates;
      if (crateLegendRef.current) {
        crateLegendRef.current.hidden = !hasCrates;
        if (hasCrates) {
          const rest = Math.max(0, total - share.boxes);
          crateLegendRef.current.textContent = `■ 本区 ${share.boxes} 箱　▪ 其余 ${rest} 箱 · 共 ${total}`;
        }
      }
      const dots = crateDotsRef.current.children;
      for (let i = 0; i < dots.length; i++) {
        dots[i].classList.toggle('is-blue', hasCrates && i < share.dots);
        dots[i].classList.toggle('is-ink', hasCrates && i >= share.dots);
      }
    }
    const overBudget = sp.budgetGap != null && Number(sp.budgetGap) < 0;
    const totalBoxesVal = total > 0 ? total : null;
    if (!live) {
      crossingTrackerRef.current.reset(totalBoxesVal, overBudget);
      return;
    }
    crossingTrackerRef.current.onLiveSample(totalBoxesVal, overBudget, {
      badgeEl: crateDeltaRef.current,
      packEl: packUnitsRef.current ?? boxesRef.current,
      grandEl: grandRef.current,
    });
    if (calcRef.current) calcRef.current.textContent = `实时 · ${snap.computeMs.toFixed(2)} ms`;
    ledgerRef.current?.classList.add('is-live');
    if (liveTimer.current !== null) clearTimeout(liveTimer.current);
    liveTimer.current = window.setTimeout(() => ledgerRef.current?.classList.remove('is-live'), 700);
  }, []);

  const paintGeometryArea = (id: string, area: number | null) => {
    const cell = geometryAreaRefs.current[id];
    if (cell) cell.textContent = area == null ? '—' : area.toFixed(2);
    if (geometryLabelRef.current && selectedIdRef.current === id) geometryLabelRef.current.textContent = fmtArea(area);
  };

  const onFrame = useCallback(
    (frame: LiveGeometryFrame, datum = false) => {
      const c = lockedRef.current;
      if (!c) return;
      setDatumInteractionLock(true);
      if (!datum || !datumGeometryActive.current) {
        if (datum) {
          datumGeometryActive.current = true;
          if (previewCtrl.current) {
            datumPreviewInterrupted.current = true;
            seq.current++;
          }
        }
        if (previewTimer.current !== null) {
          clearTimeout(previewTimer.current);
          previewTimer.current = null;
        }
        previewCtrl.current?.abort();
      }
      const draft = draftRef.current;
      if (!draft) return;
      const { spatialZones, spatialInputs } = spatialFrameRef.current;
      const cfg = draft.spatial_config ?? emptyConfig;
      const measurements = { ...draft.measurements };
      const scales = { ...spatialInputs.scales };
      let zones = spatialZones;
      let nextConfig = cfg;
      const nextArea = (id: string, quantity: string | null) => {
        measurements[id] = { ...measurements[id], quantity, confirmed: quantity !== null };
      };
      if (frame.kind === 'vertex') {
        const moved = frame.multiZones ?? { [frame.zoneId]: frame.points };
        zones = spatialZones.map(z => {
          const points = moved[z.id];
          if (!points && !previewRooms.current.has(z.id)) return z;
          const scale = draft.canvas ? spatialInputs.scales[z.id] ?? null : frame.scaleFactor || null;
          const ring = points ?? z.points;
          const quantity = scale && ring?.length ? spatialPolygonArea(ring, scale) : null;
          paintGeometryArea(z.id, quantity === null ? null : Number(quantity));
          if (!points) return z;
          scales[z.id] = scale;
          nextArea(z.id, !draft.canvas && z.id === frame.zoneId && scale ? formatAreaForBackend(frame.areaM2) : quantity);
          return { ...z, points };
        });
        previewRooms.current = new Set(Object.keys(moved));
      } else if (frame.kind === 'splice') {
        const splice = cfg.splices[frame.zoneId];
        if (!splice) return;
        nextConfig = { ...cfg, splices: { ...cfg.splices, [frame.zoneId]: { ...splice, ratio: frame.ratio } } };
      } else {
        for (const [id, area] of Object.entries(frame.areasByZone)) {
          scales[id] = frame.scaleFactor;
          nextArea(id, formatAreaForBackend(area));
        }
      }
      const areas = Object.fromEntries(Object.entries(measurements).map(([id, m]) => [id, m.confirmed ? Number(m.quantity) : null]));
      const snap = evaluateFastCalc(c, areas);
      paint(snap, evaluateSpatialComposite([{ ...draft, measurements, spatial_config: nextConfig },
        zones, { ...spatialInputs, scales }]));
    },
    [paint],
  );

  const settleDatumGeometry = useCallback(() => {
    setDatumInteractionLock(false);
    if (!datumGeometryActive.current) return;
    datumGeometryActive.current = false;
    const { spatialZones, spatialInputs } = spatialFrameRef.current;
    for (const { id, points } of spatialZones) {
      if (!previewRooms.current.has(id)) continue;
      const scale = spatialInputs.scales[id];
      paintGeometryArea(id, points?.length && scale ? Number(spatialPolygonArea(points, scale)) : null);
    }
    previewRooms.current.clear();
    const locked = lockedRef.current;
    if (locked) paint(evaluateFastCalc(locked, liveAreas.current), spatialFrameRef.current.spatial, false);
    if (liveTimer.current !== null) {
      clearTimeout(liveTimer.current);
      liveTimer.current = null;
    }
    ledgerRef.current?.classList.remove('is-live');
    if (datumPreviewInterrupted.current) {
      datumPreviewInterrupted.current = false;
      setAttempt(n => n + 1);
    }
  }, [paint]);

  const onCommit = useCallback((commit: LiveGeometryCommit) => {
    setDatumInteractionLock(false);
    const d = draftRef.current;
    const c = lockedRef.current;
    if (!d || !c) return;
    const ms = { ...d.measurements };
    const areas = { ...liveAreas.current };
    if (commit.kind === 'vertex') {
      if (roomCommitRef.current(commit)) return;
      setPointsByZone((p) => ({ ...p, [commit.zoneId]: commit.points }));
      const f = formatAreaForBackend(commit.areaM2);
      areas[commit.zoneId] = Number(f);
      ms[commit.zoneId] = { quantity: f, confirmed: true, note: commit.noteOverride || '墙体边界内实时收缩试算' };
    } else if (commit.kind === 'splice') {
      const cfg = d.spatial_config ?? emptyConfig;
      const splice = cfg.splices[commit.zoneId];
      if (splice) {
        const next = { ...d, spatial_config: { ...cfg, splices: { ...cfg.splices, [commit.zoneId]: { ...splice, ratio: commit.ratio } } } };
        if (d.canvas) history.record({ ...d, canvas: d.canvas }, { ...next, canvas: d.canvas });
        change(next);
      }
      return;
    } else {
      setScaleMultiplier(commit.scaleMultiplier);
      for (const [zid, a] of Object.entries(commit.areasByZone)) {
        if (ms[zid]) {
          const f = formatAreaForBackend(a);
          areas[zid] = Number(f);
          ms[zid] = { quantity: f, confirmed: true, note: `比例尺 ${commit.scaleMultiplier.toFixed(2)}×` };
        }
      }
    }
    liveAreas.current = areas;
    setLiveSnapshot(evaluateFastCalc(c, areas));
    setSync('syncing');
    setError('');
    setNotice('');
    setDraft({ ...d, measurements: ms });
  }, []);

  const onResetGeometry = useCallback(() => {
    if (!saved || !draft || draft.canvas) return;
    setPointsByZone({});
    setScaleMultiplier(1);

    setLiveSnapshot(null);
    setSync('idle');
    setDraft({ ...draft, measurements: structuredClone(saved.study.changes.measurements) });
    setNotice('几何已复位到原始图纸');
  }, [saved, draft]);

  function change(next: Changes) {
    if (pricingKey(next) !== draftKey) {
      seq.current++;
      setPreview(null);
      setPending(true);
      setSync('syncing');
    }
    setError('');
    setNotice('');
    setDraft(next);
  }

  function applyCanvas(canvas: StudyCanvas, assignments = draft?.assignments, selected = selectedId, record = true) {
    if (!draft || !saved || !source || mutation.current || loading || uncertain || !assignments) return false;
    if ((!editableGeometry && source.zones.length > 0) || canvas.zones.length > 100) {
      setNotice('请确认所有房间已绑定图纸，且画布不超过 100 个房间、每个房间不超过 500 个顶点。');
      return false;
    }
    const scaleForZone = (z: CanvasZone) => {
      if (canvas.calibration?.drawing_id === z.drawing_id && canvas.calibration.page === z.page) {
        return scaleForCalibration(canvas.calibration);
      }
      return floorplan ? null : planBaseScale(z.drawing_id, z.drawing_revision);
    };
    const previous = draft.canvas ?? startCanvas(saved.replacement.board.zones, {});
    let syncedCanvas = canvas;
    if (canvas.spatial3d) {
      const zoneIds = new Set(canvas.zones.map((z) => z.id));
      const roomInputs = canvas.zones
        .filter((z): z is CanvasZone & { points: Point2D[] } => Array.isArray(z.points) && z.points.length >= 4)
        .map((z) => ({ id: z.id, points: z.points }));
      const calScaleStr = canvas.calibration ? scaleForCalibration(canvas.calibration) : '';
      const effScale: string | number =
        (Number(calScaleStr) > 0 ? calScaleStr : null)
        ?? (activeScale > 0 ? (saved?.study.scale_factor || activeScale) : null)
        ?? '0.001';
      if (roomInputs.length === 0) {
        syncedCanvas = { ...canvas, spatial3d: null };
      } else {
        const rebuilt = buildClientWallTopology(roomInputs, effScale, canvas.constraints ?? [], canvas.spatial3d);
        const keptRooms = Object.fromEntries(
          Object.entries(canvas.spatial3d.rooms ?? {}).filter(([zid]) => zoneIds.has(zid)),
        );
        syncedCanvas = {
          ...canvas,
          spatial3d: {
            ...canvas.spatial3d,
            walls: rebuilt.walls,
            openings: rebuilt.openings,
            rooms: keptRooms,
          },
        };
      }
    }
    const next = updateCanvas(draft, syncedCanvas, previous, scaleForZone, assignments, selected);
    const cfg = draft.spatial_config ?? emptyConfig;
    const kept = <T,>(map: Record<string, T>) => Object.fromEntries(Object.entries(map).filter(([id]) => id in next.assignments));
    next.spatial_config = { ...cfg, walls: kept(cfg.walls), ceilings: kept(cfg.ceilings), splices: kept(cfg.splices) };
    if (record) history.record({ ...draft, canvas: previous }, { ...next, canvas: syncedCanvas });
    installGeometry(next, syncedCanvas);
    return true;
  }

  function installGeometry(next: Changes, canvas: StudyCanvas) {
    if (!source || !saved) return;
    const projected = { ...source, zones: authoringZones(source.zones, canvas) };
    const areas = Object.fromEntries(Object.entries(next.measurements).map(([id, m]) => [id, !m.confirmed || m.quantity == null ? null : Number(m.quantity)]));
    liveAreas.current = areas;
    setPointsByZone({});
    setScaleMultiplier(1);

    setLiveSnapshot(evaluateFastCalc(buildLockedConstants({ ...saved, study: { ...saved.study, source: projected } }, next, baseScaleFactor), areas));
    change(next);
  }

  const currentCanvas = () => draftCanvas ?? startCanvas(saved?.replacement.board.zones ?? [], pointsByZone);

  roomCommitRef.current = commit => {
    if (!editableGeometry) return false;
    const canvas = currentCanvas();
    const moved = commit.multiZones ?? { [commit.zoneId]: commit.points };
    const next = editRooms(canvas, moved, commit.constraints);
    if (!same(canvas, next)) applyCanvas(next);
    return true;
  };

  function addRoom(points: Point2D[], plan: PlanPage, suggestedName?: string): boolean {
    if (!defaultMaterial) {
      setNotice('缺少默认材料，暂时无法添加分区。');
      return false;
    }
    const canvas = currentCanvas();
    const id = crypto.randomUUID();
    const baseName = suggestedName?.trim();
    let name = baseName || '';
    if (!name || canvas.zones.some((z) => z.name === name)) {
      let serial = canvas.zones.length + 1;
      const prefix = baseName ? `${baseName} ` : '分区 ';
      while (canvas.zones.some((z) => z.name === `${prefix}${serial}`)) serial++;
      name = `${prefix}${serial}`;
    }
    const room = { ...plan, id, name, points };
    return applyCanvas({ ...canvas, zones: [...canvas.zones, room] }, { ...draft?.assignments, [id]: defaultMaterial }, id);
  }

  function addRoomsBatch(entries: { points: Point2D[]; name?: string }[], plan: PlanPage): number {
    if (!defaultMaterial) {
      setNotice('缺少默认材料，暂时无法添加分区。');
      return 0;
    }
    if (!entries.length) return 0;
    const canvas = currentCanvas();
    const existingNames = new Set(canvas.zones.map((z) => z.name));
    const nextZones = [...canvas.zones];
    const nextAssignments = { ...draft?.assignments };
    let lastId = selectedId;
    let serial = nextZones.length + 1;
    for (const entry of entries) {
      const id = crypto.randomUUID();
      const baseName = entry.name?.trim();
      let name = baseName || '';
      if (!name || existingNames.has(name)) {
        const prefix = baseName ? `${baseName} ` : '分区 ';
        while (existingNames.has(`${prefix}${serial}`)) serial++;
        name = `${prefix}${serial}`;
      }
      existingNames.add(name);
      nextZones.push({ ...plan, id, name, points: entry.points });
      nextAssignments[id] = defaultMaterial;
      lastId = id;
    }
    const ok = applyCanvas({ ...canvas, zones: nextZones }, nextAssignments, lastId);
    return ok ? entries.length : 0;
  }

  function renameRoom(name: string) {
    const canvas = currentCanvas();
    const trimmed = name.trim();
    if (!trimmed || zone?.name === trimmed) return;
    applyCanvas({ ...canvas, zones: canvas.zones.map((z) => z.id === selectedId ? { ...z, name: trimmed } : z) }, draft?.assignments, selectedId, false);
  }

  function deleteRoom() {
    const canvas = currentCanvas();
    applyCanvas({ ...canvas, zones: canvas.zones.filter((z) => z.id !== selectedId),
      constraints: canvas.constraints?.filter(c => !involves(c, selectedId)) });
  }

  function calibrate(calibration: Calibration): boolean {
    const canvas = currentCanvas();
    const page = canvas.zones.filter(z => z.drawing_id === calibration.drawing_id && z.page === calibration.page);
    const changesLockedScale = canvas.constraints?.some(c => c.active &&
      (c.kind === 'edge_length' || (c.kind === 'shared_edge' && c.mode === 'offset' && c.offsetM)) &&
      page.some(z => involves(c, z.id)));
    if (changesLockedScale && Math.abs(scaleFromCalibration(calibration) - (baseScaleFactor ?? 0)) > 1e-12) {
      setNotice('此图纸有已锁定的尺寸或墙距，请先解锁再校准。');
      return false;
    }
    return applyCanvas({ ...canvas, calibration });
  }

  function canImportFloorplan() {
    const reason = !capabilities.floorplanImport ? guestUnavailable.floorplanImport
      : uncertain ? '请先核对上次保存结果。'
      : busy || mutation.current || loading ? '正在同步中，请稍候…'
      : !saved || !draft ? '请先打开研究。'
      : hasDraft ? '请先保存或撤销当前修改' : '';
    if (reason) setNotice(reason);
    return !reason;
  }

  async function moveFloorplan(file?: File, undoReplacement = false) {
    if (!canImportFloorplan() || !saved || !draft) return;
    if (file?.name.toLowerCase().endsWith('.dwg')) {
      setNotice('');
      setError('请在 AutoCAD 中绑定参照并另存为 DXF，核对图纸单位后上传。');
      return;
    }
    if ((floorplan || draft.canvas?.zones.length) && !window.confirm(
      undoReplacement ? '恢复替换前的底图、分区和材料设置？此后的画布修改将被覆盖。'
        : file ? '导入将替换当前底图与分区。可从画布工具恢复替换前的版本，继续吗？'
        : '恢复默认底图将移除当前导入的底图、分区和材料设置，继续吗？',
    )) return;
    mutation.current = true;
    setBusy(true);
    setError('');
    setNotice(file ? '正在导入并解析底图…' : '');
    try {
      const form = new FormData();
      if (file) {
        form.append('file', file);
        form.append('expected_revision', String(saved.study.revision));
      }
      const action = undoReplacement ? '/undo-replacement' : '';
      const path = file ? `${studyPath}/drawing` : `${studyPath}/drawing${action}?expected_revision=${saved.study.revision}`;
      const data = await request<StudyResult>(workspace, path, file || undoReplacement ? 'POST' : 'DELETE',
        file ? form : undefined, { ...beginOp(), timeoutMs: 45_000 });
      history.clear();
      adopt(data);
      setCanvasView('2d');
      const plan = data.study.floorplan;
      const report = plan?.cleanup_report;
      const feedback = report ? [
        cadFeedback(report)[0],
        report.truncation?.rooms ? '候选已达上限，请逐一核对' : report.excludedReview ? report.excludedReview + ' 个边界待复核' : '',
      ].filter(Boolean) : plan?.warnings;
      setNotice(file ? ['底图已保存', ...(feedback ?? [])].join(' · ') : undoReplacement ? '已恢复替换前的底图与分区' : '已恢复默认底图');
    } catch (e) {
      setNotice('');
      // A dropped response does not imply that the server rolled the upload back.
      const needsCheck = e instanceof HttpError ? e.status === 409
        : e instanceof RequestInterruptedError ? e.reason === 'timeout' : true;
      if (needsCheck) {
        try {
          const latest = await request<StudyResult>(workspace, `${studyPath}?canvas=true`, 'GET', undefined, beginOp());
          const plan = latest.study?.floorplan;
          if (latest.study?.id === saved.study.id && latest.study.revision > saved.study.revision &&
              plan?.id !== floorplan?.id && (plan || !file)) {
            adopt(latest);
            setCanvasView('2d');
            setNotice(plan ? '底图已在后台保存并已同步 · ' + plan.filename : '默认底图已在后台恢复并已同步');
            return;
          }
        } catch {
          setError(errorText(e) + ' 未能核对底图，请重新连接。');
          return;
        }
      }
      setError(errorText(e));
    } finally {
      mutation.current = false;
      setBusy(false);
    }
  }

  function updateSplice(patch: Partial<SpliceConfig>) {
    if (!selectedId || !draft || editLocked || !zone?.points?.length) return;
    if (scheme === 'baseline') setScheme('replacement');
    const fallback = floorCandidates.find(c => c.id !== draft.assignments[selectedId])?.id ?? floorCandidates[0]?.id ?? '';
    const next = { ...defaultSpliceConfig(fallback), ...spatialConfig.splices[selectedId], ...patch };
    change({ ...draft, spatial_config: { ...spatialConfig, splices: { ...spatialConfig.splices, [selectedId]: next } } });
  }

  function updateWall(patch: Partial<WallConfig>) {
    if (!selectedId || !draft || editLocked) return;
    const next = { ...defaultWallConfig(), ...spatialConfig.walls[selectedId], ...patch };
    change({ ...draft, spatial_config: { ...spatialConfig, walls: { ...spatialConfig.walls, [selectedId]: next } } });
  }

  function updateCeiling(patch: Partial<CeilingConfig>) {
    if (!selectedId || !draft || editLocked) return;
    const next = { ...selectedCeiling, ...patch };
    change({ ...draft, spatial_config: { ...spatialConfig, ceilings: { ...spatialConfig.ceilings, [selectedId]: next } } });
  }

  function updateLabor(patch: Partial<LaborConfig>) {
    if (!draft || busy || loading || uncertain) return;
    change({ ...draft, spatial_config: { ...spatialConfig, labor: { ...spatialConfig.labor, ...patch } } });
  }

  function applyTectonicPatches(
    patches: readonly {
      zoneId: string;
      wall?: Partial<WallConfig>;
      splice?: Partial<SpliceConfig>;
      ceiling?: Partial<CeilingConfig>;
      floorCardId?: string;
      notice?: string;
    }[],
    summaryNotice?: string,
  ) {
    if (!draft || busy || loading || uncertain || !patches.length) return;
    const nextWalls = { ...spatialConfig.walls };
    const nextSplices = { ...spatialConfig.splices };
    const nextCeilings = { ...spatialConfig.ceilings };
    const nextAssignments = { ...draft.assignments };
    let changed = false;

    for (const p of patches) {
      const targetZone = source?.zones.find((z) => z.id === p.zoneId);
      if (targetZone?.locked) continue;
      if (p.wall) {
        nextWalls[p.zoneId] = { ...defaultWallConfig(), ...nextWalls[p.zoneId], ...p.wall };
        changed = true;
      }
      if (p.splice) {
        const fallback =
          floorCandidates.find((c) => c.id !== nextAssignments[p.zoneId])?.id ??
          floorCandidates[0]?.id ??
          '';
        nextSplices[p.zoneId] = {
          ...defaultSpliceConfig(fallback),
          ...nextSplices[p.zoneId],
          ...p.splice,
        };
        changed = true;
      }
      if (p.ceiling) {
        const baseCeil: CeilingConfig = nextCeilings[p.zoneId] ?? {
          ...spatialCatalog.defaults.ceiling,
          moduleSize: '600×600 mm',
          coveDetailId: null,
        };
        nextCeilings[p.zoneId] = { ...baseCeil, ...p.ceiling };
        changed = true;
      }
      if (p.floorCardId) {
        const card = allCards.find((c) => c.id === p.floorCardId && c.applyToken);
        if (card?.applyToken) {
          nextAssignments[p.zoneId] = card.applyToken;
          changed = true;
        }
      }
    }

    if (!changed) return;
    if (scheme === 'baseline') setScheme('replacement');
    change({
      ...draft,
      assignments: nextAssignments,
      spatial_config: {
        ...spatialConfig,
        walls: nextWalls,
        splices: nextSplices,
        ceilings: nextCeilings,
      },
    });
    const msg = summaryNotice ?? patches[0]?.notice;
    if (msg) setNotice(msg);
  }

  async function create() {
    if (mutation.current) return;
    mutation.current = true;
    setBusy(true);
    setError('');
    try {
      adopt(await request<StudyResult>('demo', canvasEnabled ? 'poc?canvas=true' : 'poc', 'POST', undefined, beginOp()));
    } catch (e) {
      setError(errorText(e));
    } finally {
      mutation.current = false;
      setBusy(false);
    }
  }

  async function save() {
    if (!saved || !draft || loading || !dirty || !current || pending || areaDirty || budgetDirty || mutation.current || uncertain) return;
    const normalized = draft.canvas ? { ...current.study.changes, selected_zone: draft.selected_zone } : draft;
    await persist({ revision: saved.study.revision, changes: structuredClone(normalized) });
  }

  async function persist(sent: { revision: number; changes: Changes }, binding?: MaterialBinding) {
    if (!saved || mutation.current || loading || uncertain) return false;
    mutation.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    const path = studyPath;
    try {
      const data = await request<StudyResult>(
        workspace,
        path,
        'PATCH',
        { expected_revision: sent.revision, changes: sent.changes },
        beginOp(),
      );
      if (binding && !hasMaterialBinding(data.study.changes, binding)) {
        setError(bindingError);
        return false;
      }
      adopt(data);
      setNotice(isGuestModeActive() ? '已保存至当前演示会话' : `已冻结保存 v${data.study.revision}`);
      void refreshStudies();
      return true;
    } catch (e) {
      if (!(e instanceof HttpError) || e.status === 409 || e.status >= 500) {
        setUncertain(sent);
        setError('保存回执未确认，请核对。');
      } else setError(errorText(e));
      return false;
    } finally {
      mutation.current = false;
      setBusy(false);
    }
  }

  async function verifySave() {
    if (!uncertain || mutation.current) return;
    mutation.current = true;
    setBusy(true);
    const path = canvasEnabled ? `${studyPath}?canvas=true` : studyPath;
    try {
      const data = await request<StudyResult | { study: null }>(workspace, path, 'GET', undefined, beginOp());
      if (data.study && same(data.study.changes, uncertain.changes)) {
        adopt(data as StudyResult);
        setNotice(`已核对 v${data.study.revision}`);
      } else if (data.study?.revision === uncertain.revision) {
        setUncertain(null);
        setError('');
        setNotice('草稿保留，可重新保存。');
      } else {
        setError('研究版本已变化。请重新打开后继续编辑。');
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      mutation.current = false;
      setBusy(false);
    }
  }

  function stepGeometry(redo = false) {
    if (!saved || !draft || !source || mutation.current || loading || uncertain || budgetDirty || areaDirty ||
        datumGeometryActive.current) return false;
    const next = history.step(draft, redo);
    if (!next) return false;
    installGeometry(next, next.canvas);
    setNotice(redo ? '已重做几何修改' : '已撤销几何修改');
    return true;
  }

  // The edition shell handles unsaved changes only. Capture a history action
  // once, even after autosave clears dirty state. Leave native text undo alone.
  useEffect(() => {
    if (!canvasEnabled || realm !== 'studio' || tab !== 'plan' || presentation) return;
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.defaultPrevented ||
          (event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable=true]')) ||
          hasOpenOverlay()) return;
      const key = event.key.toLowerCase();
      if (key !== 'z' && key !== 'y') return;
      if (stepGeometry(key === 'y' || event.shiftKey)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  function revert() {
    if (mutation.current || datumGeometryActive.current || stepGeometry()) return;
    // A second Ctrl+Z during the debounce window must not re-adopt the
    // still-saved geometry and silently redo the last undo.
    if (history.hasRedo && draft?.canvas && !same(draft.canvas, saved?.study.changes.canvas)) return;
    discardDraft();
  }

  // Explicit global discard bypasses the plan's geometry-first undo stack.
  function discardDraft() {
    if (!saved || mutation.current || loading || uncertain || datumGeometryActive.current) return;
    adopt(saved);
    setArea(formatAreaDisplay(saved.study.changes.measurements[saved.study.changes.selected_zone]?.quantity));
    setNotice('已撤销未保存修改');
  }

  function selectZone(id: string, autoFocusTab?: RightTab) {
    if (!draft || busy || loading || uncertain) return;
    if (areaDirty) {
      setFormError('请先确认或按 Esc 还原当前面积');
      return;
    }
    if (autoFocusTab) setRightTab(autoFocusTab);
    setDraft({ ...draft, selected_zone: id });
  }

  function commitArea(value: string) {
    if (!draft || draft.canvas || !zone || uncertain) return;
    const trimmed = value.trim();
    if (!/^\d+(\.\d{1,12})?$/.test(trimmed) || Number(trimmed) <= 0 || Number(trimmed) > 1000000) {
      setFormError('请输入有效面积');
      return;
    }
    setFormError('');
    if (lockedRef.current) setLiveSnapshot(evaluateFastCalc(lockedRef.current, { ...liveAreas.current, [selectedId]: Number(trimmed) }));
    change({
      ...draft,
      measurements: { ...draft.measurements, [selectedId]: { quantity: trimmed, confirmed: true, note: measurement?.note || '手动输入净面积' } },
    });
  }

  const confirmArea = () => commitArea(area);

  function confirmBudget() {
    if (!draft || uncertain) return;
    if (budget && (!/^\d+(\.\d{1,2})?$/.test(budget) || Number(budget) > 1e9)) {
      setFormError('请输入有效预算');
      return;
    }
    setFormError('');
    change({ ...draft, budget: budget || null });
  }

  async function exportFile(format: 'dxf' | 'csv', mode: 'overlay' | 'source_copy' = 'overlay') {
    if (!capabilities.serverFileExports) return setNotice(guestUnavailable.serverFileExports);
    if (!saved || hasDraft || mutation.current || loading || uncertain) return;
    mutation.current = true;
    setBusy(true);
    setError('');
    const revision = saved.study.revision;
    const route = format === 'dxf' ? `export-dxf?mode=${mode}` : 'export?spatial=true';
    const path = `${studyPath}/${route}&expected_revision=${revision}${canvasEnabled ? '&canvas=true' : ''}`;
    try {
      const blob = await requestServerExport(workspace, path, format, beginOp());
      const a = document.createElement('a');
      const href = URL.createObjectURL(blob);
      a.href = href;
      a.download = `MATERIA-${format === 'dxf' ? 'CAD-' : ''}v${revision}.${format}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(href), 5000);
      if (format === 'dxf') {
        const detail = blob.dxfMode === 'source_copy' ? '含原图副本'
          : blob.dxfMode !== 'overlay' ? '未返回导出模式'
          : mode === 'source_copy' ? '原图未能合并，已改为仅导出叠加层' : '仅叠加层';
        setNotice(`已导出 DXF (v${revision}) · ${detail}`);
      }
      else trackFunnelEvent('report_exported', { mode: 'local_api', format: 'study_csv', isStale: false });
    } catch (e) {
      setError(errorText(e));
    } finally {
      mutation.current = false;
      setBusy(false);
    }
  }

  async function previewContours(opts: CadOptions = {}): Promise<{ data: CadPreviewResult | null; error?: string }> {
    if (!capabilities.cadContourExtraction) return { data: null, error: guestUnavailable.cadContourExtraction };
    if (!saved || !floorplan || uncertain) return { data: null };
    try {
      const data = await request<CadPreviewResult>(
        workspace,
        `${studyPath}/drawing/extract-contours`,
        'POST',
        {
          expected_revision: saved.study.revision,
          adopt: false,
          ...cadOptions(opts, floorplan.page_index),
          apply_unit_scale: true,
        },
        { timeoutMs: TIMEOUT },
      );
      return { data };
    } catch (e) {
      return { data: null, error: errorText(e) };
    }
  }

  async function extractContours(opts: CadOptions & {
    page_only?: boolean;
    confirm_replace?: boolean;
    confirmed_scale?: string;
    selected_ids?: string[];
    name_overrides?: Record<string, string>;
    apply_unit_scale?: boolean;
    adopt_openings?: boolean;
  } = {}): Promise<boolean> {
    if (!capabilities.cadContourExtraction) {
      setNotice(guestUnavailable.cadContourExtraction);
      return false;
    }
    if (!saved || !floorplan || mutation.current || uncertain || hasDraft || loading) return false;
    mutation.current = true;
    setBusy(true);
    setError('');
    try {
      const res = await request<StudyResult & { cleanup_report?: CadCleanupReport }>(
        workspace,
        `${studyPath}/drawing/extract-contours`,
        'POST',
        {
          expected_revision: saved.study.revision,
          adopt: true,
          ...cadOptions(opts, floorplan.page_index),
          page_only: opts.page_only ?? false,
          confirm_replace: opts.confirm_replace ?? false,
          confirmed_scale: opts.confirmed_scale,
          apply_unit_scale: opts.apply_unit_scale ?? false,
          adopt_openings: opts.adopt_openings ?? true,
          selected_ids: opts.selected_ids,
          name_overrides: opts.name_overrides,
        },
        beginOp(),
      );
      history.clear();
      adopt(res);
      const rpt = res.cleanup_report;
      const adoptedCount = res.study.changes.canvas?.zones.length ?? 0;
      setNotice([opts.page_only ? '已切换底图页' : `已采纳 ${adoptedCount} 个房间`,
        ...(rpt ? cadFeedback(rpt).slice(0, 1) : [])].join(' · '));
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      mutation.current = false;
      setBusy(false);
    }
  }

  async function applyDrawingUnit(
    unit: 'mm' | 'cm' | 'm' | 'inch' | 'ft' | 'custom',
    customScaleFactor?: string,
  ): Promise<boolean> {
    if (!capabilities.magicRoomPick) {
      setNotice(guestUnavailable.magicRoomPick);
      return false;
    }
    if (!saved || !floorplan || mutation.current || uncertain || loading) return false;
    if (areaDirty || budgetDirty) {
      setNotice('请先确认当前面积或预算输入，再切换图纸计量单位。');
      return false;
    }
    mutation.current = true;
    setBusy(true);
    setError('');
    try {
      const res = await request<StudyResult>(
        workspace,
        `${studyPath}/drawing/apply-unit`,
        'POST',
        {
          expected_revision: saved.study.revision,
          unit,
          ...(customScaleFactor ? { custom_scale_factor: customScaleFactor } : {}),
          ...(hasDraft && draft ? { changes: draft } : {}),
        },
        beginOp(),
      );
      history.clear();
      adopt(res);
      setNotice(`已确认按 ${unit === 'custom' ? `自定义比例 (${customScaleFactor} m)` : unit} 作为计价比例`);
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      mutation.current = false;
      setBusy(false);
    }
  }

  async function pickMagicRoom(opts: {
    point: Point2D;
    strength?: 'strict' | 'normal' | 'aggressive';
    manualSeals?: [Point2D, Point2D][];
    unitOverride?: UnitOverride | null;
  }): Promise<{ data: MagicRoomCandidate | null; error?: string }> {
    if (!capabilities.magicRoomPick) return { data: null, error: guestUnavailable.magicRoomPick };
    if (!saved || !floorplan || uncertain) return { data: null, error: '当前底图不可用。' };
    try {
      const draftRings = (draft?.canvas?.zones ?? [])
        .map((z) => z.points)
        .filter((pts): pts is Point2D[] => Array.isArray(pts) && pts.length >= 4);
      const data = await request<MagicRoomCandidate>(
        workspace,
        `${studyPath}/drawing/pick-room`,
        'POST',
        {
          expected_revision: saved.study.revision,
          point: [opts.point[0], opts.point[1]],
          strength: opts.strength ?? 'normal',
          manual_seals: opts.manualSeals ?? [],
          draft_zones: draftRings,
          ...(opts.unitOverride ? { unit_override: opts.unitOverride } : {}),
        },
        { timeoutMs: TIMEOUT },
      );
      return { data };
    } catch (e) {
      return { data: null, error: errorText(e) };
    }
  }

  async function autoDetectRooms(opts: {
    strength?: 'strict' | 'normal' | 'aggressive';
    unitOverride?: UnitOverride | null;
  } = {}): Promise<{ count: number; added: number; error?: string }> {
    if (!capabilities.magicRoomPick) {
      setNotice(guestUnavailable.magicRoomPick);
      return { count: 0, added: 0, error: guestUnavailable.magicRoomPick };
    }
    if (!saved || !floorplan || uncertain || busy || loading) return { count: 0, added: 0 };
    setBusy(true);
    setError('');
    try {
      const draftRings = (draft?.canvas?.zones ?? [])
        .map((z) => z.points)
        .filter((pts): pts is Point2D[] => Array.isArray(pts) && pts.length >= 4);
      const res = await request<{ analysis_id: string; rooms: MagicRoomCandidate[]; count: number }>(
        workspace,
        `${studyPath}/drawing/auto-rooms`,
        'POST',
        {
          expected_revision: saved.study.revision,
          strength: opts.strength ?? 'normal',
          draft_zones: draftRings,
          ...(opts.unitOverride ? { unit_override: opts.unitOverride } : {}),
        },
        { timeoutMs: 30_000 },
      );
      const clean = (res.rooms ?? []).filter((r) => !r.touches_border && !r.requires_review && r.points.length >= 4);
      if (!clean.length) {
        setNotice('未自动识别出新的无重叠闭合房间，请尝试切换“强力”闭合或使用“魔棒识房”单点采纳。');
        return { count: res.count ?? 0, added: 0 };
      }
      const planPage: PlanPage = { drawing_id: floorplan.id, drawing_revision: 1, page: 1 };
      const added = addRoomsBatch(
        clean.map((r, idx) => ({ points: r.points, name: r.name || `识房 ${idx + 1}` })),
        planPage,
      );
      if (added > 0) setNotice(`已自动识别并添加 ${added} 个闭合房间（Ctrl+Z 可撤销）`);
      return { count: res.count ?? clean.length, added };
    } catch (e) {
      const msg = errorText(e);
      setError(msg);
      return { count: 0, added: 0, error: msg };
    } finally {
      setBusy(false);
    }
  }

  function ensureSpatial3D(canvas: StudyCanvas): Spatial3D {
    const calScaleStr = canvas.calibration ? scaleForCalibration(canvas.calibration) : '';
    const scaleM: string | number =
      (Number(calScaleStr) > 0 ? calScaleStr : null)
      ?? (activeScale > 0 ? (saved?.study.scale_factor || activeScale) : null)
      ?? '0.001';
    const roomInputs = canvas.zones
      .filter((z): z is CanvasZone & { points: Point2D[] } => Array.isArray(z.points) && z.points.length >= 4)
      .map((z) => ({ id: z.id, points: z.points }));
    const built = buildClientWallTopology(roomInputs, scaleM, canvas.constraints ?? [], canvas.spatial3d ?? null);
    return {
      version: 1,
      drawingId: floorplan?.id ?? canvas.zones[0]?.drawing_id ?? canvas.spatial3d?.drawingId ?? '',
      drawingRevision: canvas.spatial3d?.drawingRevision ?? 1,
      pageIndex: floorplan?.page_index ?? canvas.spatial3d?.pageIndex ?? 0,
      topologyHash: canvas.spatial3d?.topologyHash ?? '',
      walls: built.walls,
      rooms: { ...(canvas.spatial3d?.rooms ?? {}) },
      openings: built.openings,
    };
  }

  function updateSpatial3D(mutator: (prev: Spatial3D) => Spatial3D, recordHistory = true): boolean {
    if (!draft || editLocked || budgetDirty) return false;
    const canvas = currentCanvas();
    const base = ensureSpatial3D(canvas);
    const next = mutator(base);
    return applyCanvas({ ...canvas, spatial3d: next }, draft.assignments, selectedId, recordHistory);
  }

  function quickAddOpening(
    kind: 'door' | 'window',
    preferredWallId: string,
    preferredWallLenM: number,
    strictWall = false,
  ): boolean {
    if (!selectedId || !draft || editLocked || budgetDirty) return false;
    const isDoor = kind === 'door';
    const desiredW = isDoor ? 0.9 : 1.2;
    const minW = 0.55;
    const margin = 0.06;
    let placed: { wallId: string; offsetM: number; widthM: number } | null = null;

    const ok = updateSpatial3D((prev) => {
      const scaleM = activeScale > 0 ? activeScale : 0.001;
      const allRoomWalls = prev.walls
        .filter((w) => w.faces.some((f) => f.zoneId === selectedId))
        .map((w) => {
          const face = w.faces.find((f) => f.zoneId === selectedId);
          const totalLen = Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]) * scaleM;
          const spanStart = face?.startM != null
            ? Number(face.startM)
            : (face?.startT != null ? Number(face.startT) * totalLen : 0);
          const spanEnd = face?.endM != null
            ? Number(face.endM)
            : (face?.endT != null ? Number(face.endT) * totalLen : totalLen);
          return { wall: w, spanStart, spanEnd, spanLen: Math.max(0, spanEnd - spanStart) };
        })
        .sort((a, b) => {
          if (a.wall.id === preferredWallId) return -1;
          if (b.wall.id === preferredWallId) return 1;
          return b.spanLen - a.spanLen;
        });
      const roomWalls = strictWall && preferredWallId
        ? allRoomWalls.filter((w) => w.wall.id === preferredWallId)
        : allRoomWalls;

      for (const { wall, spanStart, spanEnd } of roomWalls) {
        if (spanEnd - spanStart < minW + margin * 2) continue;
        const busy = prev.openings
          .filter((o) => o.wallId === wall.id && o.status !== 'rejected')
          .map((o) => [Number(o.offsetM), Number(o.offsetM) + Number(o.widthM)] as const)
          .sort((a, b) => a[0] - b[0]);
        let cursor = spanStart + margin;
        let bestGap: [number, number] | null = null;
        for (const [bs, be] of busy) {
          const gapEnd = Math.min(spanEnd - margin, bs - margin);
          if (gapEnd - cursor >= minW) {
            if (!bestGap || gapEnd - cursor > bestGap[1] - bestGap[0]) bestGap = [cursor, gapEnd];
          }
          cursor = Math.max(cursor, be + margin);
        }
        const tailEnd = spanEnd - margin;
        if (tailEnd - cursor >= minW) {
          if (!bestGap || tailEnd - cursor > bestGap[1] - bestGap[0]) bestGap = [cursor, tailEnd];
        }
        if (bestGap) {
          const avail = bestGap[1] - bestGap[0];
          const widthM = Math.min(desiredW, avail, preferredWallLenM > 0 ? Math.max(desiredW, preferredWallLenM * 0.72) : desiredW);
          const offsetM = bestGap[0] + (avail - widthM) * 0.5;
          placed = { wallId: wall.id, offsetM, widthM };
          break;
        }
      }
      if (!placed) return prev;
      const opening: Opening = {
        id: `op-${kind}-${crypto.randomUUID().slice(0, 8)}`,
        wallId: placed.wallId,
        kind,
        offsetM: placed.offsetM.toFixed(3),
        widthM: placed.widthM.toFixed(3),
        sillM: isDoor ? '0' : '0.900',
        headM: isDoor ? '2.100' : '2.400',
        source: 'manual',
        confidence: 1,
        status: 'confirmed',
        heightSource: 'default',
        interruptsSkirting: isDoor,
        evidenceIds: [],
      };
      const prevRoom = prev.rooms[selectedId];
      const nextRoom = prevRoom
        ? { ...prevRoom, openingMode: 'structured' as const }
        : {
            zoneId: selectedId,
            openingMode: 'structured' as const,
            fallbackHeightM: String(selectedWall.heightM || 2.8),
            heightSource: 'default' as const,
            flooringRotationDeg: 0,
            flooringOrigin: null,
            groutMm: '2',
          };
      return {
        ...prev,
        openings: [...prev.openings, opening],
        rooms: { ...prev.rooms, [selectedId]: nextRoom },
      };
    });
    if (!placed) {
      setNotice(
        strictWall
          ? '所选目标墙段剩余空间不足以放置新门窗洞口，请调整已有洞口位置/宽度或点选其他墙面。'
          : '当前房间各墙段已无足够空白间距放置新门窗洞口，请先移除已有洞口或切换其他房间。',
      );
      return false;
    }
    if (ok) {
      setNotice(
        isDoor
          ? '已添加门洞并启用实体洞口算量（自动扣减墙面面积与踢脚线）'
          : '已添加窗洞并启用实体洞口算量（自动扣减墙面面积）',
      );
    }
    return ok;
  }

  function updateOpening(
    openingId: string,
    patch: { offsetM?: number | string; widthM?: number | string; sillM?: number | string; headM?: number | string },
    recordHistory = true,
  ): boolean {
    if (!draft || editLocked || budgetDirty) return false;
    let updated = false;
    let blockedOverlap = false;
    const fmt3 = (n: number) => {
      const s = n.toFixed(3).replace(/\.?0+$/, '');
      return s === '' || s === '-0' ? '0' : s;
    };

    const ok = updateSpatial3D((prev) => {
      const target = prev.openings.find((o) => o.id === openingId);
      if (!target) return prev;
      const wall = prev.walls.find((w) => w.id === target.wallId);
      if (!wall) return prev;
      const scaleM = activeScale > 0 ? activeScale : (baseScaleFactor && baseScaleFactor > 0 ? baseScaleFactor : 0.001);
      const wLen = Math.hypot(wall.b[0] - wall.a[0], wall.b[1] - wall.a[1]) * scaleM;
      if (wLen <= 0.25) return prev;

      const rawWidth = patch.widthM != null ? Number(patch.widthM) : Number(target.widthM);
      const rawOffset = patch.offsetM != null ? Number(patch.offsetM) : Number(target.offsetM);
      const rawSill = patch.sillM != null ? Number(patch.sillM) : Number(target.sillM);
      const rawHead = patch.headM != null ? Number(patch.headM) : Number(target.headM);
      if (![rawWidth, rawOffset, rawSill, rawHead].every(Number.isFinite)) return prev;

      let nextWidth = Math.max(0.25, Math.min(wLen, rawWidth));
      let nextOffset = Math.max(0, Math.min(Math.max(0, wLen - nextWidth), rawOffset));
      const nextSill = Math.max(0, Math.min(4.0, rawSill));
      const nextHead = Math.max(nextSill + 0.3, Math.min(6.0, rawHead));

      if (target.status === 'confirmed') {
        const others = prev.openings
          .filter((o) => o.id !== openingId && o.wallId === wall.id && o.status === 'confirmed')
          .map((o) => [Number(o.offsetM), Number(o.offsetM) + Number(o.widthM)] as const)
          .sort((a, b) => a[0] - b[0]);
        const collides = (s: number, w: number) =>
          others.some(([a, b]) => !(s + w <= a + 0.01 || s >= b - 0.01));

        if (collides(nextOffset, nextWidth)) {
          let resolved = false;
          if (patch.widthM != null && patch.offsetM == null) {
            const blocker = others.find(([a, b]) => !(nextOffset + nextWidth <= a + 0.01 || nextOffset >= b - 0.01));
            if (blocker && blocker[0] - nextOffset >= 0.25) {
              const clampedW = blocker[0] - nextOffset;
              if (!collides(nextOffset, clampedW)) {
                nextWidth = clampedW;
                resolved = true;
              }
            }
          } else if (patch.offsetM != null) {
            const blocker = others.find(([a, b]) => !(nextOffset + nextWidth <= a + 0.01 || nextOffset >= b - 0.01));
            if (blocker) {
              const leftCand = Math.max(0, blocker[0] - nextWidth);
              const rightCand = Math.min(Math.max(0, wLen - nextWidth), blocker[1]);
              const origOffset = Number(target.offsetM);
              const preferred = nextOffset >= origOffset ? [leftCand, rightCand] : [rightCand, leftCand];
              for (const cand of preferred) {
                if (!collides(cand, nextWidth)) {
                  nextOffset = cand;
                  resolved = true;
                  break;
                }
              }
            }
          }
          if (!resolved) {
            blockedOverlap = true;
            return prev;
          }
        }
      }

      const nextOffStr = fmt3(nextOffset);
      const nextWidStr = fmt3(nextWidth);
      const nextSillStr = fmt3(nextSill);
      const nextHeadStr = fmt3(nextHead);
      if (
        nextOffStr === target.offsetM &&
        nextWidStr === target.widthM &&
        nextSillStr === target.sillM &&
        nextHeadStr === target.headM
      ) {
        return prev;
      }

      updated = true;
      return {
        ...prev,
        openings: prev.openings.map((o) =>
          o.id === openingId
            ? { ...o, offsetM: nextOffStr, widthM: nextWidStr, sillM: nextSillStr, headM: nextHeadStr }
            : o,
        ),
      };
    }, recordHistory);

    if (blockedOverlap) {
      setNotice('该位置与同一墙面上的其他已确认门窗重叠，请先错开位置。');
      return false;
    }
    return ok && updated;
  }

  function setOpeningStatus(openingId: string, status: 'confirmed' | 'rejected'): boolean {
    if (!draft || editLocked || budgetDirty) return false;
    let allowed = false;
    const ok = updateSpatial3D((prev) => {
      const targetOp = prev.openings.find((o) => o.id === openingId);
      if (!targetOp) return prev;
      const scaleM = activeScale > 0 ? activeScale : 0.001;
      const wall = prev.walls.find((w) => w.id === targetOp.wallId);
      if (selectedId && wall) {
        const wLen = Math.hypot(wall.b[0] - wall.a[0], wall.b[1] - wall.a[1]) * scaleM;
        const o0 = Number(targetOp.offsetM);
        const o1 = o0 + Number(targetOp.widthM);
        const touchesSelected = wall.faces.some((f) => {
          if (f.zoneId !== selectedId) return false;
          const f0 = f.startM != null ? Number(f.startM) : (f.startT != null ? Number(f.startT) * wLen : 0);
          const f1 = f.endM != null ? Number(f.endM) : (f.endT != null ? Number(f.endT) * wLen : wLen);
          return Math.min(o1, f1) - Math.max(o0, f0) > 0.05;
        });
        if (!touchesSelected) return prev;
      }
      allowed = true;
      const nextOpenings = status === 'rejected'
        ? prev.openings.filter((o) => o.id !== openingId)
        : prev.openings.map((o) => (o.id === openingId ? { ...o, status } : o));
      const nextRooms = { ...prev.rooms };
      if (status === 'confirmed' && selectedId) {
        const cur = nextRooms[selectedId];
        nextRooms[selectedId] = cur
          ? { ...cur, openingMode: 'structured' as const }
          : {
              zoneId: selectedId,
              openingMode: 'structured' as const,
              fallbackHeightM: String(selectedWall.heightM || 2.8),
              heightSource: 'default' as const,
              flooringRotationDeg: 0,
              flooringOrigin: null,
              groutMm: '2',
            };
      }
      return { ...prev, openings: nextOpenings, rooms: nextRooms };
    });
    if (ok && allowed) setNotice(status === 'confirmed' ? '已确认门窗洞口并计入实体扣量' : '已移除该门窗洞口');
    return ok && allowed;
  }

  function removeOpening(openingId: string): boolean {
    return setOpeningStatus(openingId, 'rejected');
  }

  function toggleStructuredOpenings(): boolean {
    if (!selectedId || !draft || editLocked || budgetDirty) return false;
    let nextMode: 'structured' | 'legacy' = 'structured';
    const ok = updateSpatial3D((prev) => {
      const cur = prev.rooms[selectedId];
      nextMode = cur?.openingMode === 'structured' ? 'legacy' : 'structured';
      const nextRoom = cur
        ? { ...cur, openingMode: nextMode }
        : {
            zoneId: selectedId,
            openingMode: nextMode,
            fallbackHeightM: String(selectedWall.heightM || 2.8),
            heightSource: 'default' as const,
            flooringRotationDeg: 0,
            flooringOrigin: null,
            groutMm: '2',
          };
      return { ...prev, rooms: { ...prev.rooms, [selectedId]: nextRoom } };
    });
    if (ok) {
      setNotice(nextMode === 'structured' ? '已开启当前房间实体门窗洞口扣量' : '已切换为传统经验洞口系数模式');
    }
    return ok;
  }

  async function seedSpecimenPack(): Promise<boolean> {
    if (!capabilities.serverMaterialIntake) {
      setNotice(guestUnavailable.serverMaterialIntake);
      return false;
    }
    if (!saved || !draft || mutation.current || editLocked || budgetDirty) return false;
    const existingSkus = new Set(allCards.map((c) => c.sku).filter(Boolean));
    const missing = SPATIAL_SPECIMEN_PACK.filter((s) => !existingSkus.has(s.sku));
    if (!missing.length) {
      setNotice('12 款空间验收样板材质已在材料库中。');
      return true;
    }
    const csvCell = (val: string | number) => `"${String(val).replace(/"/g, '""')}"`;
    const surfaceLabel = { floor: '地面', wall: '墙面', ceiling: '吊顶' } as const;
    const header = [
      '材料名称', '品牌', '部位', '种类', '规格尺寸', '厚度',
      '单价(元/m²)', '报价类型', '地区', '含税口径', '有效期',
      '每箱面积(m²)', '包装单位', '防火等级', '防滑等级', '吸声NRC', '型号', '颜色', '备注',
    ];
    const lines = [
      header.map(csvCell).join(','),
      ...missing.map((s) => [
        s.name, s.brand, surfaceLabel[s.domain], s.materialType, s.spec, s.thickness,
        s.unitPrice, '公开参考', '上海', '含税', '2027-12-31',
        s.packSizeM2, s.packUnit, s.fireRating, s.slipRating, '', s.sku, s.color, s.priceBasis,
      ].map(csvCell).join(',')),
    ];
    const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const form = new FormData();
    form.append('file', blob, 'materia-spatial-specimens-12.csv');
    form.append('surface', 'floor');
    mutation.current = true;
    setBusy(true);
    setError('');
    try {
      const imported = await request<{ items?: NovaCard[]; cards?: NovaCard[] }>(
        workspace,
        `${studyPath}/materials/import-batch`,
        'POST',
        form,
        { ...beginOp(), timeoutMs: 30_000 },
      );
      const cards = imported.items ?? imported.cards ?? [];
      if (!cards.length) {
        setNotice('样板导入未返回新卡片。');
        return false;
      }
      // Backend POST /materials enforces max_length=3 per commit; chunk sequentially advancing revision
      let latestRev = saved.study.revision;
      let latestChanges = draft;
      let latestResult: StudyResult | null = null;
      for (let i = 0; i < cards.length; i += 3) {
        const chunk = cards.slice(i, i + 3);
        const data = await request<StudyResult>(
          workspace,
          `${studyPath}/materials`,
          'POST',
          {
            expected_revision: latestRev,
            changes: latestChanges,
            canvas: canvasEnabled,
            compare: false,
            materials: chunk.map((card) => ({ material_id: card.id, match_gaps: card.matchGaps })),
          },
          beginOp(),
        );
        latestResult = data;
        latestRev = data.study.revision;
        latestChanges = data.study.changes;
      }
      if (latestResult) adopt(latestResult);
      setNotice(`已一键载入 ${cards.length} 款空间验收样板材质（地面/墙面/吊顶，标注试算参考价）`);
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      mutation.current = false;
      setBusy(false);
    }
  }

  async function listSpatialRenders(): Promise<SpatialRenderSnapshot[]> {
    if (!capabilities.cloudSpatialRender || !saved) return [];
    const res = await request<SpatialRenderSnapshot[] | { items?: SpatialRenderSnapshot[] }>(
      workspace,
      `${studyPath}/spatial/renders`,
      'GET',
      undefined,
      { timeoutMs: TIMEOUT },
    );
    return Array.isArray(res) ? res : (res.items ?? []);
  }

  async function checkSpatialRenderFreshness(renderId: string): Promise<RenderFreshness | null> {
    if (!capabilities.cloudSpatialRender || !saved) return null;
    return request<RenderFreshness>(
      workspace,
      `${studyPath}/spatial/renders/${encodeURIComponent(renderId)}/freshness`,
      'GET',
      undefined,
      { timeoutMs: TIMEOUT },
    );
  }

  function spatialRenderAssetUrl(renderId: string, kind: 'output' | 'base' | 'edges' | 'depth' | 'surface_ids'): string {
    return url(`${studyPath}/spatial/renders/${encodeURIComponent(renderId)}/asset/${kind}`, displayWorkspace);
  }

  async function captureAndRenderSpatial(opts: {
    passes?: CapturedSpatialPasses;
    camera?: CameraPreset;
    reuseCaptureId?: string;
    onCaptureUploaded?: (captureId: string) => void;
    mode: 'verified_base' | 'ai_enhance';
    scheme?: 'baseline' | 'replacement';
    provider?: 'gemini' | 'openai';
    maxCostUsd?: string;
    idempotencyKey?: string;
  }): Promise<SpatialRenderSnapshot> {
    if (!capabilities.cloudSpatialRender) throw new Error(guestUnavailable.cloudSpatialRender);
    if (!saved) throw new Error('请先打开研究。');
    if (hasDraft) throw new Error('画布存在未保存修改，请先点击“保存”后再冻结三维证据卡。');
    const activeScheme = opts.scheme ?? scheme;
    let captureId = opts.reuseCaptureId;
    if (!captureId) {
      if (!opts.passes || !opts.camera) throw new Error('缺少三维视口捕获通道数据。');
      const form = new FormData();
      form.append('expected_revision', String(saved.study.revision));
      form.append('scheme', activeScheme);
      form.append('camera_json', JSON.stringify(opts.camera));
      form.append('base', opts.passes.base, 'base.png');
      form.append('edges', opts.passes.edges, 'edges.png');
      form.append('depth', opts.passes.depth, 'depth.png');
      form.append('surface_ids', opts.passes.surface_ids, 'surface_ids.png');
      const cap = await request<{ captureId: string }>(
        workspace,
        `${studyPath}/spatial/captures`,
        'POST',
        form,
        { timeoutMs: 30_000 },
      );
      captureId = cap.captureId;
      opts.onCaptureUploaded?.(captureId);
    }
    const snap = await request<SpatialRenderSnapshot>(
      workspace,
      `${studyPath}/spatial/renders`,
      'POST',
      {
        expected_revision: saved.study.revision,
        capture_id: captureId,
        mode: opts.mode,
        scheme: activeScheme,
        provider: opts.provider ?? 'gemini',
        max_cost_usd: opts.maxCostUsd ?? '0.15',
        idempotency_key: opts.idempotencyKey ?? `render-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      },
      { timeoutMs: 90_000 },
    );
    setNotice(
      opts.mode === 'verified_base'
        ? '已冻结三维基准证据卡（离线 · ¥0）'
        : `已完成受控空间渲染（${snap.verification === 'ai_reviewed' ? '几何与色相校验通过' : '概念参考'}）`,
    );
    return snap;
  }

  const exportCsv = () => exportFile('csv');
  const exportCadDxf = (mode: 'overlay' | 'source_copy' = 'overlay') => exportFile('dxf', mode);

  const switchStudy = async (raw: string) => {
    if (hasDraft || uncertain || busy || loading) {
      setNotice('有未保存修改，请先保存或撤销');
      return;
    }
    if (raw.startsWith('confirmed:')) {
      const [, ws, id] = raw.split(':');
      if ((ws === 'local' || ws === 'demo') && id) {
        return load({ kind: 'confirmed', workspace: ws, studyId: id });
      }
    }
    return load({ kind: 'legacy' });
  };

  const displayWorkspace = saved?.study.source_workspace ?? 'demo';
  const ctx: Context = {
    state,
    workspace: displayWorkspace,
    run: async (a) => a(),
    reload: async () => {},
    navigate: page => setTab(page === 'materials' || page === 'sources' ? 'discover' : 'plan'),
    edit: () => {},
    importData: () => {},
  };

  const materialKey = (id: string, side: 'baseline' | 'replacement') =>
    side === 'baseline' ? saved?.study.baseline_assignments?.[id] ?? defaultMaterial : draft?.assignments[id];
  const assignedKey = materialKey(selectedId, scheme);

  const currentCard = selectedId ? allCards.find((c) => c.applyToken === assignedKey || c.id === assignedKey) ?? null : null;
  const zoneAreaNum = measurement?.quantity != null ? Number(measurement.quantity) : null;
  const wasteRate = Number(zone?.waste_rate ?? 0);
  const resolvedScene = (current ?? saved)?.[scheme];
  const scene = draftCanvas && resolvedScene && source
    ? { ...resolvedScene, board: { ...resolvedScene.board, zones: source.zones,
        finishes: source.zones.map((z) => {
          const sceneZone = resolvedScene.board.zones.find((r) => r.id === z.id);
          const exact = sceneZone && resolvedScene.board.finishes.find((f) => f.id === sceneZone.finish_id);
          if (exact && current) return { ...exact, id: z.finish_id };
          const key = materialKey(z.id, scheme);
          const selection = key ? saved?.study.selections?.[key] : undefined;
          return { id: z.finish_id, code: '', name: z.name, material_id: selection?.material.id ?? key ?? null,
            material_revision: selection?.material.revision ?? 1, quote_id: null, quote_revision: null };
        }) } }
    : resolvedScene;
  const selectedWall = roomWalls[selectedId] ?? defaultWallConfig();
  const selectedCeiling: CeilingConfig = spatialConfig.ceilings[selectedId] ??
    { ...spatialCatalog.defaults.ceiling, moduleSize: '600×600 mm', coveDetailId: null };
  const selectedSplice = roomSplices[selectedId] ?? defaultSpliceConfig(floorCandidates[1]?.id ?? floorCandidates[0]?.id ?? '');

  const surface = rightTab === 'wall' || rightTab === 'ceiling' ? rightTab : 'floor';
  const surfaceConfig = surface === 'wall' ? selectedWall : selectedCeiling;
  const surfaceCards: NovaCard[] = surface === 'floor' ? studyCards : spatialCatalog[surface]
    .filter(spec => !('category' in spec && spec.category === 'none'))
    .map(spec => {
      const ceilingSpec = 'moduleSizes' in spec ? spec : undefined;
      const module = ceilingSpec?.moduleSizes.includes(selectedCeiling.moduleSize)
        ? selectedCeiling.moduleSize : ceilingSpec?.moduleSizes[0];
      const pack = 'panelsPerPack' in spec && spec.panelsPerPack && module && module !== '按覆盖面积'
        ? Number(spatialCatalog.modules[module].areaM2) * spec.panelsPerPack : spec.packSizeM2;
      return {
        id: spec.id, domain: surface, applyToken: spec.id, name: spec.name, sourceKind: 'wall_library',
        sku: spec.code, brand: '通用构造项', materialType: surface, spec: spec.spec, color: spec.color,
        thickness: spec.thickness, fireRating: spec.fireRating, fireClass: 'unknown', fireEvidence: 'category_baseline',
        nrc: ceilingSpec?.nrc, moduleSize: module, coverage: 'coverage' in spec ? spec.coverage : undefined,
        slipGrade: 'unknown', slipRating: '待核', slipEvidence: 'unknown', packSizeM2: pack ?? null,
        packUnit: spec.packUnit ?? '箱', unitPrice: spec.unitPrice, priceBasis: spec.unitPrice == null ? '待填单价' : '示例参考价',
        wearAndJoint: spec.spec, recommendedDetailId: '', notes: '', sources: [],
      };
    });
  const compareCurrent = surface === 'floor' ? currentCard : surfaceConfig.enabled
    ? [...pool, ...surfaceCards].find(c => c.id === surfaceConfig.materialId) ?? null : null;

  // A single-room comparison still uses the exact procurement kernel (wall perimeter,
  // openings, splice area, pack rounding and the study's quote boundary).
  function changesWithCard(card: NovaCard) {
    if (!draft || !zone || !card.applyToken) return undefined;
    const id = selectedId;
    const token = card.applyToken;
    let cfg = spatialConfig;
    let assignments = draft.assignments;
    if (card.domain === 'floor') assignments = { ...assignments, [id]: token };
    if (card.domain === 'wall') cfg = { ...cfg, walls: { ...cfg.walls, [id]: { ...selectedWall, enabled: true, materialId: token } } };
    if (card.domain === 'ceiling') {
      const spec = spatialCatalog.ceiling.find(s => s.id === token);
      if (!spec) return undefined;
      const moduleSize = spec.moduleSizes.includes(selectedCeiling.moduleSize) ? selectedCeiling.moduleSize : spec.moduleSizes[0];
      cfg = { ...cfg, ceilings: { ...cfg.ceilings, [id]: { ...selectedCeiling, enabled: true, materialId: token, moduleSize, nrc: spec.nrc } } };
    }
    return { ...draft, assignments, spatial_config: cfg };
  }

  function comparePurchase(card: NovaCard) {
    const changes = changesWithCard(card);
    const token = card.applyToken;
    if (!changes || !zone || !token) return undefined;
    const exact = evaluateSpatialComposite([changes, [zone], spatialInputs]);
    const ruleId = card.domain === 'floor' ? spatialInputs.floorRules[token]?.id : token;
    const rows = exact.rows.filter(r => r.layer === 'material' && r.surface === card.domain);
    const row = rows.find(r => r.id === ruleId);
    if (!row) return undefined;
    return { row, rows, total: exact.surfaces[card.domain].total };
  }

  function compareProjectPurchase(card: NovaCard) {
    const changes = changesWithCard(card);
    return changes ? evaluateSpatialComposite([changes, spatialZones, spatialInputs]) : undefined;
  }

  const compareRow = (card: NovaCard) => comparePurchase(card)?.row;

  const anchoredSnap = useMemo(
    () => (anchorFillEnabled && locked ? evaluateFastCalc(locked, liveAreas.current) : null),
    [anchorFillEnabled, locked, draft, current, saved],
  );
  const hasFast = (!current && liveSnapshot !== null) || anchoredSnap !== null;
  const effectiveSnap = anchorFillEnabled ? (anchoredSnap ?? liveSnapshot) : (liveSnapshot ?? anchoredSnap);
  const displayArea = current
    ? qtyFmt(current.replacement.computed.area)
    : effectiveSnap
      ? formatQtyFast(effectiveSnap.replacement.area, 2)
      : qtyFmt(saved?.replacement.computed.area);
  const displayBaseline =
    anchorFillEnabled && effectiveSnap
      ? formatMoneyFast(effectiveSnap.baseline.total)
      : current
        ? moneyFmt(current.baseline.computed.estimate.total)
        : effectiveSnap
          ? formatMoneyFast(effectiveSnap.baseline.total)
          : '重算中…';
  const displayReplacement =
    anchorFillEnabled && effectiveSnap
      ? formatMoneyFast(effectiveSnap.replacement.total)
      : current
        ? moneyFmt(current.replacement.computed.estimate.total)
        : effectiveSnap
          ? formatMoneyFast(effectiveSnap.replacement.total)
          : '重算中…';
  const rawDiff =
    anchorFillEnabled && effectiveSnap
      ? effectiveSnap.difference
      : current
        ? current.difference != null
          ? Number(current.difference)
          : null
        : effectiveSnap
          ? effectiveSnap.difference
          : undefined;
  const grandGap = spatial.budgetGap == null ? null : Number(spatial.budgetGap);
  const budgetNum = draft?.budget ? Number(draft.budget) : null;
  const budgetPct = budgetNum && spatial.total != null ? Math.min(100, (Number(spatial.total) / budgetNum) * 100) : 0;

  const canSave = dirty && !pending && !!current && !busy && !loading && !areaDirty && !budgetDirty && !error && !uncertain;
  const canFreezeReport = !!saved && !hasDraft && !busy && !loading && !uncertain;
  const canExport = capabilities.serverFileExports && canFreezeReport;
  const editLocked = busy || loading || !!uncertain || areaDirty || !!zone?.locked;
  const canApply = (card: NovaCard) => !!selectedId && !!card.applyToken && !editLocked && !budgetDirty;

  const applyCard = async (card: NovaCard, saveNow = false) => {
    if (!saved || !draft || !canApply(card) || !card.applyToken || mutation.current) return false;
    if (pool.some(p => p.id === card.id)) return commitMaterials([card], { apply: true });
    const changes = changesWithCard(card);
    if (!changes) return false;
    if (saveNow) {
      if (!saved || !await persist({ revision: saved.study.revision, changes },
        { zoneId: selectedId, surface: card.domain, materialId: card.applyToken })) return false;
    } else change(changes);
    setScheme('replacement');
    return true;
  };

  const togglePin = (id: string) => setPinned((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id].slice(-3)));

  async function savePdfReview<T>(operation: 'recrop' | 'confirm', body: Record<string, unknown>) {
    if (!capabilities.serverMaterialIntake) throw new Error(guestUnavailable.serverMaterialIntake);
    if (!saved || mutation.current || editLocked || hasDraft || budgetDirty) throw new Error('请先保存研究修改。');
    mutation.current = true;
    setBusy(true);
    try {
      const response = await request<T & { result?: StudyResult }>(workspace, studyPath + '/materials/pdf/' + operation,
        'POST', { ...body, expected_revision: saved.study.revision, canvas: canvasEnabled }, beginOp());
      if (response.result) adopt(response.result);
      return response;
    } finally {
      mutation.current = false;
      setBusy(false);
    }
  }

  async function updateMaterial(materialId: string, patch: MaterialEditPatch): Promise<NovaCard | null> {
    if (!saved || mutation.current || editLocked || budgetDirty) return null;
    if (hasDraft) {
      setNotice('画布有未保存草稿，请先保存或撤销后再编辑材料参数');
      return null;
    }
    mutation.current = true;
    setBusy(true);
    setError('');
    try {
      const data = await request<StudyResult & { material?: NovaCard }>(
        workspace,
        `${studyPath}/materials/${encodeURIComponent(materialId)}`,
        'PATCH',
        { expected_revision: saved.study.revision, canvas: canvasEnabled, ...patch },
        beginOp(),
      );
      const activeZone = draftRef.current?.selected_zone;
      adopt(data);
      setDraft(changes => changes && activeZone && activeZone in changes.measurements
        ? { ...changes, selected_zone: activeZone }
        : changes);
      setNotice('已保存材料参数并同步算量');
      return data.material ?? null;
    } catch (e) {
      setError(errorText(e));
      return null;
    } finally {
      mutation.current = false;
      setBusy(false);
    }
  }

  async function enrichMaterial(card: NovaCard) {
    if (!saved || mutation.current || loading || hasDraft) throw new Error('请先保存当前修改，再补全材料。');
    mutation.current = true;
    setBusy(true);
    try {
      const response = await request<{
        card: NovaCard; result?: StudyResult; meta: { ok: boolean; filled: string[]; error?: string };
      }>(workspace, studyPath + '/materials/' + encodeURIComponent(card.id) + '/enrich', 'POST', {
        expected_revision: saved.study.revision, canvas: canvasEnabled,
      }, { ...beginOp(), timeoutMs: 45000 });
      if (response.result) {
        const activeZone = draftRef.current?.selected_zone;
        adopt(response.result);
        if (activeZone) setDraft(d => d && activeZone in d.measurements ? { ...d, selected_zone: activeZone } : d);
      }
      return response;
    } finally {
      mutation.current = false;
      setBusy(false);
    }
  }

  async function commitMaterials(cards: NovaCard[], { compare = false, apply = false, review }: {
    compare?: boolean; apply?: boolean; review?: IntakeReview;
  } = {}) {
    if (!saved || !draft || !cards.length || mutation.current || editLocked || budgetDirty) return false;
    if (apply && !selectedId) {
      setNotice('当前底图尚未划分房间，请先提取轮廓或手动画区后再应用材料');
      return false;
    }
    mutation.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const data = await request<StudyResult>(workspace, studyPath + '/materials', 'POST', {
        expected_revision: saved.study.revision, changes: draft, canvas: canvasEnabled, compare,
        materials: cards.map((card, index) => ({ material_id: card.id, match_gaps: card.matchGaps, ...(index === 0 ? review : undefined) })),
        ...(apply ? { bind_zone_id: selectedId } : {}),
      }, beginOp());
      if (apply && !hasMaterialBinding(data.study.changes, {
        zoneId: selectedId, surface: review?.surface ?? cards[0].domain, materialId: cards[0].id,
      })) {
        setError(bindingError);
        return false;
      }
      adopt(data);
      trackFunnelEvent('material_selected', {
        mode: isGuestModeActive() ? 'guest_static' : 'local_api',
        surface: review?.surface ?? cards[0].domain,
        priceTier: cards[0].priceTier ?? 'inquiry',
        sourceKind: cards[0].sourceKind ?? 'unknown',
        action: apply ? 'apply' : compare ? 'compare' : 'pool',
        count: cards.length,
      });
      setScheme('replacement');
      setRightTab(review?.surface ?? cards[0].domain);
      if (compare) {
        setCompareScope('micro');
        if (!apply) setPinned(previous => [...new Set([...previous, ...cards.map(c => c.id)])].slice(-3));
        setRealm('studio');
        setTab('compare');
      }
      setNotice(apply ? `已应用至 ${zone?.name ?? '当前分区'}` : compare ? '已入池，可与当前方案对比' : '已加入材料坞');
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      mutation.current = false;
      setBusy(false);
    }
  }

  async function mutateSnapshot(action: 'save' | 'restore' | 'delete', value: string, note?: string): Promise<boolean> {
    if (!saved || mutation.current || loading || uncertain || (hasDraft && action !== 'restore')) return false;
    mutation.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const path = studyPath + '/snapshots';
      const body = { expected_revision: saved.study.revision, canvas: canvasEnabled };
      const data = action === 'delete'
        ? await request<StudyResult>(workspace,
            `${path}/${encodeURIComponent(value)}?expected_revision=${body.expected_revision}&canvas=${canvasEnabled}`,
            'DELETE', undefined, beginOp())
        : await request<StudyResult>(workspace,
            action === 'save' ? path : `${path}/${encodeURIComponent(value)}/restore`,
            'POST', action === 'save' ? { ...body, label: value, note: note?.trim() || null } : body, beginOp());
      adopt(data);
      if (action === 'restore') {
        history.clear();
        setScheme('replacement');
        setCanvasView('2d');
        setRealm('studio');
        setTab('plan');
      }
      setNotice({ save: '已保存方案快照', restore: '已恢复方案快照', delete: '已删除方案快照' }[action]);
      void refreshStudies();
      return true;
    } catch (e) {
      setError(errorText(e));
      return false;
    } finally {
      mutation.current = false;
      setBusy(false);
    }
  }

  const saveSnapshot = (label: string, note?: string) => mutateSnapshot('save', label.trim(), note);
  const restoreSnapshot = (id: string) => mutateSnapshot('restore', id);
  const deleteSnapshot = (id: string) => mutateSnapshot('delete', id);

  function compareSnapshots(leftId: string, rightId: string) {
    setMacroLeftId(leftId);
    setMacroRightId(rightId);
    setCompareScope('macro');
    setPresentation(false);
    setRealm('studio');
    setTab('compare');
  }

  const addBatchToPool = (cards: NovaCard[]) => commitMaterials(cards, { compare: true });

  const pinnedCards = pinned.map((id) => allCards.find((c) => c.id === id)).filter(Boolean) as NovaCard[];
  const compareCandidates = compareSelection(compareCurrent, pinnedCards, surface);

  const targetValue = target.kind === 'legacy' ? 'legacy' : `confirmed:${target.workspace}:${target.studyId}`;
  const studyName = isConfirmed ? saved?.study.name ?? '确认试算' : '四区域室内试算';

  return {
    // core backend state
    target,
    targetValue,
    studyName,
    studies,
    saved,
    draft,
    current,
    liveSnapshot,
    sync,
    state,
    loading,
    busy,
    pending,
    uncertain,
    error,
    connectionFailed: error.includes(LOCAL_ENGINE_ERROR) || error.includes('请重新连接'),
    dismissError: () => {
      if (formError) setFormError('');
      else setError('');
      setNotice('');
    },
    notice,
    available,
    isConfirmed,
    ctx,
    scene,
    source,
    zone,
    selectedId,
    measurement,
    area,
    setArea,
    budget,
    setBudget,
    formError,
    areaDirty,
    budgetDirty,
    hasDraft,
    hasGeometryEdits,
    canSave,
    capabilities,
    canFreezeReport,
    canExport,
    editLocked,

    floorplan,
    drawingPreview: floorplan ? url(`${studyPath}/drawing/${floorplan.id}/preview`, displayWorkspace) : undefined,
    defaultPlanZone,
    editableGeometry,
    canvasLocked: !saved || busy || loading || !!uncertain || areaDirty || budgetDirty,
    canImportFloorplan,
    moveFloorplan,
    addRoom,
    addRoomsBatch,
    renameRoom,
    deleteRoom,
    calibrate,
    applyDrawingUnit,
    pickMagicRoom,
    autoDetectRooms,
    updateSpatial3D,
    quickAddOpening,
    updateOpening,
    setOpeningStatus,
    removeOpening,
    toggleStructuredOpenings,
    seedSpecimenPack,
    listSpatialRenders,
    checkSpatialRenderFreshness,
    spatialRenderAssetUrl,
    captureAndRenderSpatial,
    // UI mode & view state
    realm,
    setRealm,
    tab,
    setTab,
    scheme,
    setScheme,
    canvasView,
    setCanvasView,
    rightTab,
    setRightTab,
    compareScope,
    setCompareScope,
    macroLeftId,
    macroRightId,
    setMacroLeftId,
    setMacroRightId,
    compareSnapshots,
    presentation,
    setPresentation,
    ledger3D,
    setLedger3D,
    axonYawDeg,
    setAxonYawDeg,
    anchorFillEnabled,
    setAnchorFillEnabled,
    regionId,
    setRegionId,
    regionOptions,
    regionFactor,
    costLens,
    setCostLens,
    anchorFilledCount,
    unpricedCount: rawUnanchoredSpatial.unpricedCount,
    resolveCardAnchor,

    // spatial & material computations
    baseScaleFactor,
    activeScale,
    scaleMultiplier,
    pointsByZone,
    roomWalls,
    roomSplices,
    selectedWall,
    selectedSplice,
    selectedCeiling,
    spatialConfig,
    spatialCatalog,
    floorCandidates,
    studyCards,
    allCards,
    currentCard,
    currentFloorRule: assignedKey ? spatialInputs.floorRules[assignedKey] : undefined,
    materialKey,
    compareCandidates,
    pinned,
    pinnedCards,
    pool,
    zoneAreaNum,
    wasteRate,
    spatial,
    hasFast,
    displayArea,
    displayBaseline,
    displayReplacement,
    rawDiff,
    grandGap,
    budgetNum,
    budgetPct,
    snapshots,
    archiveSnapshots,
    saveSnapshot,
    restoreSnapshot,
    deleteSnapshot,

    compareCurrent,
    compareRow,
    comparePurchase,
    compareProjectPurchase,
    canvasEnabled,
    reportPath: studyPath + '/reports',
    materialPath: studyPath + '/materials',
    workspace,
    commitMaterials,
    enrichMaterial,
    updateMaterial,
    savePdfReview,
    // direct-DOM 60fps refs
    refs: {
      ledgerRef,
      totalAreaRef,
      zoneAreaRefs,
      geometryAreaRefs,
      geometryLabelRef,
      wallAreaRef,
      ceilingAreaRef,
      baselineRef,
      replacementRef,
      diffLabelRef,
      diffRef,
      addonRef,
      grandRef,
      budgetStatusRef,
      budgetBarRef,
      spatialLabelRef,
      spatialBreakdownRefs,
      calcRef,
      boxesRef,
      crateDeltaRef,
      overageRef,
      packUnitsRef,
      crateShareRef,
      crateDotsRef,
      crateEmptyRef,
      crateLegendRef,
      areaInputRef,
      activeZoneAreaRef,
    },

    // actions
    load,
    create,
    save,
    verifySave,
    revert,
    discardDraft,
    redo: () => stepGeometry(true),
    exportCsv,
    exportCadDxf,
    previewContours,
    extractContours,
    selectZone,
    confirmArea,
    commitArea,
    confirmBudget,
    updateSplice,
    updateWall,
    updateCeiling,
    updateLabor,
    applyTectonicPatches,
    canApply,
    applyCard,
    togglePin,
    addBatchToPool,
    onFrame,
    settleDatumGeometry,
    onCommit,
    onResetGeometry,
    switchStudy,
    openCreatedStudy(data: StudyResult, ws: Workspace) {
      const next: StudyTarget = { kind: 'confirmed', workspace: ws, studyId: data.study.id };
      setRealm('studio');
      setTab('plan');
      setScheme('replacement');
      setPresentation(false);
      setCanvasView('2d');
      adopt(data, next);
      setTarget(next);
      void refreshStudies();
      const seq = ++loadSeq.current;
      void request<State>(ws, 'state', 'GET', undefined, { timeoutMs: TIMEOUT }).then(catalog => {
        if (seq === loadSeq.current) setState(catalog);
      }).catch(err => {
        if (seq === loadSeq.current) setError(errorText(err));
      });
    },
    setNotice,
    setAttempt,
  };
}

export type AuroraEngine = ReturnType<typeof useAuroraEngine>;
