import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight, Check, ChevronRight, Download, FileText, Layers, RefreshCw, Save, Undo2,
  AlertCircle, Ruler, PanelLeftClose, PanelLeftOpen, Search,
  Plus, X, Zap, Lock, Scissors, PaintBucket, Wrench, Columns3, Sparkles, SlidersHorizontal,
} from 'lucide-react';
import { HttpError, request, withRequestDeadline } from './api';
import DrawingSurface, { type LiveGeometryCommit, type LiveGeometryFrame } from './DrawingSurface';
import DetailDiagram from './DetailDiagram';
import type { CompareMaterialCard } from './MaterialCompareBoard';
import PocCatalog, { CatalogDetails, inspectSnapshot, type CatalogSnapshot, type InspectedCatalog } from './PocCatalog';
import { sameChanges as same } from './pocChanges';
import {
  DEFAULT_FLOOR_SPLICE_DETAIL_ID,
  DEFAULT_WALL_FLOOR_DETAIL_ID,
  DEFAULT_WALL_MATERIAL_ID,
  DETAIL_LIBRARY,
  WALL_MATERIALS,
  getDetailAssembly,
  getWallMaterial,
} from './detailLibrary';
import {
  buildLockedConstants,
  clipPolygonByAxis,
  evaluateFastCalc,
  evaluateSpatialComposite,
  formatAreaForBackend,
  formatMoneyFast,
  formatQtyFast,
  insertPolygonVertex,
  polygonAreaM2,
  polygonEdgeLengthsM,
  polygonPerimeterM,
  resizePolygonEdge,
  type FastCalcSnapshot,
  type FloorCandidateRef,
  type Point2D,
  type RoomSpliceConfig,
  type RoomWallConfig,
  type SpatialCompositeSnapshot,
  type StudySelectionSnapshot,
} from './fastCalc';
import type { Context, State, Workspace } from './types';
import type { WorkbenchBoard, WorkbenchResponse } from './workbenchTypes';
import { STUDIO_THEMES, type StudioThemeId, type StudioViewMode } from './studioThemes';
import CompareStudio from '@/components/CompareStudio';
import MaterialDiscoveryStudio from '@/components/MaterialDiscoveryStudio';
import {
  StudioBadge,
  StudioButton,
  StudioDialog,
  StudioDialogContent,
  StudioPopover,
  StudioPopoverContent,
  StudioPopoverTrigger,
  StudioTabs,
  StudioTabsContent,
  StudioTabsList,
  StudioTabsTrigger,
} from '@/components/ui/primitives';
import { cn } from '@/lib/utils';
import './auroraFonts.css';

type Measure = { quantity: string | null; confirmed: boolean; note: string };
type Changes = { measurements: Record<string, Measure>; assignments: Record<string, string>; budget: string | null; selected_zone: string };
type Study = {
  id: string;
  revision: number;
  name?: string;
  kind?: string;
  source_workspace?: Workspace;
  source_revision?: number;
  source: WorkbenchBoard;
  catalog_version?: string;
  changes: Changes;
  selections?: Record<string, StudySelectionSnapshot>;
  baseline_assignments?: Record<string, string>;
  provenance?: {
    workbench_id?: string;
    workbench_revision?: number;
    drawings?: { id: string; revision: number; filename?: string; scale_factor?: string | null; scale_confirmed?: boolean }[];
    research_context?: Record<string, unknown> | null;
  };
  catalog_snapshots?: Record<string, CatalogSnapshot>;
  export_schema_version?: number;
};
type Result = { study: Study; baseline: WorkbenchResponse; replacement: WorkbenchResponse; difference: string | null };
type StudyListItem = { id: string; name: string; revision: number; workbench_id: string; source_revision: number; workspace: Workspace };
type StudyTarget = { kind: 'legacy' } | { kind: 'confirmed'; workspace: Workspace; studyId: string };
type WorkbenchSummary = { id: string; name: string; revision: number; project_id: string | null; synthetic?: boolean };
type InspectorTab = 'materials' | 'geometry' | 'walls';
type MaterialSubTab = 'floor' | 'official';

const money = (v: string | null | undefined) => v == null ? '待完整计价' : `¥${Number(v).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const quantity = (v: string | null | undefined) => v == null ? '待确认' : Number(v).toLocaleString('zh-CN', { maximumFractionDigits: 3 });
const errorText = (e: unknown) => {
  const message = e instanceof Error ? e.message : String(e);
  return /Failed to fetch|Load failed|NetworkError/i.test(message)
    ? '本地服务连接失败。请启动当前地址的本机服务后重试；当前草稿已保留。'
    : message;
};
const emptyState: State = { materials: [], quotes: [], suppliers: [], projects: [], documents: [], drawings: [], sources: [], audit: [], capabilities: {} };
const REQUEST_TIMEOUT = 15000;
const PREVIEW_DEBOUNCE_MS = 300;
type Operation = 'load' | 'create' | 'save' | 'export' | 'verify';
type UncertainSave = { revision: number; changes: Changes } | { revision: null };
type SyncBadge = 'idle' | 'live' | 'syncing' | 'synced';
const AUTHENTIC_TILE_COLORS: Record<string, string> = {
  'poc-tile-01': '#C6C5C0', // 浅灰哑光砖 — 真实浅暖灰石材色
  'poc-tile-02': '#52565B', // 深灰哑光砖 — 真实玄武岩深灰色
  'poc-tile-03': '#8E9094', // 中灰细面砖 — 真实水泥中灰色（修复旧蓝底色）
  'poc-tile-04': '#B8B7B1', // 浅灰细颗粒砖 — 真实花岗岩颗粒浅灰
  'poc-tile-05': '#3E4146', // 炭灰高密砖 — 真实炭黑石材灰
  'poc-tile-06': '#E9E8E3', // 白色哑光砖 — 真实哑白瓷砖色
};

const pricingKey = (value: Changes | null) => value ? JSON.stringify([value.measurements, value.assignments, value.budget]) : '';

function parseTargetFromHash(hash: string): StudyTarget {
  const match = /^#poc\/studies\/(local|demo)\/([^/?#]+)$/.exec(hash);
  if (match) return { kind: 'confirmed', workspace: match[1] as Workspace, studyId: decodeURIComponent(match[2]) };
  return { kind: 'legacy' };
}

function targetToValue(target: StudyTarget): string {
  return target.kind === 'legacy' ? 'legacy' : `confirmed:${target.workspace}:${target.studyId}`;
}

function valueToTarget(raw: string): StudyTarget {
  if (raw.startsWith('confirmed:')) {
    const [, ws, id] = raw.split(':');
    if ((ws === 'local' || ws === 'demo') && id) return { kind: 'confirmed', workspace: ws, studyId: id };
  }
  return { kind: 'legacy' };
}

function makeDefaultWallConfig(): RoomWallConfig {
  return {
    enabled: true,
    materialId: DEFAULT_WALL_MATERIAL_ID,
    heightM: 2.8,
    openingDeductionM2: 2.1,
    detailId: DEFAULT_WALL_FLOOR_DETAIL_ID,
  };
}

function makeDefaultSpliceConfig(secondaryMaterialId: string): RoomSpliceConfig {
  return {
    enabled: false,
    axis: 'x',
    ratio: 0.55,
    secondaryMaterialId,
    detailId: DEFAULT_FLOOR_SPLICE_DETAIL_ID,
  };
}

function summarizeBoxesFromComputed(result: Result | null, scheme: 'baseline' | 'replacement'): string {
  if (!result) return '';
  const groups = result[scheme].computed.estimate.groups as Array<{ pack_count?: string | null; purchase_quantity?: string | null }>;
  if (!groups.length) return '';
  let boxes = 0;
  let purchase = 0;
  for (const g of groups) {
    if (g.pack_count == null || g.purchase_quantity == null) return '含未知包装';
    boxes += Number(g.pack_count);
    purchase += Number(g.purchase_quantity);
  }
  return `地面 ${Math.round(boxes)} 箱 (${purchase.toFixed(1)}m²)`;
}

function summarizeBoxesFromFast(snap: FastCalcSnapshot, scheme: 'baseline' | 'replacement'): string {
  const s = snap[scheme];
  if (s.totalBoxes == null || s.totalPurchaseQty == null) return '含未知包装';
  return `地面 ${Math.round(s.totalBoxes)} 箱 (${s.totalPurchaseQty.toFixed(1)}m²)`;
}

function formatSpatialFoot(floorLabel: string, spatial: SpatialCompositeSnapshot): string {
  const parts: string[] = [];
  if (floorLabel) parts.push(floorLabel);
  if (spatial.spliceAreaM2 > 0) parts.push(`拼材 ${spatial.spliceAreaM2.toFixed(1)}m²`);
  if (spatial.wallNetAreaM2 > 0) parts.push(`墙面 ${spatial.wallNetAreaM2.toFixed(1)}m²`);
  const totalDetailM = spatial.spliceSeamLengthM + spatial.wallPerimeterNetM;
  if (totalDetailM > 0) parts.push(`节点 ${totalDetailM.toFixed(1)}m`);
  return parts.join(' · ');
}

function formatAddonSub(spatial: SpatialCompositeSnapshot): string {
  const parts: string[] = [];
  if (spatial.spliceAreaM2 > 0) {
    parts.push(`拼材 ${spatial.spliceFloorCost == null ? '待补' : `¥${Math.round(spatial.spliceFloorCost).toLocaleString('zh-CN')}`}`);
  }
  if (spatial.wallNetAreaM2 > 0) {
    parts.push(`墙面 ${spatial.wallMaterialCost == null ? '待补' : `¥${Math.round(spatial.wallMaterialCost).toLocaleString('zh-CN')}`}`);
  }
  if (spatial.totalDetailCost > 0) {
    parts.push(`节点 ¥${Math.round(spatial.totalDetailCost).toLocaleString('zh-CN')}`);
  }
  return parts.length ? parts.join(' · ') : '未启用拼接与墙面';
}

export default function AuroraStudy() {
  const [target, setTarget] = useState<StudyTarget>(() => parseTargetFromHash(location.hash));
  const [studiesList, setStudiesList] = useState<StudyListItem[]>([]);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [createWorkspace, setCreateWorkspace] = useState<Workspace>('local');
  const [workbenches, setWorkbenches] = useState<WorkbenchSummary[]>([]);
  const [selectedWbId, setSelectedWbId] = useState('');
  const [selectedWbDetail, setSelectedWbDetail] = useState<WorkbenchResponse | null>(null);
  const [createName, setCreateName] = useState('');
  const [createZoneIds, setCreateZoneIds] = useState<string[]>([]);
  const [createBaselineMat, setCreateBaselineMat] = useState('');
  const [createAltMats, setCreateAltMats] = useState<string[]>([]);
  const [createError, setCreateError] = useState('');
  const [createLoading, setCreateLoading] = useState(false);

  const [saved, setSaved] = useState<Result | null>(null);
  const [draft, setDraft] = useState<Changes | null>(null);
  const [preview, setPreview] = useState<Result | null>(null);
  const [liveSnapshot, setLiveSnapshot] = useState<FastCalcSnapshot | null>(null);
  const [syncState, setSyncState] = useState<SyncBadge>('idle');
  const [state, setState] = useState<State>(emptyState);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [operation, setOperation] = useState<Operation | null>(null);
  const [retryAction, setRetryAction] = useState<Operation | 'preview'>('load');
  const [uncertain, setUncertain] = useState<UncertainSave | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [available, setAvailable] = useState(true);
  const [scheme, setScheme] = useState<'baseline' | 'replacement'>('replacement');
  const [reduced, setReduced] = useState(false);
  const [area, setArea] = useState('');
  const [note, setNote] = useState('');
  const [formError, setFormError] = useState('');
  const [confirmReload, setConfirmReload] = useState(false);
  const [budget, setBudget] = useState('');
  const [search, setSearch] = useState('');
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('materials');
  const [materialSubTab, setMaterialSubTab] = useState<MaterialSubTab>('floor');
  const [activeView, setActiveView] = useState<StudioViewMode>('plan');
  const [compareInitDomain, setCompareInitDomain] = useState<'floor' | 'wall'>('floor');
  const [customPoolCards, setCustomPoolCards] = useState<CompareMaterialCard[]>([]);
  const [studioTheme, setStudioTheme] = useState<StudioThemeId>(() => {
    try {
      const savedTheme = window.localStorage.getItem('aurora_studio_theme_v5') as StudioThemeId | null;
      if (savedTheme && STUDIO_THEMES.some(t => t.id === savedTheme)) return savedTheme;
      return 'laser-optics';
    } catch {
      return 'laser-optics';
    }
  });
  const changeStudioTheme = (next: StudioThemeId) => {
    setStudioTheme(next);
    try { window.localStorage.setItem('aurora_studio_theme_v5', next); } catch { /* ignore */ }
  };
  useEffect(() => {
    document.documentElement.dataset.studioTheme = studioTheme;
  }, [studioTheme]);
  const [inspected, setInspected] = useState<InspectedCatalog | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [regionsVisible, setRegionsVisible] = useState(true);

  // Live drawing geometry, room splicing & wall finishes state
  const [pointsByZone, setPointsByZone] = useState<Record<string, Point2D[]>>({});
  const [scaleMultiplier, setScaleMultiplier] = useState(1);
  const [roomWalls, setRoomWalls] = useState<Record<string, RoomWallConfig>>({});
  const [roomSplices, setRoomSplices] = useState<Record<string, RoomSpliceConfig>>({});

  const areaRef = useRef<HTMLInputElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const budgetRef = useRef<HTMLInputElement>(null);
  const sourceRef = useRef<HTMLDetailsElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const operationController = useRef<AbortController | null>(null);
  const previewController = useRef<AbortController | null>(null);
  const previewTimerRef = useRef<number | null>(null);
  const sequence = useRef(0);
  const loadSequence = useRef(0);
  const mutation = useRef(false);

  // Direct DOM refs for 60fps zero-re-render numeric updates
  const totalAreaRef = useRef<HTMLSpanElement>(null);
  const zoneAreaRefs = useRef<Record<string, HTMLElement | null>>({});
  const baselineTotalRef = useRef<HTMLElement>(null);
  const replacementTotalRef = useRef<HTMLElement>(null);
  const differenceLabelRef = useRef<HTMLSpanElement>(null);
  const differenceRef = useRef<HTMLElement>(null);
  const addonTotalRef = useRef<HTMLElement>(null);
  const addonSubRef = useRef<HTMLSpanElement>(null);
  const grandTotalRef = useRef<HTMLElement>(null);
  const budgetStatusRef = useRef<HTMLSpanElement>(null);
  const calcStateRef = useRef<HTMLSpanElement>(null);
  const boxesReadoutRef = useRef<HTMLSpanElement>(null);

  const activeWorkspace: Workspace = target.kind === 'confirmed' ? target.workspace : 'demo';
  const isConfirmedStudy = saved?.study.kind === 'confirmed_workbench_study';
  const dirty = !!saved && !!draft && !same(saved.study.changes, draft);
  const draftPricingKey = pricingKey(draft);
  const pricingDirty = !!saved && draftPricingKey !== pricingKey(saved.study.changes);
  const current = pricingDirty ? preview : saved;
  const selectedId = draft?.selected_zone ?? '';
  const source = saved?.study.source;
  const zone = source?.zones.find(z => z.id === selectedId);
  const measurement = draft?.measurements[selectedId];
  const areaDirty = !!measurement && (area !== (measurement.quantity ?? '') || note !== measurement.note);
  const budgetDirty = budget !== (draft?.budget ?? '');
  const hasDraft = dirty || areaDirty || budgetDirty;
  const hasAnySplice = Object.values(roomSplices).some(s => s.enabled);
  const hasGeometryEdits = Object.keys(pointsByZone).length > 0 || Math.abs(scaleMultiplier - 1) > 1e-4 || hasAnySplice;

  // Keep refs synced for zero-re-render 60fps frame handler
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const schemeRef = useRef(scheme);
  schemeRef.current = scheme;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const roomWallsRef = useRef(roomWalls);
  roomWallsRef.current = roomWalls;
  const roomSplicesRef = useRef(roomSplices);
  roomSplicesRef.current = roomSplices;
  const scaleMultiplierRef = useRef(scaleMultiplier);
  scaleMultiplierRef.current = scaleMultiplier;
  const liveAreasRef = useRef<Record<string, number | null>>({});

  useEffect(() => {
    if (!draft) return;
    const next: Record<string, number | null> = {};
    for (const [zid, m] of Object.entries(draft.measurements)) {
      next[zid] = m.confirmed && m.quantity != null && m.quantity !== '' ? Number(m.quantity) : null;
      const el = zoneAreaRefs.current[zid];
      if (el) el.textContent = `${quantity(m.quantity)} m²`;
    }
    liveAreasRef.current = next;
  }, [draft]);

  // Resolve base drawing scale factor (meters per source unit)
  const baseScaleFactor = useMemo(() => {
    const drawingId = source?.zones.find(z => z.drawing_id)?.drawing_id;
    if (!drawingId) return null;
    const liveDrawing = state.drawings.find(d => d.id === drawingId);
    if (liveDrawing?.scale_factor && Number(liveDrawing.scale_factor) > 0) return Number(liveDrawing.scale_factor);
    const frozenDrawing = saved?.study.provenance?.drawings?.find(d => d.id === drawingId);
    if (frozenDrawing?.scale_factor && Number(frozenDrawing.scale_factor) > 0) return Number(frozenDrawing.scale_factor);
    return null;
  }, [source, state.drawings, saved]);

  const activeScaleFactor = (baseScaleFactor ?? 0.0254) * scaleMultiplier;

  // Normalized floor candidate references for splicing & comparison
  const confirmedSelections = useMemo(() => {
    if (!saved?.study.selections) return [];
    return Object.entries(saved.study.selections).map(([key, snap]) => ({ key, ...snap }));
  }, [saved?.study.selections]);

  const materials = source?.materials.filter(m => m.id.startsWith('poc-tile-')) ?? [];

  const floorCandidates: FloorCandidateRef[] = useMemo(() => {
    if (isConfirmedStudy) {
      return confirmedSelections.map(sel => ({
        id: sel.key,
        name: sel.material.name,
        packSize: sel.material.pack_size ? Number(sel.material.pack_size) : null,
        unitPrice: sel.quote?.unit_price ? Number(sel.quote.unit_price) : null,
        color: sel.material.color || '#6B859E',
      }));
    }
    const authenticFloorHex: Record<string, string> = {
      'poc-tile-01': '#C6C5C0',
      'poc-tile-02': '#52565B',
      'poc-tile-03': '#8E9094',
      'poc-tile-04': '#B8B7B1',
      'poc-tile-05': '#3E4146',
      'poc-tile-06': '#E9E8E3',
    };
    return materials.map(m => {
      const q = source?.quotes.find(item => item.material_id === m.id);
      return {
        id: m.id,
        name: m.name,
        packSize: m.pack_size ? Number(m.pack_size) : null,
        unitPrice: q?.unit_price ? Number(q.unit_price) : null,
        color: authenticFloorHex[m.id] ?? (m.color || '#8E9094'),
      };
    });
  }, [isConfirmedStudy, confirmedSelections, materials, source]);

  const floorCandidatesRef = useRef(floorCandidates);
  floorCandidatesRef.current = floorCandidates;

  // Build normalized cards for the Horizontal Material Comparison & Presentation Board
  const studyFloorCompareCards = useMemo<CompareMaterialCard[]>(() => {
    if (isConfirmedStudy) {
      return confirmedSelections.map(sel => ({
        id: sel.key,
        applyToken: sel.key,
        domain: 'floor',
        sourceKind: 'study_frozen',
        brand: '工作台冻结快照',
        name: sel.material.name,
        sku: sel.material.sku || sel.material.id.slice(0, 8),
        materialType: sel.material.category || '地面材料',
        spec: sel.material.spec || '见工作台规格',
        thickness: '见产品规格书',
        packSizeM2: sel.material.pack_size ? Number(sel.material.pack_size) : null,
        packUnit: sel.material.pack_size ? `${sel.material.pack_size} m²/${sel.material.pack_unit || '箱'}` : '包装待核',
        unitPrice: sel.quote?.unit_price ? Number(sel.quote.unit_price) : null,
        priceBasis: sel.quote ? `冻结报价 v${sel.quote.revision} (${sel.quote.quoted_on || 'CNY'})` : '报价待补 · 不生成总额',
        color: sel.material.color || '#6B859E',
        imageUrl: sel.material.image_url || undefined,
        fireClass: sel.material.category === 'tile' || sel.material.category === 'stone' ? 'A' : sel.material.category === 'wood' || sel.material.category === 'vinyl' || sel.material.category === 'carpet' ? 'B1' : 'unknown',
        fireEvidence: sel.material.category === 'tile' || sel.material.category === 'stone' || sel.material.category === 'wood' || sel.material.category === 'vinyl' || sel.material.category === 'carpet' ? 'category_baseline' : 'unknown',
        slipGrade: 'unknown',
        slipEvidence: 'unknown',
        slipRating: '未核验（待补检测报告）',
        fireRating: '未核验（待补检测报告）',
        wearAndJoint: sel.material.notes || '以冻结工作台规格与现场封样为准。',
        recommendedDetailId: 'dt-fl-01',
        notes: sel.material.notes || '',
        sources: [{ title: `工作台冻结快照 · ${sel.material.name} v${sel.material.revision}`, date: saved?.study.source.as_of, kind: '冻结快照' }],
      }));
    }

    const jointNotes: Record<string, string> = {
      'poc-tile-01': '浅灰哑光通体肌理，2mm 密缝，空间明度高、百搭公区基准。',
      'poc-tile-02': '深灰哑光耐脏面，适合高频通行及预算强控区域，建议核实光反射率。',
      'poc-tile-03': '中灰细腻哑面，耐污与明度平衡佳，适合作为核心降本平替方案。',
      'poc-tile-04': '浅灰细颗粒防滑观感，质感丰富，适合门厅与重点接待面升级。',
      'poc-tile-05': '炭灰高密细面砖，重色沉稳高级，需配合充足照明避免压抑。',
      'poc-tile-06': '白色样板待核报价与防污测试，暂不参与完整成本排序。',
    };

    return materials.map(m => {
      const q = source?.quotes.find(item => item.material_id === m.id);
      const trueColor = AUTHENTIC_TILE_COLORS[m.id] ?? (m.color || '#8E9094');
      return {
        id: m.id,
        applyToken: m.id,
        domain: 'floor',
        sourceKind: 'study_mock',
        brand: '材研模拟基准',
        name: m.name,
        sku: m.sku,
        materialType: '哑光瓷砖',
        spec: m.spec || '600 × 600 mm',
        thickness: '9.5 mm（常规参考）',
        packSizeM2: m.pack_size ? Number(m.pack_size) : 1.44,
        packUnit: '1.44 m²/箱 (4片/箱)',
        unitPrice: q ? Number(q.unit_price) : null,
        priceBasis: q ? `模拟含税参考价 (${saved?.study.catalog_version ?? 'MOCK'})` : '报价待补 · 不以 ¥0 替代',
        color: trueColor,
        imageUrl: m.image_url || undefined,
        fireClass: 'A',
        fireEvidence: 'category_baseline',
        slipGrade: m.id === 'poc-tile-04' ? 'R11' : 'R10',
        slipEvidence: 'category_baseline',
        slipRating: m.id === 'poc-tile-04' ? 'R11（颗粒面参考 · 待测）' : 'R10（哑光面参考 · 待测）',
        fireRating: 'A 级不燃（瓷砖品类参考 · 待核 GB 8624 报告）',
        wearAndJoint: jointNotes[m.id] ?? (m.notes || '模拟候选，性能待现场封样核验。'),
        recommendedDetailId: m.id === 'poc-tile-02' ? 'dt-fl-02' : 'dt-fl-01',
        notes: m.notes || '',
        sources: [{ title: q?.locator || `${saved?.study.catalog_version ?? 'MOCK'} / ${m.sku}`, date: q?.quoted_on || '2026-10-10', kind: '模拟基准' }],
      };
    });
  }, [isConfirmedStudy, confirmedSelections, materials, source, saved]);

  const wallPolygonsByZone = useMemo(() => {
    const map: Record<string, Point2D[]> = {};
    for (const z of source?.zones ?? []) {
      if (z.points?.length) map[z.id] = z.points as Point2D[];
    }
    return map;
  }, [source]);

  const wallPolygonsRef = useRef(wallPolygonsByZone);
  wallPolygonsRef.current = wallPolygonsByZone;

  const zoneIds = useMemo(() => (source?.zones ?? []).map(z => z.id), [source]);
  const zoneIdsRef = useRef(zoneIds);
  zoneIdsRef.current = zoneIds;

  // Pre-lock material pricing constants in memory whenever study or materials/budget change
  const lockedConstants = useMemo(() => {
    const base = current ?? saved;
    if (!base || !draft) return null;
    return buildLockedConstants(base, draft, baseScaleFactor);
  }, [saved, current, draft?.assignments, draft?.budget, baseScaleFactor]);

  const lockedConstantsRef = useRef(lockedConstants);
  lockedConstantsRef.current = lockedConstants;

  // Initialize roomWalls & roomSplices when study loads (restoring from localStorage if available)
  useEffect(() => {
    if (!saved?.study) return;
    const storageKey = `aurora.spatial.v1.${saved.study.id}`;
    const defaultSecondary = isConfirmedStudy
      ? (confirmedSelections[1]?.key ?? confirmedSelections[0]?.key ?? '')
      : 'poc-tile-02';

    let restoredWalls: Record<string, RoomWallConfig> | null = null;
    let restoredSplices: Record<string, RoomSpliceConfig> | null = null;
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw) {
        const parsed = JSON.parse(raw) as { walls?: Record<string, RoomWallConfig>; splices?: Record<string, RoomSpliceConfig> };
        restoredWalls = parsed.walls ?? null;
        restoredSplices = parsed.splices ?? null;
      }
    } catch {
      // Ignore invalid local storage
    }

    const nextWalls: Record<string, RoomWallConfig> = {};
    const nextSplices: Record<string, RoomSpliceConfig> = {};
    for (const z of saved.study.source.zones) {
      nextWalls[z.id] = restoredWalls?.[z.id] ?? makeDefaultWallConfig();
      nextSplices[z.id] = restoredSplices?.[z.id] ?? makeDefaultSpliceConfig(defaultSecondary);
    }
    setRoomWalls(nextWalls);
    setRoomSplices(nextSplices);
  }, [saved?.study.id]);

  // Persist wall & splice preferences cleanly in localStorage (never touches backend .data/)
  useEffect(() => {
    if (!saved?.study.id || !Object.keys(roomWalls).length) return;
    try {
      localStorage.setItem(`aurora.spatial.v1.${saved.study.id}`, JSON.stringify({ walls: roomWalls, splices: roomSplices }));
    } catch {
      // Ignore quota errors
    }
  }, [saved?.study.id, roomWalls, roomSplices]);

  const refreshStudiesList = useCallback(async () => {
    try {
      const [localStudies, demoStudies] = await Promise.all([
        request<Omit<StudyListItem, 'workspace'>[]>('local', 'poc/studies', 'GET'),
        request<Omit<StudyListItem, 'workspace'>[]>('demo', 'poc/studies', 'GET'),
      ]);
      setStudiesList([
        ...localStudies.map(item => ({ ...item, workspace: 'local' as Workspace })),
        ...demoStudies.map(item => ({ ...item, workspace: 'demo' as Workspace })),
      ]);
    } catch {
      // Keep existing list silently
    }
  }, []);

  function beginOperation(name: Operation) {
    const controller = new AbortController();
    operationController.current?.abort();
    operationController.current = controller;
    setOperation(name);
    setRetryAction(name);
    return { signal: controller.signal, timeoutMs: REQUEST_TIMEOUT };
  }
  function endOperation() {
    operationController.current = null;
    setOperation(null);
  }
  function adopt(data: Result) {
    sequence.current++;
    previewController.current?.abort();
    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    setUncertain(null);
    setSaved(data);
    setDraft(structuredClone(data.study.changes));
    setPreview(null);
    setLiveSnapshot(null);
    setSyncState('idle');
    setPointsByZone({});
    setScaleMultiplier(1);
    const frozen = data.study.catalog_snapshots?.[data.study.changes.assignments[data.study.changes.selected_zone]];
    if (frozen) {
      setMaterialSubTab('official');
      setInspected(inspectSnapshot(frozen));
    } else if (data.study.kind === 'confirmed_workbench_study') {
      setMaterialSubTab('floor');
      setInspected(null);
    }
    setBudget(data.study.changes.budget ?? '');
    setError('');
    setFormError('');
    setPending(false);
  }

  async function load(explicitTarget?: StudyTarget) {
    if (mutation.current) return;
    const activeTarget = explicitTarget ?? target;
    const ws: Workspace = activeTarget.kind === 'confirmed' ? activeTarget.workspace : 'demo';
    const seq = ++loadSequence.current;
    const options = beginOperation('load');
    setLoading(true);
    setError('');
    setConfirmReload(false);
    try {
      const studyPath = activeTarget.kind === 'confirmed' ? `poc/studies/${activeTarget.studyId}` : 'poc';
      const [data, catalog] = await Promise.all([
        request<Result | { study: null; source_available: boolean }>(ws, studyPath, 'GET', undefined, options),
        request<State>(ws, 'state', 'GET', undefined, options),
      ]);
      if (seq !== loadSequence.current) return;
      setState(catalog);
      if (data.study) adopt(data as Result);
      else {
        setSaved(null);
        setDraft(null);
        setAvailable((data as { source_available: boolean }).source_available);
      }
      setNotice(data.study ? `已打开 v${data.study.revision}（${activeTarget.kind === 'confirmed' ? '/api/poc/studies · ' + ws : '固定四区样本'}），房间墙界已锁定，墙面与节点同步算量已就绪。` : '');
      void refreshStudiesList();
    } catch (e) {
      if (seq === loadSequence.current) setError(errorText(e));
    } finally {
      if (seq === loadSequence.current) {
        setLoading(false);
        endOperation();
      }
    }
  }

  useEffect(() => {
    void load(target);
    return () => {
      sequence.current++;
      loadSequence.current++;
      operationController.current?.abort();
      previewController.current?.abort();
      if (previewTimerRef.current !== null) window.clearTimeout(previewTimerRef.current);
    };
  }, [target.kind, target.kind === 'confirmed' ? target.workspace : 'demo', target.kind === 'confirmed' ? target.studyId : '']);

  useEffect(() => {
    const onHash = () => {
      const next = parseTargetFromHash(location.hash);
      setTarget(prev => targetToValue(prev) === targetToValue(next) ? prev : next);
    };
    addEventListener('hashchange', onHash);
    return () => removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    let active = true;
    const updateFontProof = () => {
      if (!active || !rootRef.current) return;
      const faces: { family: string; weight: string; status: string }[] = [];
      document.fonts.forEach(face => {
        if (['BarlowC', 'JBM', 'NSCAurora', 'NSCAuroraFull'].includes(face.family)) faces.push({ family: face.family, weight: face.weight, status: face.status });
      });
      rootRef.current.dataset.fontProof = JSON.stringify({
        faces,
        barlow: document.fonts.check('800 23px BarlowC'),
        jbm: document.fonts.check('400 11px JBM'),
        cjk: document.fonts.check('400 11px NSCAuroraFull', '材研材料区域预算'),
      });
    };
    void document.fonts.ready.then(updateFontProof);
    document.fonts.addEventListener('loadingdone', updateFontProof);
    return () => {
      active = false;
      document.fonts.removeEventListener('loadingdone', updateFontProof);
    };
  }, []);

  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && createModalOpen) {
        e.preventDefault();
        setCreateModalOpen(false);
      }
    };
    addEventListener('keydown', escape);
    return () => removeEventListener('keydown', escape);
  }, [createModalOpen]);

  useEffect(() => {
    setArea(measurement?.quantity ?? '');
    setNote(measurement?.note ?? '');
    setFormError('');
  }, [selectedId, measurement]);

  // 300ms trailing debounce -> single authoritative Python Decimal sync with backend
  useEffect(() => {
    if (!saved || !draft || !pricingDirty) {
      setPending(false);
      setPreview(null);
      if (!pricingDirty) setLiveSnapshot(null);
      return;
    }
    const seq = ++sequence.current;
    const controller = new AbortController();
    previewController.current = controller;
    setPending(true);
    setSyncState('syncing');
    setError('');
    setRetryAction('preview');
    const previewPath = target.kind === 'confirmed' ? `poc/studies/${target.studyId}/preview` : 'poc/preview';
    const ws: Workspace = target.kind === 'confirmed' ? target.workspace : 'demo';

    const timer = window.setTimeout(() => {
      previewTimerRef.current = null;
      if (controller.signal.aborted) return;
      request<Result>(
        ws,
        previewPath,
        'POST',
        { expected_revision: saved.study.revision, changes: draft },
        { signal: controller.signal, timeoutMs: REQUEST_TIMEOUT },
      )
        .then(data => {
          if (seq === sequence.current) {
            setPreview(data);
            setLiveSnapshot(null);
            setPending(false);
            setSyncState('synced');
          }
        })
        .catch(e => {
          if (seq === sequence.current) {
            setError(errorText(e));
            setPending(false);
            setSyncState('idle');
          }
        });
    }, PREVIEW_DEBOUNCE_MS);
    previewTimerRef.current = timer;

    return () => {
      window.clearTimeout(timer);
      if (previewTimerRef.current === timer) previewTimerRef.current = null;
      sequence.current++;
      controller.abort();
    };
  }, [draftPricingKey, saved, pricingDirty, attempt, target]);

  useEffect(() => {
    const guard = (e: BeforeUnloadEvent) => {
      if (hasDraft || uncertain) { e.preventDefault(); e.returnValue = ''; }
    };
    addEventListener('beforeunload', guard);
    return () => removeEventListener('beforeunload', guard);
  }, [hasDraft, uncertain]);

  // Authoritative / reactive spatial composite snapshot (Floor Primary + Splices + Walls + Details)
  const spatialComposite = useMemo<SpatialCompositeSnapshot>(() => {
    const primaryTotal = current
      ? (current.replacement.computed.estimate.total != null ? Number(current.replacement.computed.estimate.total) : null)
      : liveSnapshot
        ? liveSnapshot.replacement.total
        : (saved?.replacement.computed.estimate.total != null ? Number(saved.replacement.computed.estimate.total) : null);
    const primaryKnown = current
      ? Number(current.replacement.computed.estimate.known_subtotal ?? 0)
      : liveSnapshot
        ? liveSnapshot.replacement.knownSubtotal
        : Number(saved?.replacement.computed.estimate.known_subtotal ?? 0);
    const budgetNum = draft?.budget != null && draft.budget !== '' ? Number(draft.budget) : null;

    return evaluateSpatialComposite({
      primaryFloorTotal: primaryTotal,
      primaryFloorKnownSubtotal: primaryKnown,
      budget: budgetNum,
      zoneIds,
      wallPolygonsByZone,
      primaryAreasByZone: liveAreasRef.current,
      metersPerUnit: activeScaleFactor,
      roomWalls,
      roomSplices,
      floorCandidates,
    });
  }, [current, liveSnapshot, saved, draft?.budget, zoneIds, wallPolygonsByZone, activeScaleFactor, roomWalls, roomSplices, floorCandidates]);

  // 60fps direct DOM painter: ZERO React state updates, ZERO HTTP requests during drag!
  const paintFastCalcToDom = useCallback((snap: FastCalcSnapshot, spatial: SpatialCompositeSnapshot) => {
    if (totalAreaRef.current) {
      totalAreaRef.current.textContent = formatQtyFast(snap.replacement.area, 2);
    }
    for (const [zid, val] of Object.entries(snap.zoneAreas)) {
      const el = zoneAreaRefs.current[zid];
      if (el) el.textContent = `${formatQtyFast(val, 2)} m²`;
    }
    const selVal = snap.zoneAreas[selectedIdRef.current];
    if (areaRef.current && selVal != null) {
      areaRef.current.value = formatAreaForBackend(selVal);
    }
    if (baselineTotalRef.current) {
      baselineTotalRef.current.textContent = formatMoneyFast(snap.baseline.total);
    }
    if (replacementTotalRef.current) {
      replacementTotalRef.current.textContent = formatMoneyFast(snap.replacement.total);
    }
    if (differenceLabelRef.current) {
      differenceLabelRef.current.textContent =
        snap.difference == null ? '地面差额' : snap.difference <= 0 ? '地面较基准节省' : '地面较基准增加';
    }
    if (differenceRef.current) {
      differenceRef.current.textContent =
        snap.difference == null ? '待计价' : formatMoneyFast(Math.abs(snap.difference));
    }
    if (addonTotalRef.current) {
      addonTotalRef.current.textContent = formatMoneyFast(spatial.totalAddonCost);
    }
    if (addonSubRef.current) {
      addonSubRef.current.textContent = formatAddonSub(spatial);
    }
    if (grandTotalRef.current) {
      grandTotalRef.current.textContent = formatMoneyFast(spatial.grandTotal);
    }
    if (budgetStatusRef.current) {
      const curBudget = lockedConstantsRef.current?.budget;
      if (curBudget == null) {
        budgetStatusRef.current.textContent = '未设预算';
        budgetStatusRef.current.classList.remove('au-overbudget');
      } else if (spatial.grandBudgetGap == null) {
        budgetStatusRef.current.textContent = '费用不完整，不能判断预算';
        budgetStatusRef.current.classList.remove('au-overbudget');
      } else {
        budgetStatusRef.current.textContent = `${spatial.grandBudgetGap < 0 ? '综合超预算' : '综合预算余量'} ${formatMoneyFast(Math.abs(spatial.grandBudgetGap))}`;
        budgetStatusRef.current.classList.toggle('au-overbudget', spatial.grandBudgetGap < 0);
      }
    }
    if (boxesReadoutRef.current) {
      boxesReadoutRef.current.textContent = formatSpatialFoot(summarizeBoxesFromFast(snap, schemeRef.current), spatial);
    }
    if (calcStateRef.current) {
      calcStateRef.current.textContent = `60fps 实时 · ${snap.computeMs.toFixed(2)}ms`;
    }
  }, []);

  const handleLiveGeometryFrame = useCallback((frame: LiveGeometryFrame) => {
    const constants = lockedConstantsRef.current;
    if (!constants) return;

    // Guarantee ZERO HTTP requests during active drag
    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    previewController.current?.abort();

    let nextAreas: Record<string, number | null>;
    let nextSplices = roomSplicesRef.current;
    let nextScale = (constants.metersPerUnit || 0.0254) * scaleMultiplierRef.current;

    if (frame.kind === 'vertex') {
      nextAreas = { ...liveAreasRef.current, [frame.zoneId]: frame.areaM2 };
      nextScale = frame.scaleFactor;
    } else if (frame.kind === 'splice') {
      nextAreas = { ...liveAreasRef.current, [frame.zoneId]: frame.primaryAreaM2 };
      nextScale = frame.scaleFactor;
      const prev = roomSplicesRef.current[frame.zoneId];
      if (prev) {
        nextSplices = { ...roomSplicesRef.current, [frame.zoneId]: { ...prev, ratio: frame.ratio } };
      }
    } else {
      nextAreas = { ...liveAreasRef.current, ...frame.areasByZone };
      nextScale = frame.scaleFactor;
    }

    liveAreasRef.current = nextAreas;
    const snap = evaluateFastCalc(constants, nextAreas);
    const spatial = evaluateSpatialComposite({
      primaryFloorTotal: snap.replacement.total,
      primaryFloorKnownSubtotal: snap.replacement.knownSubtotal,
      budget: constants.budget,
      zoneIds: zoneIdsRef.current,
      wallPolygonsByZone: wallPolygonsRef.current,
      primaryAreasByZone: nextAreas,
      metersPerUnit: nextScale,
      roomWalls: roomWallsRef.current,
      roomSplices: nextSplices,
      floorCandidates: floorCandidatesRef.current,
    });
    paintFastCalcToDom(snap, spatial);
  }, [paintFastCalcToDom]);

  const handleLiveGeometryCommit = useCallback((commit: LiveGeometryCommit) => {
    const currentDraft = draftRef.current;
    const constants = lockedConstantsRef.current;
    if (!currentDraft || !constants) return;

    const nextMeasurements = { ...currentDraft.measurements };
    const nextAreas = { ...liveAreasRef.current };

    if (commit.kind === 'vertex') {
      setPointsByZone(prev => ({ ...prev, [commit.zoneId]: commit.points }));
      const formatted = formatAreaForBackend(commit.areaM2);
      nextAreas[commit.zoneId] = Number(formatted);
      nextMeasurements[commit.zoneId] = {
        quantity: formatted,
        confirmed: true,
        note: commit.noteOverride || '墙体边界内实时收缩试算（原墙体边界锁定）',
      };
    } else if (commit.kind === 'splice') {
      setRoomSplices(prev => {
        const cur = prev[commit.zoneId];
        return cur ? { ...prev, [commit.zoneId]: { ...cur, ratio: commit.ratio } } : prev;
      });
      const formatted = formatAreaForBackend(commit.primaryAreaM2);
      nextAreas[commit.zoneId] = Number(formatted);
      nextMeasurements[commit.zoneId] = {
        quantity: formatted,
        confirmed: true,
        note: `房间内拼接主材区（比例 ${Math.round(commit.ratio * 100)}%，原墙体边界锁定）`,
      };
    } else {
      setScaleMultiplier(commit.scaleMultiplier);
      for (const [zid, areaM2] of Object.entries(commit.areasByZone)) {
        if (nextMeasurements[zid]) {
          const formatted = formatAreaForBackend(areaM2);
          nextAreas[zid] = Number(formatted);
          nextMeasurements[zid] = {
            quantity: formatted,
            confirmed: true,
            note: `图纸比例尺实时试算 ${commit.scaleMultiplier.toFixed(2)}×（墙面与节点同步缩放）`,
          };
        }
      }
    }

    liveAreasRef.current = nextAreas;
    const snap = evaluateFastCalc(constants, nextAreas);
    setLiveSnapshot(snap);
    setSyncState('syncing');
    setError('');
    setNotice('');
    setDraft({ ...currentDraft, measurements: nextMeasurements });
  }, []);

  const handleResetGeometry = useCallback(() => {
    if (!saved || !draft) return;
    setPointsByZone({});
    setScaleMultiplier(1);
    setRoomSplices(prev => {
      const next: Record<string, RoomSpliceConfig> = {};
      for (const [zid, cfg] of Object.entries(prev)) next[zid] = { ...cfg, enabled: false };
      return next;
    });
    setLiveSnapshot(null);
    setSyncState('idle');
    setDraft({ ...draft, measurements: structuredClone(saved.study.changes.measurements) });
    setNotice('已复位所有区域边界、拼接切分与比例尺到原始确认图纸。');
  }, [saved, draft]);

  // Toggle or update room floor splice (automatically keeps primary + secondary = 100% of room walls!)
  function updateSelectedSplice(patch: Partial<RoomSpliceConfig>) {
    if (!selectedId || !draft || !zone?.points?.length) return;
    const fallbackSec = floorCandidates.find(c => c.id !== draft.assignments[selectedId])?.id ?? floorCandidates[0]?.id ?? '';
    const currentCfg = roomSplices[selectedId] ?? makeDefaultSpliceConfig(fallbackSec);
    const nextCfg: RoomSpliceConfig = { ...currentCfg, ...patch };
    setRoomSplices(prev => ({ ...prev, [selectedId]: nextCfg }));

    const wallPoly = zone.points as Point2D[];
    const nextMeasurements = { ...draft.measurements };
    if (nextCfg.enabled) {
      const split = clipPolygonByAxis(wallPoly, nextCfg.axis, nextCfg.ratio);
      const primArea = polygonAreaM2(split.primary, activeScaleFactor);
      const formatted = formatAreaForBackend(primArea);
      nextMeasurements[selectedId] = {
        quantity: formatted,
        confirmed: true,
        note: `房间内拼接主材区（比例 ${Math.round(nextCfg.ratio * 100)}%，副材见拼接分项）`,
      };
      if (lockedConstantsRef.current) {
        const nextAreas = { ...liveAreasRef.current, [selectedId]: Number(formatted) };
        setLiveSnapshot(evaluateFastCalc(lockedConstantsRef.current, nextAreas));
      }
      change({ ...draft, measurements: nextMeasurements });
    } else if (patch.enabled === false) {
      const fullArea = polygonAreaM2(wallPoly, activeScaleFactor);
      const savedQty = saved?.study.changes.measurements[selectedId]?.quantity;
      const restored = Math.abs(scaleMultiplier - 1) < 1e-4 && savedQty ? savedQty : formatAreaForBackend(fullArea);
      nextMeasurements[selectedId] = {
        quantity: restored,
        confirmed: true,
        note: saved?.study.changes.measurements[selectedId]?.note || '恢复整室墙内地面面积',
      };
      change({ ...draft, measurements: nextMeasurements });
    }
  }

  function updateSelectedWall(patch: Partial<RoomWallConfig>) {
    if (!selectedId) return;
    setRoomWalls(prev => ({
      ...prev,
      [selectedId]: { ...(prev[selectedId] ?? makeDefaultWallConfig()), ...patch },
    }));
  }

  function applyWallMaterialToAll(materialId: string) {
    setRoomWalls(prev => {
      const next: Record<string, RoomWallConfig> = {};
      for (const zid of zoneIds) {
        const cur = prev[zid] ?? makeDefaultWallConfig();
        next[zid] = { ...cur, enabled: materialId !== 'wall-none', materialId };
      }
      return next;
    });
    setNotice(`已将「${getWallMaterial(materialId).name}」应用到全部 ${zoneIds.length} 个房间墙面。`);
  }

  function change(next: Changes) {
    if (pricingKey(next) !== draftPricingKey) {
      sequence.current++;
      setPreview(null);
      setPending(true);
      setSyncState('syncing');
    }
    setError('');
    setNotice('');
    setDraft(next);
  }

  function switchStudyTarget(raw: string) {
    if (hasDraft || uncertain) {
      setNotice('当前有未保存修改，请先保存或取消修改再切换试算。');
      return;
    }
    const next = valueToTarget(raw);
    setTarget(next);
    const nextHash = next.kind === 'confirmed' ? `#poc/studies/${next.workspace}/${encodeURIComponent(next.studyId)}` : '#poc';
    window.history.replaceState(null, '', nextHash);
  }

  // Modal helpers for creating a confirmed study via POST /api/poc/studies
  const loadWorkbenchesForModal = useCallback(async (ws: Workspace) => {
    setCreateLoading(true);
    setCreateError('');
    setSelectedWbDetail(null);
    try {
      const list = await request<WorkbenchSummary[]>(ws, 'workbenches', 'GET');
      setWorkbenches(list);
      if (list.length) {
        setSelectedWbId(list[0].id);
        const detail = await request<WorkbenchResponse>(ws, `workbenches/${list[0].id}`, 'GET');
        setSelectedWbDetail(detail);
        const eligibleZones = detail.board.zones.filter(z => z.surface_type === 'floor' && z.unit === 'm2' && !!z.drawing_id && !!z.region_id && z.quantity != null);
        const floorMats = detail.board.materials.filter(m => m.unit === 'm2' && Array.isArray((m as unknown as { uses?: string[] }).uses) && ((m as unknown as { uses?: string[] }).uses ?? []).includes('floor'));
        setCreateName(`${detail.board.name} · 双方案试算`);
        setCreateZoneIds(eligibleZones.slice(0, 4).map(z => z.id));
        setCreateBaselineMat(floorMats[0]?.id ?? '');
        setCreateAltMats(floorMats.slice(1, 4).map(m => m.id));
      } else {
        setSelectedWbId('');
      }
    } catch (e) {
      setCreateError(errorText(e));
    } finally {
      setCreateLoading(false);
    }
  }, []);

  async function openCreateStudyModal() {
    if (hasDraft || uncertain) {
      setNotice('当前有未保存修改，请先保存或取消后再新建试算。');
      return;
    }
    setCreateModalOpen(true);
    await loadWorkbenchesForModal(createWorkspace);
  }

  async function onSelectModalWorkbench(wbId: string) {
    setSelectedWbId(wbId);
    setCreateError('');
    if (!wbId) { setSelectedWbDetail(null); return; }
    setCreateLoading(true);
    try {
      const detail = await request<WorkbenchResponse>(createWorkspace, `workbenches/${wbId}`, 'GET');
      setSelectedWbDetail(detail);
      const eligibleZones = detail.board.zones.filter(z => z.surface_type === 'floor' && z.unit === 'm2' && !!z.drawing_id && !!z.region_id && z.quantity != null);
      const floorMats = detail.board.materials.filter(m => m.unit === 'm2' && Array.isArray((m as unknown as { uses?: string[] }).uses) && ((m as unknown as { uses?: string[] }).uses ?? []).includes('floor'));
      setCreateName(`${detail.board.name} · 双方案试算`);
      setCreateZoneIds(eligibleZones.slice(0, 4).map(z => z.id));
      setCreateBaselineMat(floorMats[0]?.id ?? '');
      setCreateAltMats(floorMats.slice(1, 4).map(m => m.id));
    } catch (e) {
      setCreateError(errorText(e));
    } finally {
      setCreateLoading(false);
    }
  }

  async function submitCreateConfirmedStudy() {
    if (!selectedWbDetail) return;
    const board = selectedWbDetail.board;
    if (!createName.trim()) { setCreateError('请输入试算名称。'); return; }
    if (!createZoneIds.length || createZoneIds.length > 4) { setCreateError('请选择 1 至 4 个已确认图纸的地面区域。'); return; }
    const baseMat = board.materials.find(m => m.id === createBaselineMat);
    if (!baseMat) { setCreateError('请选择至少一种带 floor 适用标签的地面材料作为基准。'); return; }
    const makeSelection = (mId: string) => {
      const m = board.materials.find(item => item.id === mId)!;
      const q = board.quotes.find(item => item.material_id === m.id && item.material_revision === m.revision && item.status === 'approved')
        ?? board.quotes.find(item => item.material_id === m.id && item.material_revision === m.revision)
        ?? null;
      return { material_id: m.id, material_revision: m.revision, quote_id: q ? q.id : null, quote_revision: q ? q.revision : null };
    };
    const baseChoice = makeSelection(baseMat.id);
    const payload = {
      name: createName.trim(),
      workbench_id: board.id,
      expected_workbench_revision: board.revision,
      zone_ids: createZoneIds,
      baseline: Object.fromEntries(createZoneIds.map(zid => [zid, baseChoice])),
      alternatives: createAltMats.filter(id => id !== baseMat.id).map(makeSelection),
    };
    setCreateLoading(true);
    setCreateError('');
    try {
      const created = await request<Result>(createWorkspace, 'poc/studies', 'POST', payload);
      setCreateModalOpen(false);
      await refreshStudiesList();
      const nextTarget: StudyTarget = { kind: 'confirmed', workspace: createWorkspace, studyId: created.study.id };
      window.history.replaceState(null, '', `#poc/studies/${createWorkspace}/${encodeURIComponent(created.study.id)}`);
      setTarget(nextTarget);
      adopt(created);
      setNotice(`已建立确认试算「${created.study.name ?? created.study.id}」v1。`);
    } catch (e) {
      setCreateError(errorText(e));
    } finally {
      setCreateLoading(false);
    }
  }

  async function create() {
    if (mutation.current) return;
    mutation.current = true;
    setBusy(true);
    setError('');
    const options = beginOperation('create');
    try {
      adopt(await request<Result>('demo', 'poc', 'POST', undefined, options));
      setNotice('固定样本已就绪；旧工作室与原图保持独立。');
    } catch (e) {
      if (!(e instanceof HttpError) || e.status >= 500) {
        setUncertain({ revision: null });
        setRetryAction('verify');
        setError('建立结果尚未核对。请先核对本地版本。');
      } else setError(errorText(e));
    } finally {
      mutation.current = false;
      setBusy(false);
      endOperation();
    }
  }

  async function save() {
    if (!saved || !draft || loading || !dirty || !current || pending || areaDirty || budgetDirty || mutation.current || uncertain) return;
    const sent = { revision: saved.study.revision, changes: structuredClone(draft) };
    mutation.current = true;
    setBusy(true);
    setError('');
    const options = beginOperation('save');
    const savePath = target.kind === 'confirmed' ? `poc/studies/${target.studyId}` : 'poc';
    try {
      const data = await request<Result>(activeWorkspace, savePath, 'PATCH', { expected_revision: sent.revision, changes: sent.changes }, options);
      adopt(data);
      setNotice(`已保存 v${data.study.revision}，区域与报价版本已冻结。`);
      void refreshStudiesList();
    } catch (e) {
      if (!(e instanceof HttpError) || e.status === 409 || e.status >= 500) {
        setUncertain(sent);
        setRetryAction('verify');
        setError('保存回执未确认，草稿已保留。请先核对保存结果。');
      } else setError(errorText(e));
    } finally {
      mutation.current = false;
      setBusy(false);
      endOperation();
    }
  }

  async function verifySave() {
    if (!uncertain || mutation.current) return;
    mutation.current = true;
    setBusy(true);
    setError('');
    const options = beginOperation('verify');
    const getPath = target.kind === 'confirmed' ? `poc/studies/${target.studyId}` : 'poc';
    try {
      const data = await request<Result | { study: null }>(activeWorkspace, getPath, 'GET', undefined, options);
      if (data.study && (uncertain.revision === null || same(data.study.changes, uncertain.changes))) {
        adopt(data as Result);
        setNotice(`已核对本地 v${data.study.revision}，保存成功。`);
      } else if ((!data.study && uncertain.revision === null) || (data.study?.revision === uncertain.revision && same(data.study.changes, saved?.study.changes))) {
        setUncertain(null);
        setNotice('未发现新版本；草稿保留，可重新保存。');
      } else {
        setError('本地已有不同版本；草稿保留。请重开并确认是否放弃草稿。');
      }
    } catch (e) {
      setError(`核对失败：${errorText(e)}`);
    } finally {
      mutation.current = false;
      setBusy(false);
      endOperation();
    }
  }

  function cancelWaiting() {
    if (operation) { operationController.current?.abort(); return; }
    sequence.current++;
    previewController.current?.abort();
    if (previewTimerRef.current !== null) {
      window.clearTimeout(previewTimerRef.current);
      previewTimerRef.current = null;
    }
    setPending(false);
    setSyncState('idle');
    setRetryAction('preview');
    setError('已取消重算等待；草稿保留。');
  }

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void save(); }
    };
    addEventListener('keydown', key);
    return () => removeEventListener('keydown', key);
  });

  function cancel() {
    if (!saved) return;
    if (uncertain) { setError('保存结果尚未核对；请先核对，再取消修改。'); setRetryAction('verify'); return; }
    adopt(saved);
    setNotice('已取消本次修改，恢复已保存版本。');
    setConfirmReload(false);
  }

  function select(id: string) {
    if (!draft || busy || loading || uncertain) return;
    if (areaDirty) { setFormError('当前面积尚未确认。请先确认或取消面积编辑，再选择其他区域。'); return; }
    change({ ...draft, selected_zone: id });
  }

  function confirmArea() {
    if (!draft || !zone || uncertain) return;
    if (!/^\d+(\.\d{1,12})?$/.test(area) || Number(area) <= 0 || Number(area) > 1000000) {
      setFormError('请输入大于 0 且不超过 1,000,000 的面积，最多 12 位小数。');
      return;
    }
    if (!note.trim()) {
      setFormError('请填写计量说明，说明面积的确认或修改依据。');
      return;
    }
    setFormError('');
    const nextDraft = { ...draft, measurements: { ...draft.measurements, [selectedId]: { quantity: area, note, confirmed: true } } };
    if (lockedConstantsRef.current) {
      const nextAreas = { ...liveAreasRef.current, [selectedId]: Number(area) };
      setLiveSnapshot(evaluateFastCalc(lockedConstantsRef.current, nextAreas));
    }
    change(nextDraft);
  }

  function confirmBudget() {
    if (!draft || uncertain) return;
    if (budget && (!/^\d+(\.\d{1,2})?$/.test(budget) || Number(budget) > 1000000000)) {
      setFormError('预算请输入非负金额，最多两位小数；留空表示未设预算。');
      return;
    }
    setFormError('');
    change({ ...draft, budget: budget || null });
  }

  async function exportSchedule() {
    if (!saved || hasDraft || mutation.current || uncertain) return;
    mutation.current = true;
    setBusy(true);
    setError('');
    const options = beginOperation('export');
    const exportUrl = target.kind === 'confirmed'
      ? `/api/poc/studies/${target.studyId}/export?workspace=${target.workspace}&expected_revision=${saved.study.revision}`
      : `/api/poc/export?expected_revision=${saved.study.revision}`;
    try {
      const blob = await withRequestDeadline(async signal => {
        const response = await fetch(exportUrl, { signal });
        if (!response.ok) { const body = await response.json(); throw new Error(body.detail || '清单导出失败，请重试。'); }
        return response.blob();
      }, options);
      const link = document.createElement('a');
      const href = URL.createObjectURL(blob);
      link.href = href;
      link.download = `材研-双方案-v${saved.study.revision}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(href), 5000);
      setNotice(`已生成 v${saved.study.revision} 双方案清单，包含区域、报价版本与采购组。`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      mutation.current = false;
      setBusy(false);
      endOperation();
    }
  }

  const ctx: Context = {
    state,
    workspace: activeWorkspace,
    run: async action => action(),
    reload: async () => {},
    navigate: () => { location.hash = 'projects'; },
    edit: () => {},
    importData: () => {},
  };

  const snapshots = current?.study.catalog_snapshots ?? saved?.study.catalog_snapshots;
  const selectedKey = isConfirmedStudy
    ? (scheme === 'baseline' ? saved?.study.baseline_assignments?.[selectedId] : draft?.assignments[selectedId])
    : (scheme === 'baseline' ? 'poc-tile-01' : draft?.assignments[selectedId]);
  const selectedConfirmedSnap = isConfirmedStudy && selectedKey ? saved?.study.selections?.[selectedKey] : undefined;
  const selectedSnapshot = !isConfirmedStudy && scheme === 'replacement' ? snapshots?.[draft?.assignments[selectedId] ?? ''] : undefined;
  const material = selectedConfirmedSnap?.material ?? selectedSnapshot?.material ?? materials.find(m => m.id === selectedKey);
  const quote = selectedConfirmedSnap ? selectedConfirmedSnap.quote : selectedSnapshot ? selectedSnapshot.engineQuote : source?.quotes.find(q => q.material_id === material?.id);
  const scene = (current ?? saved)?.[scheme];

  // Selected room's wall & splice state
  const selectedWall = roomWalls[selectedId] ?? makeDefaultWallConfig();
  const selectedWallMat = getWallMaterial(selectedWall.materialId);
  const selectedWallDetail = getDetailAssembly(selectedWall.detailId);
  const selectedSplice = roomSplices[selectedId] ?? makeDefaultSpliceConfig(floorCandidates[1]?.id ?? floorCandidates[0]?.id ?? '');
  const selectedSpliceDetail = getDetailAssembly(selectedSplice.detailId);
  const selectedWallPoly = wallPolygonsByZone[selectedId];
  const selectedWallPerimM = selectedWallPoly ? polygonPerimeterM(selectedWallPoly, activeScaleFactor) : 0;
  const selectedWallNetM2 = selectedWall.enabled && selectedWall.materialId !== 'wall-none'
    ? Math.max(0, selectedWallPerimM * selectedWall.heightM - selectedWall.openingDeductionM2)
    : 0;
  const selectedRoomWallAreaM2 = selectedWallPoly ? polygonAreaM2(selectedWallPoly, activeScaleFactor) : 0;

  // Display values: authoritative backend Decimal when synced, instant fastCalc snapshot during 300ms window
  const hasFastPreview = !current && liveSnapshot !== null;
  const displayArea = current ? quantity(current.replacement.computed.area) : hasFastPreview ? formatQtyFast(liveSnapshot.replacement.area, 2) : quantity(saved?.replacement.computed.area);
  const displayBaseline = current ? money(current.baseline.computed.estimate.total) : hasFastPreview ? formatMoneyFast(liveSnapshot.baseline.total) : '正在重算…';
  const displayReplacement = current ? money(current.replacement.computed.estimate.total) : hasFastPreview ? formatMoneyFast(liveSnapshot.replacement.total) : '正在重算…';
  const rawDiff = current ? (current.difference != null ? Number(current.difference) : null) : hasFastPreview ? liveSnapshot.difference : undefined;
  const displayDiffLabel = rawDiff == null ? '地面差额' : rawDiff <= 0 ? '地面较基准节省' : '地面较基准增加';
  const displayDiff = rawDiff === undefined ? '正在重算…' : rawDiff == null ? '待计价' : formatMoneyFast(Math.abs(rawDiff));
  const displayAddon = formatMoneyFast(spatialComposite.totalAddonCost);
  const displayGrand = formatMoneyFast(spatialComposite.grandTotal);
  const rawGrandGap = spatialComposite.grandBudgetGap;
  const displayBudgetStatus = draft?.budget == null
    ? '未设预算'
    : rawGrandGap == null
      ? '费用不完整，不能判断预算'
      : `${rawGrandGap < 0 ? '综合超预算' : '综合预算余量'} ${formatMoneyFast(Math.abs(rawGrandGap))}`;
  const displayBoxes = formatSpatialFoot(
    current ? summarizeBoxesFromComputed(current, scheme) : hasFastPreview ? summarizeBoxesFromFast(liveSnapshot, scheme) : '',
    spatialComposite,
  );

  const searchQ = search.trim().toLowerCase();
  const candidates = materials.filter(m => `${m.name} ${m.sku}`.toLowerCase().includes(searchQ));
  const filteredSelections = confirmedSelections.filter(s => `${s.material.name} ${s.material.sku} ${s.material.spec}`.toLowerCase().includes(searchQ));
  const filteredWalls = WALL_MATERIALS.filter(w => `${w.name} ${w.code} ${w.spec}`.toLowerCase().includes(searchQ));
  const filteredDetails = DETAIL_LIBRARY.filter(d => `${d.code} ${d.name} ${d.applicable}`.toLowerCase().includes(searchQ));

  const canSave = dirty && !pending && !!current && !busy && !loading && !areaDirty && !budgetDirty && !error && !uncertain;
  const canExport = !!saved && !hasDraft && !busy && !loading && !uncertain;
  const reopen = () => hasDraft || uncertain ? setConfirmReload(true) : void load();
  const retryFailed = () => {
    if (retryAction === 'verify') void verifySave();
    else if (retryAction === 'preview') setAttempt(v => v + 1);
    else if (retryAction === 'export') void exportSchedule();
    else if (retryAction === 'save') void save();
    else if (retryAction === 'create') void create();
    else reopen();
  };
  const addMaterialToPool = (card: CompareMaterialCard, openCompare?: boolean) => {
    setCustomPoolCards(prev => [card, ...prev.filter(c => c.id !== card.id)]);
    setNotice(`已将「${card.name}」加入横向比选池。`);
    if (openCompare) {
      setCompareInitDomain('floor');
      setActiveView('compare');
    }
  };

  const modalEligibleZones = selectedWbDetail?.board.zones.filter(z => z.surface_type === 'floor' && z.unit === 'm2' && !!z.drawing_id && !!z.region_id && z.quantity != null) ?? [];
  const modalFloorMaterials = selectedWbDetail?.board.materials.filter(m => m.unit === 'm2' && Array.isArray((m as unknown as { uses?: string[] }).uses) && ((m as unknown as { uses?: string[] }).uses ?? []).includes('floor')) ?? [];

  return (
    <div
      ref={rootRef}
      className={cn('aurora-studio', reduced && 'reduce-motion')}
      data-studio-theme={studioTheme}
    >
      {/* ── UNIFIED 48PX ARCHITECTURAL STUDIO TOP BAR ──────────────────── */}
      <header className="no-print h-12 shrink-0 px-3 flex items-center justify-between gap-2 border-b border-border studio-glass relative z-30">
        {/* Left: Brand & Study Selector */}
        <div className="flex items-center gap-2 min-w-0">
          <a
            href="#poc"
            onClick={e => { e.preventDefault(); setActiveView('plan'); }}
            className="flex items-center gap-2 pr-1.5 text-foreground hover:opacity-85 transition-opacity shrink-0"
            aria-label="材研 Aurora 首页"
          >
            <span className="tech-chamfer-tr w-7 h-7 bg-primary text-primary-foreground flex items-center justify-center shadow-xs">
              <svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true">
                <path d="M2 15 10 2l8 13H2Zm0 0 8 3 8-3M10 2v16" fill="none" stroke="currentColor" strokeWidth="1.6" />
              </svg>
            </span>
            <div className="hidden xl:flex flex-col leading-none">
              <span className="font-display text-[15px] font-extrabold tracking-wider uppercase">AURORA // 材研</span>
              <span className="font-mono text-[9px] tracking-[0.18em] text-muted-foreground uppercase">SPEC-SYS · 02</span>
            </div>
          </a>

          <span className="h-4 w-px bg-border hidden sm:block" />

          <div className="flex items-center gap-1.5 min-w-0">
            <label htmlFor="au-study-select" className="sr-only">切换试算</label>
            <select
              id="au-study-select"
              aria-label="切换试算来源"
              value={targetToValue(target)}
              disabled={busy || loading}
              onChange={e => switchStudyTarget(e.target.value)}
              className="h-7 max-w-[185px] px-2 rounded-[var(--studio-radius-ctrl)] border border-border bg-secondary/75 text-foreground text-[11.5px] font-medium truncate focus:outline-none focus:border-accent"
            >
              <option value="legacy">默认四区样本 · demo</option>
              {studiesList.map(item => (
                <option key={`${item.workspace}:${item.id}`} value={`confirmed:${item.workspace}:${item.id}`}>
                  [{item.workspace}] {item.name} · v{item.revision}
                </option>
              ))}
            </select>
            <StudioButton
              tone="surface"
              density="xs"
              title="从已确认工作台新建双方案试算 (/api/poc/studies)"
              disabled={busy || loading}
              onClick={() => void openCreateStudyModal()}
            >
              <Plus size={12} />新建
            </StudioButton>
          </div>
        </div>

        {/* Center: 3-Mode Peer Navigation */}
        <nav
          aria-label="工作台主视图切换"
          className="inline-flex items-center gap-0.5 p-0.5 rounded-[var(--studio-radius-ctrl)] bg-secondary border border-border shrink-0"
        >
          <button
            type="button"
            data-testid="nav-view-plan"
            onClick={() => setActiveView('plan')}
            className={cn(
              'inline-flex items-center gap-1.5 h-7 px-2.5 rounded-[calc(var(--studio-radius-ctrl)-2px)] text-xs font-medium transition-all cursor-pointer whitespace-nowrap',
              activeView === 'plan'
                ? 'bg-card text-foreground font-semibold shadow-xs'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <Ruler size={13} />图纸算量
          </button>
          <button
            type="button"
            data-testid="nav-view-compare"
            disabled={!saved || loading}
            onClick={() => { setCompareInitDomain('floor'); setActiveView('compare'); }}
            className={cn(
              'inline-flex items-center gap-1.5 h-7 px-2.5 rounded-[calc(var(--studio-radius-ctrl)-2px)] text-xs font-medium transition-all cursor-pointer whitespace-nowrap disabled:opacity-40',
              activeView === 'compare'
                ? 'bg-card text-foreground font-semibold shadow-xs'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <Columns3 size={13} />横向比选 & 3D
            {customPoolCards.length > 0 && (
              <span className="px-1.5 py-0.2 rounded-full text-[10px] font-mono bg-[var(--studio-signal-soft)] text-[var(--studio-signal-strong)]">
                +{customPoolCards.length}
              </span>
            )}
          </button>
          <button
            type="button"
            data-testid="nav-view-discover"
            disabled={!saved || loading}
            onClick={() => setActiveView('discover')}
            className={cn(
              'inline-flex items-center gap-1.5 h-7 px-2.5 rounded-[calc(var(--studio-radius-ctrl)-2px)] text-xs font-medium transition-all cursor-pointer whitespace-nowrap disabled:opacity-40',
              activeView === 'discover'
                ? 'bg-card text-foreground font-semibold shadow-xs'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <Sparkles size={13} />AI 搜材与小样入库
          </button>
        </nav>

        {/* Right: Dual-Edition + Dark Switcher & Actions */}
        <div className="flex items-center gap-1.5 shrink-0">
          <div
            role="group"
            aria-label="切换视觉版本"
            data-testid="theme-switcher"
            className="hidden md:inline-flex items-center gap-0.5 p-0.5 rounded-[var(--studio-radius-ctrl)] bg-secondary border border-border"
          >
            {STUDIO_THEMES.map(t => (
              <button
                key={t.id}
                type="button"
                data-testid={`theme-${t.id}`}
                title={`${t.label} (${t.en})`}
                aria-pressed={studioTheme === t.id}
                onClick={() => changeStudioTheme(t.id)}
                className={cn(
                  'inline-flex items-center gap-1.5 h-6 px-2 rounded-[calc(var(--studio-radius-ctrl)-2px)] text-[11px] font-medium transition-all cursor-pointer whitespace-nowrap',
                  studioTheme === t.id
                    ? 'bg-card text-foreground font-semibold shadow-xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <span className="w-2 h-2 rounded-full border border-black/20 shrink-0" style={{ background: t.dot }} />
                {t.shortLabel}
              </button>
            ))}
          </div>

          <span
            className={cn(
              'hidden 2xl:inline-flex items-center gap-1.5 px-2 h-6 rounded-full text-[11px] font-mono border',
              hasDraft
                ? 'bg-[var(--studio-signal-soft)] text-[var(--studio-signal-strong)] border-[var(--studio-signal)]/35'
                : 'bg-secondary text-muted-foreground border-border',
            )}
          >
            <span className={cn('w-1.5 h-1.5 rounded-full', hasDraft ? 'bg-[var(--studio-signal)]' : 'bg-[var(--studio-save)]')} />
            {saved ? `v${saved.study.revision}${hasDraft ? ' · 未保存' : ''}` : '未建立'}
          </span>

          <div className="flex items-center gap-1">
            <StudioButton tone="ghost" density="square" title="取消修改" aria-label="取消修改" disabled={!hasDraft || busy || !!uncertain} onClick={cancel}>
              <Undo2 size={14} />
            </StudioButton>
            <StudioButton tone="ghost" density="square" title="重开已保存版本" aria-label="重开" disabled={busy || loading || !saved} onClick={reopen}>
              <RefreshCw size={14} />
            </StudioButton>
            <StudioButton tone={canSave ? 'signal' : 'ghost'} density="square" title="保存版本 · ⌘ / Ctrl S" aria-label="保存版本" disabled={!canSave} onClick={() => void save()}>
              <Save size={14} />
            </StudioButton>
            <StudioButton tone="surface" density="sm" disabled={!canExport} onClick={() => void exportSchedule()}>
              <Download size={13} /><span className="hidden xl:inline">导出 CSV</span>
            </StudioButton>
            <a
              href="#workbench"
              onClick={e => { if (hasDraft) { e.preventDefault(); setNotice('有未保存修改，请保存或取消后再进入原工作室。'); } }}
              className="inline-flex items-center gap-0.5 h-7 px-2 rounded-[var(--studio-radius-ctrl)] text-[11px] text-muted-foreground hover:text-foreground hover:bg-secondary/80 transition-colors whitespace-nowrap"
              title="切换至原工作台 (#workbench)"
            >
              原工作室 <ArrowUpRight size={11} />
            </a>
          </div>
        </div>
      </header>

      {/* ── MAIN WORKSPACE CONTENT ─────────────────────────────────────── */}
      {!saved || !draft ? (
        <main className="flex-1 flex flex-col items-center justify-center gap-3 p-8 text-center relative z-10">
          <div className="w-12 h-12 rounded-[var(--studio-radius-card)] studio-surface flex items-center justify-center text-muted-foreground">
            <FileText size={24} />
          </div>
          <h2 className="text-base font-semibold">{loading ? '正在读取本地试算…' : error ? '试算暂时无法读取' : '从已校核的四个区域开始'}</h2>
          <p className="text-xs text-muted-foreground max-w-md leading-relaxed">
            保留真实底图与房间墙体硬边界，在同面积、同币种、同费用口径下同步算量地面、拼接、墙面与节点。
          </p>
          {!loading && !error && !uncertain && target.kind === 'legacy' && (
            <StudioButton tone="primary" density="lg" disabled={busy || !available} onClick={() => void create()}>
              {busy ? '正在建立…' : '打开固定样本'}<ChevronRight size={15} />
            </StudioButton>
          )}
          {!available && <p role="alert" className="text-xs text-[var(--studio-veto)]">缺少固定源样本，请恢复此隔离副本随附的数据目录。</p>}
          <small className="text-[11px] text-muted-foreground">支持 60fps 墙界内拖拽实时算量 · 3D GTAO 轴测比选 · AI 自主搜材与小样入库</small>
        </main>
      ) : activeView === 'compare' ? (
        <main className="flex-1 min-h-0 flex flex-col relative z-10 overflow-hidden">
          <CompareStudio
            studyName={isConfirmedStudy ? (saved.study.name ?? '确认试算') : '四区域地面材料试算'}
            studyRevision={saved.study.revision}
            zoneName={zone?.name ?? '当前区域'}
            zonePolygon={wallPolygonsByZone[selectedId]}
            activeWallColor={getWallMaterial(selectedWall.materialId).color}
            activeWallName={getWallMaterial(selectedWall.materialId).name}
            activeWallCategory={getWallMaterial(selectedWall.materialId).category}
            wallHeightM={selectedWall.heightM}
            zoneFloorAreaM2={Number(measurement?.quantity ?? selectedRoomWallAreaM2 ?? 0)}
            totalFloorAreaM2={Number(current?.replacement.computed.area ?? saved.replacement.computed.area ?? 0)}
            zoneWallAreaM2={selectedWallNetM2 || Math.max(10, selectedWallPerimM * 2.8 - 2.1)}
            totalWallAreaM2={spatialComposite.wallNetAreaM2 || Math.max(40, selectedWallNetM2)}
            budget={draft.budget ? Number(draft.budget) : null}
            costBoundaryLabel={source?.cost_boundary === 'landed' ? 'CNY · 含税运口径' : 'CNY · 仅材料含税口径'}
            initialBaselineId={selectedKey || studyFloorCompareCards[0]?.id || ''}
            initialDomain={compareInitDomain}
            studioTheme={studioTheme}
            studyFloorCards={studyFloorCompareCards}
            customPoolCards={customPoolCards}
            isConfirmedStudy={isConfirmedStudy}
            onAdoptFloor={card => {
              if (!card.applyToken) return;
              setScheme('replacement');
              if (draft.assignments[selectedId] !== card.applyToken) {
                change({ ...draft, assignments: { ...draft.assignments, [selectedId]: card.applyToken } });
                setNotice(`已从横向比选采纳「${card.name}」至 ${zone?.name.split(' · ')[0]}。`);
              }
            }}
            onAdoptWall={wallId => {
              updateSelectedWall({ enabled: true, materialId: wallId });
              setNotice(`已从横向比选采纳墙面材料「${getWallMaterial(wallId).name}」至 ${zone?.name.split(' · ')[0]}。`);
            }}
            onOpenDiscover={() => setActiveView('discover')}
            onBackToPlan={() => setActiveView('plan')}
          />
        </main>
      ) : activeView === 'discover' ? (
        <main className="flex-1 min-h-0 flex flex-col relative z-10 overflow-hidden">
          <MaterialDiscoveryStudio
            zoneName={zone?.name ?? '当前区域'}
            baselineName={material?.name ?? '浅灰哑光砖'}
            baselinePrice={quote?.unit_price ? Number(quote.unit_price) : null}
            customPool={customPoolCards}
            onAddMaterialToPool={addMaterialToPool}
          />
        </main>
      ) : (
        <main className="flex-1 min-h-0 flex relative z-10 overflow-hidden" aria-busy={loading}>
          {/* ── LEFT TACTICAL ZONE MANIFEST ─────────────────────────────── */}
          {regionsVisible && (
            <aside
              aria-label="区域列表"
              className="w-[228px] shrink-0 border-r border-border bg-card/90 backdrop-blur-md flex flex-col min-h-0"
            >
              <div className="px-3 py-2 border-b border-border flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="w-1 h-3 bg-[var(--studio-signal)]" />
                  <span className="font-mono text-[10px] font-semibold tracking-[0.16em] text-muted-foreground uppercase">
                    ZONES // {String(source!.zones.length).padStart(2, '0')}
                  </span>
                </div>
                <StudioButton tone="ghost" density="square" title="收起区域列表" aria-label="收起区域列表" onClick={() => setRegionsVisible(false)}>
                  <PanelLeftClose size={13} />
                </StudioButton>
              </div>
              <div className="tech-ruler-x border-b border-border/60 shrink-0" />

              <div className="px-3 py-3 border-b border-border bg-[var(--studio-card-subtle)] flex items-end justify-between gap-2">
                <div className="shrink-0">
                  <div className="font-mono text-[9.5px] tracking-[0.14em] uppercase text-muted-foreground whitespace-nowrap">NET AREA</div>
                  <div className="font-mono text-[9.5px] text-[var(--studio-signal-strong)] mt-0.5 flex items-center gap-1 whitespace-nowrap">
                    <Lock size={9} />WALL-LOCKED
                  </div>
                </div>
                <strong className="studio-hero-num font-display text-[30px] font-extrabold tabular-nums leading-none tracking-tight text-foreground">
                  <span ref={totalAreaRef}>{displayArea}</span>
                  <small className="font-mono text-[11px] font-medium text-muted-foreground ml-1">m²</small>
                </strong>
              </div>

              <div className="flex-1 min-h-0 overflow-auto p-2 flex flex-col gap-1.5">
                {source!.zones.map((z, i) => {
                  const assignedKey = draft.assignments[z.id];
                  const m = isConfirmedStudy
                    ? saved.study.selections?.[assignedKey]?.material
                    : snapshots?.[assignedKey]?.material ?? materials.find(item => item.id === assignedKey);
                  const measure = draft.measurements[z.id];
                  const wc = roomWalls[z.id];
                  const sp = roomSplices[z.id];
                  const wMat = wc?.enabled && wc.materialId !== 'wall-none' ? getWallMaterial(wc.materialId) : null;
                  const isSel = selectedId === z.id;
                  const swatchHex = m ? (AUTHENTIC_TILE_COLORS[m.id] ?? m.color ?? '#8E9094') : '#8E9094';
                  return (
                    <button
                      key={z.id}
                      type="button"
                      aria-pressed={isSel}
                      disabled={busy || loading || !!uncertain}
                      onClick={() => select(z.id)}
                      className={cn(
                        'tech-chamfer-tr relative w-full text-left pl-3 pr-2.5 py-2 border transition-all cursor-pointer flex items-start gap-2.5 overflow-hidden',
                        isSel
                          ? 'bg-[var(--studio-signal-soft)] border-[var(--studio-signal)]'
                          : 'bg-[var(--studio-card-subtle)] border-border hover:border-[var(--studio-border-strong)] hover:bg-card',
                      )}
                    >
                      {/* Vertical tactical LED indicator bar */}
                      <span
                        className={cn(
                          'absolute left-0 top-0 bottom-0 w-[3px] transition-colors',
                          isSel ? 'bg-[var(--studio-signal)] shadow-[0_0_10px_var(--studio-signal)]' : 'bg-border',
                        )}
                      />
                      <div className="flex flex-col items-center gap-1.5 pt-0.5 shrink-0">
                        <span className="font-mono text-[10px] font-bold text-muted-foreground">{String(i + 1).padStart(2, '0')}</span>
                        <span className="w-3.5 h-3.5 border border-white/20 shadow-inner" style={{ background: swatchHex }} />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-1">
                          <span className="font-display text-[15px] font-extrabold tracking-wide uppercase truncate text-foreground leading-tight">
                            {z.name.split(' · ')[0]}
                          </span>
                          <span
                            className={cn(
                              'w-3.5 h-3.5 flex items-center justify-center text-[9px] shrink-0 border',
                              measure.confirmed
                                ? 'bg-[var(--studio-save-soft)] text-[var(--studio-save)] border-[var(--studio-save)]/40'
                                : 'bg-secondary text-muted-foreground border-border',
                            )}
                            title={measure.confirmed ? '面积已复核' : '面积待确认'}
                          >
                            {measure.confirmed ? <Check size={9} /> : '?'}
                          </span>
                        </div>
                        <div className="flex items-baseline justify-between gap-2 mt-0.5">
                          <span ref={el => { zoneAreaRefs.current[z.id] = el; }} className="font-mono text-xs font-semibold tabular-nums text-[var(--studio-fg-soft)]">
                            {`${quantity(measure.quantity)} m²`}
                          </span>
                          <span className="text-[10.5px] text-muted-foreground truncate">{m?.name}</span>
                        </div>
                        {(sp?.enabled || wMat) && (
                          <div className="flex flex-wrap gap-1 mt-1.5">
                            {sp?.enabled && <StudioBadge kind="signal">SPLICE</StudioBadge>}
                            {wMat && <StudioBadge kind="neutral">{wMat.code}</StudioBadge>}
                          </div>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="p-2.5 border-t border-border bg-[var(--studio-card-subtle)]">
                <details ref={sourceRef} className="text-[11px] text-muted-foreground">
                  <summary className="cursor-pointer font-mono text-[10px] tracking-wider uppercase font-medium text-[var(--studio-fg-soft)] select-none">
                    SPEC // 墙体边界与计量依据
                  </summary>
                  <p className="mt-1.5 leading-relaxed">
                    默认材料边界严格绑定房间墙体内边线；顶点拖拽仅允许在墙界内收缩或做房间内拼接分材，不可越墙。
                  </p>
                  <p className="mt-1 font-mono text-[10px]">
                    1 源单位 = {baseScaleFactor ?? 0.0254} m · 墙面 = 周长×层高−洞口
                  </p>
                </details>
              </div>
            </aside>
          )}

          {/* ── CENTER FULL-BLEED OPTICAL CANVAS + FLOATING TACTICAL DOCKS ─ */}
          <section aria-label="图纸与方案" className="flex-1 min-w-0 relative flex flex-col studio-canvas-mat studio-drawing-host overflow-hidden">
            {/* Ultra-subtle GPU optical calibration scanline sweep (active only in laser-optics) */}
            <div className="tech-scanline" aria-hidden="true" />

            {/* Top-Left Floating Scheme & 60fps Telemetry Dock (Zero wasted top bar!) */}
            <div className="absolute top-2.5 left-3.5 z-20 flex items-center gap-1.5">
              {!regionsVisible && (
                <StudioButton tone="surface" density="sm" title="展开区域列表" aria-label="展开区域列表" onClick={() => setRegionsVisible(true)}>
                  <PanelLeftOpen size={13} />
                </StudioButton>
              )}

              <div
                role="group"
                aria-label="方案视图"
                className="inline-flex items-center p-0.5 rounded-[var(--studio-radius-ctrl)] border border-[var(--studio-border-strong)] studio-glass shadow-[var(--studio-shadow-float)]"
              >
                <button
                  type="button"
                  aria-pressed={scheme === 'baseline'}
                  onClick={() => setScheme('baseline')}
                  className={cn(
                    'h-6 px-2.5 rounded-[calc(var(--studio-radius-ctrl)-1px)] font-mono text-[11px] font-semibold transition-all cursor-pointer',
                    scheme === 'baseline'
                      ? 'bg-primary text-primary-foreground'
                      : 'text-[var(--studio-fg-soft)] hover:text-foreground',
                  )}
                >
                  基准方案
                </button>
                <button
                  type="button"
                  aria-pressed={scheme === 'replacement'}
                  onClick={() => setScheme('replacement')}
                  className={cn(
                    'h-6 px-2.5 rounded-[calc(var(--studio-radius-ctrl)-1px)] font-mono text-[11px] font-semibold transition-all cursor-pointer',
                    scheme === 'replacement'
                      ? 'bg-primary text-primary-foreground'
                      : 'text-[var(--studio-fg-soft)] hover:text-foreground',
                  )}
                >
                  替换方案
                </button>
              </div>
            </div>

            {/* Full-bleed Interactive DrawingSurface */}
            <div className="decision-workbench flex-1 min-h-0 flex flex-col">
              <DrawingSurface
                ctx={ctx}
                board={scene!.board}
                computed={current?.[scheme].computed}
                mode="material"
                selected={[selectedId]}
                onSelect={select}
                onAdoptRegion={async () => {}}
                adoptionDisabled
                fixedStudy
                liveEditEnabled={!busy && !loading && !uncertain && !areaDirty}
                baseScaleFactor={baseScaleFactor}
                scaleMultiplier={scaleMultiplier}
                pointsByZone={pointsByZone}
                roomWalls={roomWalls}
                roomSplices={roomSplices}
                floorCandidates={floorCandidates}
                hasGeometryEdits={hasGeometryEdits}
                onLiveGeometryFrame={handleLiveGeometryFrame}
                onLiveGeometryCommit={handleLiveGeometryCommit}
                onResetGeometry={handleResetGeometry}
                onGeometryNotice={setNotice}
              />
            </div>

            {/* ── FLOATING BOTTOM 60FPS TACTICAL TELEMETRY HUD ────────── */}
            <section
              aria-label="成本比较"
              className="studio-hud absolute bottom-3 left-3.5 right-3.5 z-20 px-4 py-2.5 flex flex-col gap-2"
            >
              <div className="grid grid-cols-2 lg:grid-cols-[minmax(0,0.92fr)_minmax(0,0.92fr)_minmax(0,1.06fr)_minmax(264px,1.6fr)] gap-3 items-center">
                {/* Col 1: Baseline + Delta */}
                <div className="min-w-0">
                  <div className="font-mono text-[9.5px] tracking-[0.1em] uppercase opacity-70 truncate">
                    {isConfirmedStudy ? 'BASELINE // 基准方案' : 'BASELINE // 基准地面'}
                  </div>
                  <strong ref={baselineTotalRef} data-testid="baseline-total" className="block font-display text-[21px] font-extrabold tabular-nums leading-tight mt-0.5 tracking-tight">
                    {displayBaseline}
                  </strong>
                  <div className="text-[10.5px] opacity-80 truncate mt-0.5">
                    <span ref={differenceLabelRef}>{displayDiffLabel}</span>：
                    <b ref={differenceRef} data-testid="difference" className="font-mono tabular-nums text-[var(--studio-save)]">{displayDiff}</b>
                  </div>
                </div>

                {/* Col 2: Replacement Decimal */}
                <div className="min-w-0 lg:border-l lg:border-current/15 lg:pl-3">
                  <div className="font-mono text-[9.5px] tracking-[0.1em] uppercase opacity-70 truncate">REPLACE // 替换主材</div>
                  <strong ref={replacementTotalRef} data-testid="replacement-total" className="block font-display text-[21px] font-extrabold tabular-nums leading-tight mt-0.5 tracking-tight">
                    {displayReplacement}
                  </strong>
                  <div className="font-mono text-[10px] opacity-70 truncate mt-0.5">DECIMAL · 整箱向上取整</div>
                </div>

                {/* Col 3: Spatial Add-ons */}
                <div className="min-w-0 lg:border-l lg:border-current/15 lg:pl-3">
                  <div className="font-mono text-[9.5px] tracking-[0.1em] uppercase opacity-70 truncate">SPATIAL // 墙面与节点</div>
                  <strong ref={addonTotalRef} data-testid="spatial-addon-total" className="block font-display text-[21px] font-extrabold tabular-nums leading-tight mt-0.5 tracking-tight">
                    {displayAddon}
                  </strong>
                  <span ref={addonSubRef} className="block font-mono text-[10px] opacity-75 truncate tabular-nums mt-0.5">
                    {formatAddonSub(spatialComposite)}
                  </span>
                </div>

                {/* Col 4: Grand Total + Unclipped Budget Control */}
                <div className="min-w-0 lg:border-l lg:border-current/15 lg:pl-3.5 flex flex-col gap-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <div className="min-w-0">
                      <label htmlFor="au-budget" className="block font-mono text-[9.5px] tracking-[0.1em] uppercase opacity-75 whitespace-nowrap">
                        GRAND TOTAL · CNY
                      </label>
                      <strong ref={grandTotalRef} data-testid="grand-total" className="studio-hero-num block font-display text-[24px] font-extrabold tabular-nums tracking-tight leading-none mt-0.5">
                        {displayGrand}
                      </strong>
                    </div>
                    <div className="flex items-center gap-1 shrink-0 font-mono text-[10.5px]">
                      <span className="opacity-70">预算¥</span>
                      <input
                        ref={budgetRef}
                        id="au-budget"
                        aria-label="项目预算"
                        value={budget}
                        inputMode="decimal"
                        disabled={busy || loading || !!uncertain}
                        onChange={e => setBudget(e.target.value)}
                        onBlur={() => { if (budgetDirty) confirmBudget(); }}
                        onKeyDown={e => { if (e.key === 'Enter') confirmBudget(); if (e.key === 'Escape') setBudget(draft.budget ?? ''); }}
                        placeholder="未设"
                        className="w-[78px] h-6 px-1.5 rounded-[2px] border border-current/30 bg-black/25 font-mono text-[11px] font-semibold tabular-nums text-inherit placeholder:text-current/45 focus:outline-none focus:border-[var(--studio-signal)]"
                      />
                    </div>
                  </div>
                  <span
                    ref={budgetStatusRef}
                    data-testid="budget-status"
                    className={cn(
                      'inline-flex items-center justify-center px-2 py-0.5 rounded-[2px] font-mono text-[10.5px] font-semibold tabular-nums border border-current/20 bg-white/10 whitespace-nowrap',
                      rawGrandGap != null && rawGrandGap < 0 && 'au-overbudget tech-hazard',
                    )}
                  >
                    {displayBudgetStatus}
                  </span>
                </div>
              </div>

              {/* HUD Footer Line: Live Boxes Readout + 60fps Engine Status + Breakdown Popover */}
              <div className="pt-1.5 border-t border-current/12 flex items-center justify-between gap-2 text-[10.5px]">
                <span className="inline-flex items-center gap-1.5 opacity-85 truncate">
                  <Zap size={11} className="text-[var(--studio-signal)] shrink-0" />
                  <span ref={boxesReadoutRef} className="font-mono tabular-nums truncate">
                    {displayBoxes || '同材合并整箱取整；墙面与节点同步计入。'}
                  </span>
                </span>

                <div className="flex items-center gap-2 shrink-0">
                  <span
                    ref={calcStateRef}
                    role="status"
                    className={cn(
                      'inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[2px] font-mono text-[10px] tabular-nums border',
                      syncState === 'synced'
                        ? 'text-[var(--studio-save)] border-[var(--studio-save)]/35 bg-[var(--studio-save-soft)]'
                        : 'opacity-80 border-current/20 bg-white/5',
                    )}
                  >
                    <span className={cn('w-1.5 h-1.5', syncState === 'synced' ? 'bg-[var(--studio-save)]' : 'bg-[var(--studio-signal)]')} />
                    {pending ? 'DECIMAL 同步中…' : syncState === 'synced' ? 'DECIMAL 已对齐' : '60FPS · 就绪'}
                  </span>

                  <StudioPopover>
                  <StudioPopoverTrigger asChild>
                    <button
                      type="button"
                      className="tech-chamfer-tr inline-flex items-center gap-1.5 px-2.5 py-0.5 border border-current/25 bg-white/10 hover:bg-white/20 font-mono text-[10.5px] font-semibold cursor-pointer shrink-0 transition-colors"
                    >
                      <SlidersHorizontal size={10} />SPEC // 分项依据
                    </button>
                  </StudioPopoverTrigger>
                  <StudioPopoverContent align="end" side="top" className="w-[460px] max-w-[92vw] p-3.5">
                    <div className="flex flex-col gap-2.5 text-xs">
                      <div className="flex items-center justify-between border-b border-border pb-2">
                        <span className="font-semibold">全空间分项算量依据</span>
                        <StudioBadge kind="neutral">地面 Decimal + 实时空间汇总</StudioBadge>
                      </div>
                      {current ? (['baseline', 'replacement'] as const).map(key => (
                        <div key={key} className="rounded-[var(--studio-radius-ctrl)] bg-secondary/70 border border-border p-2">
                          <div className="text-[11px] font-semibold mb-1">地面主材 · {key === 'baseline' ? '基准方案' : '替换方案'}</div>
                          {current[key].computed.estimate.groups.map((g, i) => (
                            <p key={i} className="font-mono text-[11px] tabular-nums text-[var(--studio-fg-soft)]">
                              {String(g.net_quantity ?? '待确认')} m² → {String(g.purchase_quantity ?? '待确认')} m²
                              {g.pack_count != null ? ` (${String(g.pack_count)} 箱)` : ''} × {String(g.unit_price ?? '待补价')} = {money(g.amount as string | null)}
                            </p>
                          ))}
                        </div>
                      )) : <p className="text-muted-foreground">等待后端 Decimal 完成对齐…</p>}
                      <div className="rounded-[var(--studio-radius-ctrl)] bg-[var(--studio-card-subtle)] border border-border p-2 space-y-1">
                        <div className="text-[11px] font-semibold">拼接副材 · 墙面 · 细部节点（60fps）</div>
                        <p className="font-mono text-[11px] tabular-nums text-[var(--studio-fg-soft)]">
                          拼接副材：{spatialComposite.spliceAreaM2.toFixed(2)} m²
                          {spatialComposite.spliceBoxes != null && spatialComposite.spliceAreaM2 > 0 ? ` (${spatialComposite.spliceBoxes} 箱)` : ''} = {formatMoneyFast(spatialComposite.spliceFloorCost)}
                        </p>
                        <p className="font-mono text-[11px] tabular-nums text-[var(--studio-fg-soft)]">
                          墙面材料：{spatialComposite.wallNetAreaM2.toFixed(2)} m²（{spatialComposite.wallEnabledCount} 间）= {formatMoneyFast(spatialComposite.wallMaterialCost)}
                        </p>
                        <p className="font-mono text-[11px] tabular-nums text-[var(--studio-fg-soft)]">
                          细部收口：拼接缝 {spatialComposite.spliceSeamLengthM.toFixed(2)} m（{spatialComposite.spliceDetailBars} 根）+ 墙地 {spatialComposite.wallPerimeterNetM.toFixed(2)} m（{spatialComposite.wallDetailBars} 根）= {formatMoneyFast(spatialComposite.totalDetailCost)}
                        </p>
                      </div>
                    </div>
                  </StudioPopoverContent>
                </StudioPopover>
                </div>
              </div>
            </section>
          </section>

          {/* ── RIGHT MODULAR TECHWEAR SPEC DECK ────────────────────────── */}
          <aside
            aria-label="材料与构造属性"
            className="w-[356px] shrink-0 border-l border-border bg-card/94 backdrop-blur-md flex flex-col min-h-0 overflow-hidden"
          >
            {/* Pinned Tactical Zone Header + Always-Mounted 60fps Net Area Input */}
            <div className="p-3 border-b border-border bg-[var(--studio-card-subtle)] flex flex-col gap-2.5 shrink-0">
              <div className="flex items-end justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-mono text-[9.5px] tracking-[0.16em] text-muted-foreground uppercase flex items-center gap-1.5">
                    <span className="w-1.5 h-1.5 bg-[var(--studio-signal)]" />
                    SPEC DECK // {scheme === 'baseline' ? 'BASELINE' : 'REPLACE'}
                  </div>
                  <div className="font-display text-[26px] font-extrabold tracking-wide uppercase truncate text-foreground leading-none mt-1">
                    {zone?.name.split(' · ')[0]}
                  </div>
                </div>
                <div className="text-right shrink-0">
                  <div className="font-mono text-[9.5px] tracking-[0.14em] uppercase text-muted-foreground">UNIT / M²</div>
                  <strong className="studio-hero-num font-display text-[22px] font-extrabold tabular-nums leading-none text-[var(--studio-signal-strong)]">
                    {quote ? `¥${quote.unit_price}` : '待补价'}
                  </strong>
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <div className="relative flex-1">
                  <input
                    ref={areaRef}
                    aria-label="确认净面积"
                    inputMode="decimal"
                    value={area}
                    disabled={busy || loading || !!uncertain}
                    onChange={e => { setArea(e.target.value); setNote(''); setFormError(''); }}
                    onKeyDown={e => {
                      if (e.key === 'Enter') confirmArea();
                      if (e.key === 'Escape') { setArea(measurement?.quantity ?? ''); setNote(measurement?.note ?? ''); setFormError(''); }
                    }}
                    className="w-full h-8 pl-2.5 pr-8 rounded-[var(--studio-radius-ctrl)] border border-[var(--studio-border-strong)] bg-card font-mono text-xs font-bold tabular-nums text-foreground focus:outline-none focus:border-accent"
                  />
                  <span className="absolute right-2.5 top-1/2 -translate-y-1/2 font-mono text-[10.5px] text-muted-foreground pointer-events-none">m²</span>
                </div>
                <StudioButton tone="primary" density="md" className="tech-chamfer-tr px-3.5" onClick={confirmArea} disabled={busy || loading || !!uncertain}>
                  <Check size={13} />确认
                </StudioButton>
              </div>

              <div className="flex items-center justify-between gap-2 text-[10.5px] text-muted-foreground">
                <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                  <Lock size={10} className="text-[var(--studio-signal)]" />WALL {selectedRoomWallAreaM2.toFixed(2)} m²
                </span>
                <button
                  type="button"
                  onClick={() => { setCompareInitDomain('floor'); setActiveView('compare'); }}
                  className="inline-flex items-center gap-1 font-mono font-semibold text-[var(--studio-signal-strong)] hover:underline cursor-pointer"
                >
                  <Columns3 size={11} />横向对比 & 3D →
                </button>
              </div>

              {areaDirty && (
                <div className="flex flex-col gap-1.5 pt-1 border-t border-border">
                  <input
                    aria-label="计量说明"
                    value={note}
                    placeholder="填写复尺或面积修改依据（必填）"
                    onChange={e => setNote(e.target.value)}
                    className="w-full h-7 px-2 rounded-[var(--studio-radius-ctrl)] border border-border bg-card text-xs text-foreground placeholder:text-muted-foreground"
                  />
                  <button
                    type="button"
                    onClick={() => { setArea(measurement?.quantity ?? ''); setNote(measurement?.note ?? ''); setFormError(''); }}
                    className="self-start text-[11px] text-muted-foreground hover:text-foreground underline cursor-pointer"
                  >
                    取消面积编辑
                  </button>
                </div>
              )}
              {formError && <p role="alert" className="text-[11px] text-[var(--studio-veto)] font-medium">{formError}</p>}
            </div>

            {/* 3-Tab Sharp Techwear Underline Spec Deck */}
            <StudioTabs
              value={inspectorTab}
              onValueChange={v => setInspectorTab(v as InspectorTab)}
              className="flex-1 min-h-0 flex flex-col overflow-hidden"
            >
              <div className="px-3 shrink-0 bg-card/60">
                <StudioTabsList className="w-full grid grid-cols-3">
                  <StudioTabsTrigger value="materials" data-testid="inspector-tab-materials">
                    <span className="font-mono text-[10px] opacity-60">01</span>选材
                  </StudioTabsTrigger>
                  <StudioTabsTrigger value="geometry" data-testid="inspector-tab-geometry">
                    <span className="font-mono text-[10px] opacity-60">02</span>几何拼接
                  </StudioTabsTrigger>
                  <StudioTabsTrigger value="walls" data-testid="inspector-tab-walls">
                    <span className="font-mono text-[10px] opacity-60">03</span>墙面节点
                  </StudioTabsTrigger>
                </StudioTabsList>
              </div>

              {/* TAB 1: FULL-BLEED TACTILE MATERIAL SPECIMEN TILES */}
              <StudioTabsContent value="materials" className="flex-1 min-h-0 overflow-auto p-3 flex flex-col gap-3">
                <div className="flex items-center gap-1.5">
                  <div className="relative flex-1">
                    <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
                    <input
                      ref={searchRef}
                      id="au-filter"
                      aria-label="筛选材料或细部节点"
                      value={search}
                      onChange={e => setSearch(e.target.value)}
                      placeholder="搜索地面材料 / SKU…"
                      className="w-full h-8 pl-7 pr-2.5 rounded-[var(--studio-radius-ctrl)] border border-border bg-secondary/80 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-accent"
                    />
                  </div>
                  {!isConfirmedStudy && (
                    <div className="inline-flex rounded-[var(--studio-radius-ctrl)] bg-secondary p-0.5 border border-border shrink-0">
                      <button
                        type="button"
                        onClick={() => setMaterialSubTab('floor')}
                        className={cn(
                          'h-6 px-2 rounded-[calc(var(--studio-radius-ctrl)-1px)] text-[11px] font-medium cursor-pointer',
                          materialSubTab === 'floor' ? 'bg-primary text-primary-foreground font-semibold' : 'text-muted-foreground',
                        )}
                      >
                        基准库
                      </button>
                      <button
                        type="button"
                        onClick={() => setMaterialSubTab('official')}
                        className={cn(
                          'h-6 px-2 rounded-[calc(var(--studio-radius-ctrl)-1px)] text-[11px] font-medium cursor-pointer',
                          materialSubTab === 'official' ? 'bg-primary text-primary-foreground font-semibold' : 'text-muted-foreground',
                        )}
                      >
                        官方目录
                      </button>
                    </div>
                  )}
                </div>

                {scheme === 'baseline' && (
                  <div className="rounded-[var(--studio-radius-ctrl)] bg-[var(--studio-signal-soft)] border border-[var(--studio-signal)]/35 px-2.5 py-2 flex items-center justify-between gap-2 text-[11px]">
                    <span className="text-[var(--studio-signal-strong)] font-mono">READ-ONLY // 基准方案视图</span>
                    <StudioButton tone="signal" density="xs" onClick={() => setScheme('replacement')}>
                      切到替换
                    </StudioButton>
                  </div>
                )}

                {isConfirmedStudy ? (
                  filteredSelections.length ? (
                    <div className="grid grid-cols-2 gap-2">
                      {filteredSelections.map(sel => {
                        const isBase = saved.study.baseline_assignments?.[selectedId] === sel.key;
                        const isPicked = selectedKey === sel.key;
                        return (
                          <button
                            key={sel.key}
                            type="button"
                            disabled={busy || loading || !!uncertain || scheme === 'baseline' || areaDirty || !!zone?.locked}
                            aria-pressed={isPicked}
                            onClick={() => { if (draft.assignments[selectedId] !== sel.key) change({ ...draft, assignments: { ...draft.assignments, [selectedId]: sel.key } }); }}
                            className={cn(
                              'tech-chamfer-tr group relative h-[98px] text-left border overflow-hidden transition-all cursor-pointer disabled:opacity-45',
                              isPicked
                                ? 'border-[var(--studio-signal)] ring-1 ring-[var(--studio-signal)]/60'
                                : 'border-border hover:border-[var(--studio-border-strong)]',
                            )}
                            style={{ background: sel.material.color || '#6B859E' }}
                          >
                            {sel.material.image_url && <img src={sel.material.image_url} alt={sel.material.name} className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-300" onError={e => { e.currentTarget.hidden = true; }} />}
                            <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 bg-black/72 backdrop-blur-sm font-mono text-[9.5px] font-semibold text-white/90 tracking-wider">
                              {isBase ? 'BASE' : (sel.material.sku || 'SNAP')}
                            </span>
                            {isPicked && (
                              <span className="absolute top-1.5 right-2 w-4 h-4 bg-[var(--studio-signal)] text-[#041018] flex items-center justify-center shadow-[0_0_10px_var(--studio-signal)]">
                                <Check size={10} strokeWidth={3} />
                              </span>
                            )}
                            <div className="absolute inset-x-0 bottom-0 px-2 py-1.5 bg-gradient-to-t from-black/88 via-black/72 to-transparent flex items-end justify-between gap-1">
                              <span className="text-[11.5px] font-semibold text-white truncate leading-tight">{sel.material.name}</span>
                              <span className="font-mono text-[11px] font-bold tabular-nums text-[#72f6ff] shrink-0">
                                {sel.quote ? `¥${sel.quote.unit_price}` : '待补'}
                              </span>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="au-no-results"><p>没有匹配的冻结候选</p><button onClick={() => setSearch('')}>清除筛选</button></div>
                  )
                ) : materialSubTab === 'official' ? (
                  <div className="flex flex-col gap-3">
                    <PocCatalog search={search} onInspect={setInspected} selected={inspected?.row.id} />
                    {inspected && (
                      <CatalogDetails
                        value={inspected}
                        disabled={busy || loading || !!uncertain || scheme === 'baseline' || areaDirty}
                        onApply={token => { change({ ...draft, assignments: { ...draft.assignments, [selectedId]: token } }); }}
                      />
                    )}
                  </div>
                ) : candidates.length ? (
                  <div className="grid grid-cols-2 gap-2">
                    {candidates.map(m => {
                      const q = source!.quotes.find(item => item.material_id === m.id);
                      const isPicked = material?.id === m.id;
                      return (
                        <button
                          key={m.id}
                          type="button"
                          disabled={busy || loading || !!uncertain || scheme === 'baseline' || areaDirty}
                          aria-pressed={isPicked}
                          aria-label={`选择${m.name} ${q ? `模拟单价${q.unit_price}元每平方米` : '价格待补'}`}
                          onClick={() => { if (draft.assignments[selectedId] !== m.id) change({ ...draft, assignments: { ...draft.assignments, [selectedId]: m.id } }); }}
                          className={cn(
                            'tech-chamfer-tr group relative h-[98px] text-left border overflow-hidden transition-all cursor-pointer disabled:opacity-45',
                            isPicked
                              ? 'border-[var(--studio-signal)] ring-1 ring-[var(--studio-signal)]/60'
                              : 'border-border hover:border-[var(--studio-border-strong)]',
                          )}
                          style={{ background: AUTHENTIC_TILE_COLORS[m.id] ?? m.color }}
                        >
                          {m.image_url && <img src={m.image_url} alt="示意纹理" className="w-full h-full object-cover group-hover:scale-[1.03] transition-transform duration-300" onError={e => { e.currentTarget.hidden = true; }} />}
                          <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 bg-black/72 backdrop-blur-sm font-mono text-[9.5px] font-semibold text-white/90 tracking-wider">
                            {m.sku}
                          </span>
                          {isPicked && (
                            <span className="absolute top-1.5 right-2 w-4 h-4 bg-[var(--studio-signal)] text-[#041018] flex items-center justify-center shadow-[0_0_10px_var(--studio-signal)]">
                              <Check size={10} strokeWidth={3} />
                            </span>
                          )}
                          <div className="absolute inset-x-0 bottom-0 px-2 py-1.5 bg-gradient-to-t from-black/88 via-black/72 to-transparent flex items-end justify-between gap-1">
                            <span className="text-[11.5px] font-semibold text-white truncate leading-tight">{m.name}</span>
                            <span className="font-mono text-[11px] font-bold tabular-nums text-[#72f6ff] shrink-0">
                              {q ? `¥${q.unit_price}` : '待补'}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="au-no-results"><p>没有匹配的候选</p><button onClick={() => setSearch('')}>清除筛选</button></div>
                )}

                {/* Quick Jump Cards to Peer Pillars */}
                <div className="grid grid-cols-1 gap-2 pt-2 border-t border-border">
                  <StudioButton tone="signalSoft" density="md" className="w-full justify-between" onClick={() => { setCompareInitDomain('floor'); setActiveView('compare'); }}>
                    <span className="inline-flex items-center gap-1.5"><Columns3 size={13} />横向对比 1–3 款平替 & 3D 汇报</span>
                    <ChevronRight size={13} />
                  </StudioButton>
                  <StudioButton tone="surface" density="md" className="w-full justify-between" onClick={() => setActiveView('discover')}>
                    <span className="inline-flex items-center gap-1.5"><Sparkles size={13} className="text-[var(--studio-signal)]" />AI 自主搜平替 / 拖入实物小样</span>
                    <ChevronRight size={13} />
                  </StudioButton>
                </div>

                {/* Specification Summary */}
                <section className="rounded-[var(--studio-radius-ctrl)] border border-border bg-[var(--studio-card-subtle)] p-2.5 text-xs space-y-2">
                  <div className="font-mono text-[10px] tracking-wider text-muted-foreground uppercase">SPECIFICATION</div>
                  <dl className="grid grid-cols-2 gap-2 text-[11px]">
                    <div>
                      <dt className="text-muted-foreground">主材规格</dt>
                      <dd className="font-medium text-foreground mt-0.5">{material?.spec || '待核对'}</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">包装 / 损耗</dt>
                      <dd className="font-mono tabular-nums font-medium text-foreground mt-0.5">
                        {material?.pack_size ? `${material.pack_size} m²/箱` : '待核'} · {Number(zone?.waste_rate ?? 0) * 100}%
                      </dd>
                    </div>
                  </dl>
                  <details className="au-evidence">
                    <summary>报价与计量确认依据</summary>
                    <p className="mt-1">{quote ? `${quote.id} · v${quote.revision} / ${quote.quoted_on || '2026-10-10'} / CNY` : '报价待补，不生成完整总额或预算判断。'}</p>
                    <p className="mt-1">{measurement?.note || '尚未填写确认依据'}</p>
                  </details>
                </section>
              </StudioTabsContent>

              {/* TAB 2: EDGE DIMENSIONS & FLOOR SPLICING */}
              <StudioTabsContent value="geometry" className="flex-1 min-h-0 overflow-auto p-3 flex flex-col gap-3">
                {selectedWallPoly && !selectedSplice.enabled && (() => {
                  const activePts = (pointsByZone[selectedId] ?? selectedWallPoly) as Point2D[];
                  const edgeLengths = polygonEdgeLengthsM(activePts, activeScaleFactor);
                  return (
                    <section aria-label="边界尺寸与控制点" className="rounded-[var(--studio-radius-ctrl)] border border-border bg-[var(--studio-card-subtle)] p-3 flex flex-col gap-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold flex items-center gap-1.5">
                          <Ruler size={12} className="text-[var(--studio-signal)]" />边长尺寸与控制点 ({edgeLengths.length}点)
                        </span>
                        <StudioButton
                          tone="surface"
                          density="xs"
                          disabled={busy || loading || !!uncertain || edgeLengths.length >= 30}
                          title="在最长边中点添加一个可拖动控制点"
                          onClick={() => {
                            let longestIdx = 0;
                            for (let i = 1; i < edgeLengths.length; i++) {
                              if (edgeLengths[i] > edgeLengths[longestIdx]) longestIdx = i;
                            }
                            const nextPts = insertPolygonVertex(activePts, longestIdx);
                            const nextArea = polygonAreaM2(nextPts, activeScaleFactor);
                            handleLiveGeometryCommit({
                              kind: 'vertex',
                              zoneId: selectedId,
                              points: nextPts,
                              areaM2: nextArea,
                              scaleFactor: activeScaleFactor,
                              clampedToWall: false,
                              noteOverride: `在边 L${longestIdx + 1} 添加控制点（共 ${nextPts.length - 1} 点）`,
                            });
                            setNotice(`已在 L${longestIdx + 1} 中点添加控制点（共 ${nextPts.length - 1} 点；可在图上拖拽或双击顶点删除）。`);
                          }}
                        >
                          <Plus size={10} />加控制点
                        </StudioButton>
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        {edgeLengths.map((lenM, idx) => (
                          <label key={`${selectedId}-${idx}-${lenM.toFixed(3)}`} className="flex items-center gap-1.5 px-2 h-8 rounded-[var(--studio-radius-ctrl)] border border-border bg-card text-xs">
                            <span className="font-mono text-[10.5px] font-semibold text-muted-foreground w-5">L{idx + 1}</span>
                            <input
                              aria-label={`边 L${idx + 1} 长度（米）`}
                              inputMode="decimal"
                              defaultValue={lenM.toFixed(2)}
                              disabled={busy || loading || !!uncertain}
                              onKeyDown={e => {
                                if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur();
                                if (e.key === 'Escape') { e.currentTarget.value = lenM.toFixed(2); e.currentTarget.blur(); }
                              }}
                              onBlur={e => {
                                const val = Number(e.currentTarget.value.trim());
                                if (!Number.isFinite(val) || val <= 0.05 || Math.abs(val - lenM) < 0.005) {
                                  e.currentTarget.value = lenM.toFixed(2);
                                  return;
                                }
                                const res = resizePolygonEdge(activePts, selectedWallPoly, idx, val, activeScaleFactor);
                                const nextArea = polygonAreaM2(res.points, activeScaleFactor);
                                handleLiveGeometryCommit({
                                  kind: 'vertex',
                                  zoneId: selectedId,
                                  points: res.points,
                                  areaM2: nextArea,
                                  scaleFactor: activeScaleFactor,
                                  clampedToWall: res.clampedToWall,
                                  noteOverride: `精准输入边长 L${idx + 1} = ${res.actualLengthM.toFixed(2)}m（墙界锁定）`,
                                });
                                setNotice(
                                  res.clampedToWall
                                    ? `L${idx + 1} 已达房间墙体硬边界，最大可设为 ${res.actualLengthM.toFixed(2)} m。`
                                    : `已将 L${idx + 1} 精确设为 ${res.actualLengthM.toFixed(2)} m（面积 ${nextArea.toFixed(2)} m²）。`,
                                );
                              }}
                              className="w-full min-w-0 bg-transparent font-mono text-xs font-semibold tabular-nums text-right text-foreground focus:outline-none"
                            />
                            <em className="not-italic text-[10px] text-muted-foreground">m</em>
                          </label>
                        ))}
                      </div>
                    </section>
                  );
                })()}

                {/* Floor Splicing + Junction Detail Control */}
                <section aria-label="房间内拼接分材" className="rounded-[var(--studio-radius-ctrl)] border border-border bg-[var(--studio-card-subtle)] p-3 flex flex-col gap-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold flex items-center gap-1.5">
                      <Scissors size={12} className="text-[var(--studio-signal)]" />房间拼接分材 & 节点
                    </span>
                    <StudioButton
                      tone={selectedSplice.enabled ? 'signal' : 'surface'}
                      density="xs"
                      disabled={busy || loading || !!uncertain || !selectedWallPoly}
                      onClick={() => updateSelectedSplice({ enabled: !selectedSplice.enabled })}
                    >
                      {selectedSplice.enabled ? '已开启拼接' : '开启拼接'}
                    </StudioButton>
                  </div>

                  {selectedSplice.enabled ? (
                    <>
                      <div className="grid grid-cols-2 gap-1.5">
                        <StudioButton tone={selectedSplice.axis === 'x' ? 'primary' : 'surface'} density="xs" onClick={() => updateSelectedSplice({ axis: 'x' })}>
                          纵向切分 |
                        </StudioButton>
                        <StudioButton tone={selectedSplice.axis === 'y' ? 'primary' : 'surface'} density="xs" onClick={() => updateSelectedSplice({ axis: 'y' })}>
                          横向切分 —
                        </StudioButton>
                      </div>
                      <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                        拼接副材（墙界内余量 {((spatialComposite.perZoneSpliceAreaM2[selectedId] ?? 0)).toFixed(2)} m²）
                        <select
                          aria-label="拼接副材"
                          value={selectedSplice.secondaryMaterialId}
                          onChange={e => updateSelectedSplice({ secondaryMaterialId: e.target.value })}
                          className="h-8 px-2 rounded-[var(--studio-radius-ctrl)] border border-[var(--studio-border-strong)] bg-card text-xs text-foreground"
                        >
                          {floorCandidates.map(c => (
                            <option key={c.id} value={c.id}>{c.name} ({c.unitPrice != null ? `¥${c.unitPrice}/m²` : '待补价'})</option>
                          ))}
                        </select>
                      </label>
                      <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                        地面交接细部节点
                        <select
                          aria-label="地面交接细部节点"
                          value={selectedSplice.detailId}
                          onChange={e => updateSelectedSplice({ detailId: e.target.value })}
                          className="h-8 px-2 rounded-[var(--studio-radius-ctrl)] border border-[var(--studio-border-strong)] bg-card text-xs text-foreground"
                        >
                          {DETAIL_LIBRARY.filter(d => d.category === 'floor_splice').map(d => (
                            <option key={d.id} value={d.id}>{d.code} · {d.name} (¥{d.unitPrice}/m)</option>
                          ))}
                        </select>
                      </label>
                      <div className="flex items-center gap-2.5 p-2 rounded-[var(--studio-radius-ctrl)] border border-border bg-card">
                        <DetailDiagram svgKey={selectedSpliceDetail.svgKey} compact />
                        <div className="min-w-0">
                          <div className="text-[11.5px] font-semibold truncate">{selectedSpliceDetail.code} · {selectedSpliceDetail.name}</div>
                          <div className="font-mono text-[10.5px] text-muted-foreground tabular-nums">
                            拼接缝 {(spatialComposite.perZoneSeamLengthM[selectedId] ?? 0).toFixed(2)} m · ¥{selectedSpliceDetail.unitPrice}/m
                          </div>
                        </div>
                      </div>
                    </>
                  ) : (
                    <p className="text-[11px] text-muted-foreground leading-relaxed">
                      默认按整室四墙满铺。开启后可在墙界内切分双材质并拖动橙色手柄 60fps 实时算量。
                    </p>
                  )}
                </section>
              </StudioTabsContent>

              {/* TAB 3: WALL FINISHES & ARCHITECTURAL DETAILS */}
              <StudioTabsContent value="walls" className="flex-1 min-h-0 overflow-auto p-3 flex flex-col gap-3">
                <section aria-label="墙面材料与立面参数" className="rounded-[var(--studio-radius-ctrl)] border border-border bg-[var(--studio-card-subtle)] p-3 flex flex-col gap-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold flex items-center gap-1.5">
                      <PaintBucket size={12} className="text-[var(--studio-signal)]" />墙面材料与立面参数
                    </span>
                    <div className="flex items-center gap-1">
                      <StudioButton tone="surface" density="xs" onClick={() => applyWallMaterialToAll(selectedWall.materialId)}>
                        同步全空间
                      </StudioButton>
                      <StudioButton
                        tone={selectedWall.enabled && selectedWall.materialId !== 'wall-none' ? 'signal' : 'surface'}
                        density="xs"
                        onClick={() => updateSelectedWall({ enabled: !selectedWall.enabled })}
                      >
                        {selectedWall.enabled && selectedWall.materialId !== 'wall-none' ? '已计入' : '未计入'}
                      </StudioButton>
                    </div>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    {filteredWalls.map(w => {
                      const isPicked = selectedWall.enabled && selectedWall.materialId === w.id;
                      return (
                        <button
                          key={w.id}
                          type="button"
                          aria-pressed={isPicked}
                          onClick={() => updateSelectedWall({ enabled: w.id !== 'wall-none', materialId: w.id })}
                          className={cn(
                            'w-full text-left p-2 rounded-[var(--studio-radius-ctrl)] border flex items-center gap-2.5 transition-all cursor-pointer',
                            isPicked
                              ? 'border-[var(--studio-signal)] bg-[var(--studio-signal-soft)]'
                              : 'border-border bg-card hover:border-[var(--studio-border-strong)]',
                          )}
                        >
                          <span className="w-7 h-7 rounded-[4px] border shrink-0 shadow-inner" style={{ background: w.color, borderColor: w.bandAccent }} />
                          <div className="min-w-0 flex-1">
                            <div className="text-[11.5px] font-semibold truncate">{w.code} · {w.name}</div>
                            <div className="text-[10px] text-muted-foreground truncate">{w.spec} · {w.packUnit}</div>
                          </div>
                          <span className="font-mono text-[11px] font-semibold tabular-nums text-[var(--studio-signal-strong)] shrink-0">
                            {w.unitPrice != null ? `¥${w.unitPrice}` : '不计'}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {selectedWall.enabled && selectedWall.materialId !== 'wall-none' && (
                    <>
                      <div className="grid grid-cols-2 gap-2 pt-1">
                        <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                          层高 H ({selectedWall.heightM.toFixed(2)} m)
                          <input
                            aria-label="房间层高"
                            type="range"
                            min="2.2"
                            max="4.5"
                            step="0.05"
                            value={selectedWall.heightM}
                            onChange={e => updateSelectedWall({ heightM: Number(e.target.value) })}
                            className="accent-[var(--studio-signal)]"
                          />
                        </label>
                        <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                          门窗扣减 (m²)
                          <input
                            aria-label="门窗洞口扣减面积"
                            type="number"
                            min="0"
                            max="50"
                            step="0.5"
                            value={selectedWall.openingDeductionM2}
                            onChange={e => updateSelectedWall({ openingDeductionM2: Math.max(0, Number(e.target.value) || 0) })}
                            className="h-7 px-2 rounded-[var(--studio-radius-ctrl)] border border-[var(--studio-border-strong)] bg-card font-mono text-xs tabular-nums text-foreground"
                          />
                        </label>
                      </div>
                      <div className="p-2 rounded-[var(--studio-radius-ctrl)] bg-secondary/70 border border-border font-mono text-[10.5px] tabular-nums text-[var(--studio-fg-soft)]">
                        周长 {selectedWallPerimM.toFixed(1)}m × {selectedWall.heightM.toFixed(2)}m − {selectedWall.openingDeductionM2.toFixed(1)}m² = <b className="text-foreground">{selectedWallNetM2.toFixed(1)} m²</b>
                        <div className="text-muted-foreground mt-0.5">{selectedWallMat.name} · ¥{selectedWallMat.unitPrice}/m²</div>
                      </div>
                      <div className="flex items-center gap-2.5 p-2 rounded-[var(--studio-radius-ctrl)] border border-border bg-card">
                        <DetailDiagram svgKey={selectedWallDetail.svgKey} compact />
                        <div className="min-w-0 flex-1">
                          <div className="text-[11.5px] font-semibold truncate">{selectedWallDetail.code} · {selectedWallDetail.name}</div>
                          <div className="font-mono text-[10.5px] text-muted-foreground tabular-nums">¥{selectedWallDetail.unitPrice}/m · {selectedWallDetail.packUnit}</div>
                        </div>
                      </div>
                      <StudioButton tone="signalSoft" density="xs" className="w-full" onClick={() => { setCompareInitDomain('wall'); setActiveView('compare'); }}>
                        <Columns3 size={11} />横向对比墙面方案 & 3D 立面效果
                      </StudioButton>
                    </>
                  )}
                </section>

                {/* Architectural Detail Junction Catalog */}
                <section aria-label="细部做法与节点库" className="flex flex-col gap-2">
                  <div className="flex items-center justify-between text-xs font-semibold">
                    <span className="inline-flex items-center gap-1.5"><Wrench size={12} className="text-[var(--studio-signal)]" />细部交接节点库</span>
                    <span className="font-mono text-[10px] text-muted-foreground">按延米与根长计费</span>
                  </div>
                  {filteredDetails.map(d => {
                    const isBoundSplice = d.category === 'floor_splice' && selectedSplice.enabled && selectedSplice.detailId === d.id;
                    const isBoundWall = d.category === 'wall_floor' && selectedWall.enabled && selectedWall.detailId === d.id;
                    const active = isBoundSplice || isBoundWall;
                    return (
                      <div
                        key={d.id}
                        className={cn(
                          'rounded-[var(--studio-radius-ctrl)] border p-2.5 flex items-start gap-2.5',
                          active ? 'border-[var(--studio-signal)] bg-[var(--studio-signal-soft)]' : 'border-border bg-[var(--studio-card-subtle)]',
                        )}
                      >
                        <DetailDiagram svgKey={d.svgKey} compact />
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex items-center justify-between gap-1">
                            <StudioBadge kind={d.category === 'wall_floor' ? 'neutral' : 'signal'}>{d.code}</StudioBadge>
                            <span className="font-mono text-[10.5px] font-semibold tabular-nums text-foreground">¥{d.unitPrice}/m</span>
                          </div>
                          <div className="text-[11.5px] font-semibold text-foreground">{d.name}</div>
                          <p className="text-[10.5px] text-muted-foreground leading-snug">{d.applicable}</p>
                          {d.category === 'floor_splice' ? (
                            <StudioButton
                              tone={isBoundSplice ? 'primary' : 'surface'}
                              density="xs"
                              onClick={() => {
                                updateSelectedSplice({ enabled: true, detailId: d.id });
                                setNotice(`已为 ${zone?.name.split(' · ')[0]} 启用拼接并绑定节点 ${d.code} ${d.name}。`);
                              }}
                            >
                              {isBoundSplice ? '已用于拼接 ✓' : '用于当前拼接'}
                            </StudioButton>
                          ) : (
                            <StudioButton
                              tone={isBoundWall ? 'primary' : 'surface'}
                              density="xs"
                              onClick={() => {
                                updateSelectedWall({ enabled: true, detailId: d.id });
                                setNotice(`已将 ${zone?.name.split(' · ')[0]} 墙地收口节点设为 ${d.code} ${d.name}。`);
                              }}
                            >
                              {isBoundWall ? '已用于墙地 ✓' : '用于墙地收口'}
                            </StudioButton>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </section>
              </StudioTabsContent>
            </StudioTabs>
          </aside>
        </main>
      )}

      {/* ── SLIM 26PX BOTTOM STATUS & DIAGNOSTICS STRIP ─────────────────── */}
      <footer className="no-print h-7 shrink-0 border-t border-border bg-card/85 backdrop-blur-md px-3 flex items-center justify-between gap-3 text-[11px] text-muted-foreground relative z-20">
        <div
          className={cn('flex items-center gap-2 min-w-0 truncate', error && !confirmReload && 'text-[var(--studio-veto)] font-medium')}
          role={error && !confirmReload ? 'alert' : 'status'}
        >
          {confirmReload ? (
            <>
              <span>重开将放弃未保存修改。</span>
              <StudioButton tone="veto" density="xs" onClick={() => void load()}>放弃草稿并重开</StudioButton>
              <StudioButton tone="surface" density="xs" onClick={() => setConfirmReload(false)}>保留草稿</StudioButton>
            </>
          ) : operation || pending ? (
            <>
              <span className="truncate">
                {operation === 'save' ? '正在保存版本…' : operation === 'export' ? '正在生成清单…' : operation === 'verify' ? '正在核对本地版本…' : operation === 'load' ? '正在读取本地试算…' : operation === 'create' ? '正在建立固定样本…' : '正在与后端 Decimal 对齐…'}
              </span>
              <StudioButton tone="surface" density="xs" onClick={cancelWaiting}>取消等待</StudioButton>
            </>
          ) : error ? (
            <>
              <AlertCircle size={12} className="shrink-0" />
              <span className="truncate">{error}</span>
              <StudioButton tone="veto" density="xs" onClick={retryFailed}>{retryAction === 'verify' ? '核对保存结果' : '重试'}</StudioButton>
            </>
          ) : (
            <span className="truncate">
              {notice || (hasDraft ? '有未保存修改，确认后按 Ctrl+S 保存版本。' : '墙界锁定 · 支持 60fps 拖拽实时算量、Rhino/UE5 GTAO 三维轴测比选与多模态小样入库。')}
            </span>
          )}
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <span className="hidden md:inline font-mono text-[10px] tracking-wide uppercase">
            {isConfirmedStudy ? `CONFIRMED STUDY · ${activeWorkspace}` : 'AURORA STUDIO · 60FPS + DECIMAL'}
          </span>
          <label className="inline-flex items-center gap-1 cursor-pointer select-none">
            <input type="checkbox" checked={reduced} onChange={e => setReduced(e.target.checked)} className="accent-[var(--studio-signal)]" />
            <span>减少动态</span>
          </label>
        </div>
      </footer>

      {/* ── RADIX DIALOG: CREATE CONFIRMED STUDY (/api/poc/studies) ─────── */}
      <StudioDialog open={createModalOpen} onOpenChange={setCreateModalOpen}>
        <StudioDialogContent title="新建确认试算 · /api/poc/studies" description="从已确认工作台冻结区域与材料快照建立双方案试算">
          <div className="px-4 py-3 border-b border-border flex items-center justify-between bg-[var(--studio-card-subtle)]">
            <h2 className="text-sm font-semibold">新建确认试算 · /api/poc/studies</h2>
            <StudioButton tone="ghost" density="square" aria-label="关闭" onClick={() => setCreateModalOpen(false)}>
              <X size={15} />
            </StudioButton>
          </div>
          <div className="p-4 flex flex-col gap-3 overflow-auto text-xs">
            <div className="grid grid-cols-2 gap-3">
              <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                工作区
                <select
                  value={createWorkspace}
                  onChange={e => { const ws = e.target.value as Workspace; setCreateWorkspace(ws); void loadWorkbenchesForModal(ws); }}
                  className="h-8 px-2 rounded-[var(--studio-radius-ctrl)] border border-[var(--studio-border-strong)] bg-secondary text-foreground text-xs"
                >
                  <option value="local">local（本地空间）</option>
                  <option value="demo">demo（示例空间）</option>
                </select>
              </label>
              <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                来源工作台
                <select
                  value={selectedWbId}
                  onChange={e => void onSelectModalWorkbench(e.target.value)}
                  disabled={createLoading || !workbenches.length}
                  className="h-8 px-2 rounded-[var(--studio-radius-ctrl)] border border-[var(--studio-border-strong)] bg-secondary text-foreground text-xs"
                >
                  {workbenches.length ? workbenches.map(wb => <option key={wb.id} value={wb.id}>{wb.name} (v{wb.revision})</option>) : <option value="">当前工作区无工作台</option>}
                </select>
              </label>
            </div>

            <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
              试算名称
              <input
                value={createName}
                onChange={e => setCreateName(e.target.value)}
                placeholder="输入双方案试算名称"
                className="h-8 px-2.5 rounded-[var(--studio-radius-ctrl)] border border-[var(--studio-border-strong)] bg-secondary text-foreground text-xs"
              />
            </label>

            {selectedWbDetail && (
              <>
                <div className="space-y-1.5">
                  <div className="text-[11.5px] font-semibold">选择地面图纸区域（1–4 个）</div>
                  {modalEligibleZones.length ? (
                    <div className="flex flex-wrap gap-1.5">
                      {modalEligibleZones.map(z => {
                        const checked = createZoneIds.includes(z.id);
                        return (
                          <label
                            key={z.id}
                            className={cn(
                              'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] cursor-pointer transition-colors',
                              checked ? 'border-[var(--studio-signal)] bg-[var(--studio-signal-soft)] text-[var(--studio-signal-strong)] font-medium' : 'border-border bg-secondary text-foreground',
                            )}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => setCreateZoneIds(prev => checked ? prev.filter(id => id !== z.id) : prev.length < 4 ? [...prev, z.id] : prev)}
                              className="accent-[var(--studio-signal)]"
                            />
                            <span>{z.name} ({Number(z.quantity).toFixed(2)} m²)</span>
                          </label>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="text-[11px] text-muted-foreground">该工作台尚无已确认图纸边界和尺度的地面（floor / m²）区域。</p>
                  )}
                </div>

                <div className="space-y-2">
                  <div className="text-[11.5px] font-semibold">基准材料与备选材料（需标注 floor 适用）</div>
                  {modalFloorMaterials.length ? (
                    <>
                      <label className="flex flex-col gap-1 text-[11px] text-muted-foreground">
                        基准地面材料
                        <select
                          value={createBaselineMat}
                          onChange={e => setCreateBaselineMat(e.target.value)}
                          className="h-8 px-2 rounded-[var(--studio-radius-ctrl)] border border-[var(--studio-border-strong)] bg-secondary text-foreground text-xs"
                        >
                          {modalFloorMaterials.map(m => <option key={m.id} value={m.id}>{m.name} ({m.spec || m.sku})</option>)}
                        </select>
                      </label>
                      <div className="flex flex-wrap gap-1.5">
                        {modalFloorMaterials.filter(m => m.id !== createBaselineMat).map(m => {
                          const checked = createAltMats.includes(m.id);
                          return (
                            <label
                              key={m.id}
                              className={cn(
                                'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] cursor-pointer',
                                checked ? 'border-[var(--studio-signal)] bg-[var(--studio-signal-soft)] text-[var(--studio-signal-strong)] font-medium' : 'border-border bg-secondary text-foreground',
                              )}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => setCreateAltMats(prev => checked ? prev.filter(id => id !== m.id) : [...prev, m.id])}
                                className="accent-[var(--studio-signal)]"
                              />
                              <span>备选：{m.name}</span>
                            </label>
                          );
                        })}
                      </div>
                    </>
                  ) : (
                    <p className="text-[11px] text-muted-foreground">该工作台中的材料尚未明确标注 uses: ["floor"]。请在原工作室材料库中勾选“地面”用途后刷新工作台。</p>
                  )}
                </div>
              </>
            )}

            {createError && <p role="alert" className="text-[11px] text-[var(--studio-veto)] font-medium">{createError}</p>}
          </div>
          <div className="px-4 py-3 border-t border-border bg-[var(--studio-card-subtle)] flex items-center justify-end gap-2">
            <StudioButton tone="surface" density="md" onClick={() => setCreateModalOpen(false)}>取消</StudioButton>
            <StudioButton
              tone="primary"
              density="md"
              disabled={createLoading || !modalEligibleZones.length || !modalFloorMaterials.length || !createZoneIds.length}
              onClick={() => void submitCreateConfirmedStudy()}
            >
              {createLoading ? '正在冻结快照…' : '创建并进入试算'}
            </StudioButton>
          </div>
        </StudioDialogContent>
      </StudioDialog>
    </div>
  );
}
