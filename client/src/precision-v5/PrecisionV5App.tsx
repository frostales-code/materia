import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle, Check, ChevronRight, Command, Download, FileText, Lock,
  PaintBucket, Plus, RefreshCw, Ruler, Save, Scissors, Search, Undo2, Wrench, X,
} from 'lucide-react';
import { HttpError, request, withRequestDeadline } from '@/api';
import DrawingSurface, { type LiveGeometryCommit, type LiveGeometryFrame } from '@/DrawingSurface';
import DetailDiagram from '@/DetailDiagram';
import type { CompareMaterialCard } from '@/MaterialCompareBoard';
import PocCatalog, { CatalogDetails, inspectSnapshot, type CatalogSnapshot, type InspectedCatalog } from '@/PocCatalog';
import { sameChanges as same } from '@/pocChanges';
import {
  DEFAULT_FLOOR_SPLICE_DETAIL_ID,
  DEFAULT_WALL_FLOOR_DETAIL_ID,
  DEFAULT_WALL_MATERIAL_ID,
  DETAIL_LIBRARY,
  WALL_MATERIALS,
  getDetailAssembly,
  getWallMaterial,
} from '@/detailLibrary';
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
} from '@/fastCalc';
import type { Context, State, Workspace } from '@/types';
import type { WorkbenchBoard, WorkbenchResponse } from '@/workbenchTypes';
import { StudioDialog, StudioDialogContent } from '@/components/ui/primitives';
import { cn } from '@/lib/utils';
import PrecisionCompareView from './PrecisionCompareView';
import PrecisionDiscoveryView from './PrecisionDiscoveryView';
import '@/auroraFonts.css';
import './precisionV5.css';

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
type ViewTab = 'plan' | 'compare' | 'discover';
type InspectorTab = 'materials' | 'geometry' | 'walls';
type ConsoleTab = 'cost' | 'groups' | 'log';
type Operation = 'load' | 'create' | 'save' | 'export' | 'verify';
type UncertainSave = { revision: number; changes: Changes } | { revision: null };
type SyncBadge = 'idle' | 'live' | 'syncing' | 'synced';

const money = (v: string | null | undefined) => v == null ? '待完整计价' : `¥${Number(v).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const quantity = (v: string | null | undefined) => v == null ? '待确认' : Number(v).toLocaleString('zh-CN', { maximumFractionDigits: 3 });
const errorText = (e: unknown) => {
  const message = e instanceof Error ? e.message : String(e);
  return /Failed to fetch|Load failed|NetworkError/i.test(message)
    ? '本地服务连接失败，请确认 127.0.0.1 服务已启动；当前草稿已保留。'
    : message;
};
const emptyState: State = { materials: [], quotes: [], suppliers: [], projects: [], documents: [], drawings: [], sources: [], audit: [], capabilities: {} };
const REQUEST_TIMEOUT = 15000;
const PREVIEW_DEBOUNCE_MS = 300;
const AUTHENTIC_TILE_COLORS: Record<string, string> = {
  'poc-tile-01': '#C6C5C0',
  'poc-tile-02': '#52565B',
  'poc-tile-03': '#8E9094',
  'poc-tile-04': '#B8B7B1',
  'poc-tile-05': '#3E4146',
  'poc-tile-06': '#E9E8E3',
};
const pricingKey = (value: Changes | null) => value ? JSON.stringify([value.measurements, value.assignments, value.budget]) : '';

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
  return { enabled: true, materialId: DEFAULT_WALL_MATERIAL_ID, heightM: 2.8, openingDeductionM2: 2.1, detailId: DEFAULT_WALL_FLOOR_DETAIL_ID };
}

function makeDefaultSpliceConfig(secondaryMaterialId: string): RoomSpliceConfig {
  return { enabled: false, axis: 'x', ratio: 0.55, secondaryMaterialId, detailId: DEFAULT_FLOOR_SPLICE_DETAIL_ID };
}

function summarizeBoxesFromComputed(result: Result | null, scheme: 'baseline' | 'replacement'): string {
  if (!result) return '';
  const groups = result[scheme].computed.estimate.groups as Array<{ pack_count?: string | null; purchase_quantity?: string | null }>;
  if (!groups.length) return '';
  let boxes = 0, purchase = 0;
  for (const g of groups) {
    if (g.pack_count == null || g.purchase_quantity == null) return '含未知包装';
    boxes += Number(g.pack_count);
    purchase += Number(g.purchase_quantity);
  }
  return `地面 ${Math.round(boxes)} 箱 (${purchase.toFixed(1)} m²)`;
}

function summarizeBoxesFromFast(snap: FastCalcSnapshot, scheme: 'baseline' | 'replacement'): string {
  const s = snap[scheme];
  if (s.totalBoxes == null || s.totalPurchaseQty == null) return '含未知包装';
  return `地面 ${Math.round(s.totalBoxes)} 箱 (${s.totalPurchaseQty.toFixed(1)} m²)`;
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
  if (spatial.spliceAreaM2 > 0) parts.push(`拼材 ${spatial.spliceFloorCost == null ? '待补' : `¥${Math.round(spatial.spliceFloorCost).toLocaleString('zh-CN')}`}`);
  if (spatial.wallNetAreaM2 > 0) parts.push(`墙面 ${spatial.wallMaterialCost == null ? '待补' : `¥${Math.round(spatial.wallMaterialCost).toLocaleString('zh-CN')}`}`);
  if (spatial.totalDetailCost > 0) parts.push(`节点 ¥${Math.round(spatial.totalDetailCost).toLocaleString('zh-CN')}`);
  return parts.length ? parts.join(' · ') : '未启用拼接与墙面';
}

export default function PrecisionV5App() {
  const [target, setTarget] = useState<StudyTarget>({ kind: 'legacy' });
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
  const [, setOperation] = useState<Operation | null>(null);
  const [retryAction, setRetryAction] = useState<Operation | 'preview'>('load');
  const [uncertain, setUncertain] = useState<UncertainSave | null>(null);
  const [pending, setPending] = useState(false);
  const [calibrateTick, setCalibrateTick] = useState(0);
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

  const [viewTab, setViewTab] = useState<ViewTab>('plan');
  const [compareInitDomain, setCompareInitDomain] = useState<'floor' | 'wall'>('floor');
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('materials');
  const [materialSubTab, setMaterialSubTab] = useState<'floor' | 'official'>('floor');
  const [consoleTab, setConsoleTab] = useState<ConsoleTab>('cost');
  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdQuery, setCmdQuery] = useState('');
  const [customPoolCards, setCustomPoolCards] = useState<CompareMaterialCard[]>([]);
  const [inspected, setInspected] = useState<InspectedCatalog | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [eventLog, setEventLog] = useState<string[]>(['已就绪 · 60fps 本地算量微内核与后端 Decimal 对齐已连接']);

  const [pointsByZone, setPointsByZone] = useState<Record<string, Point2D[]>>({});
  const [scaleMultiplier, setScaleMultiplier] = useState(1);
  const [roomWalls, setRoomWalls] = useState<Record<string, RoomWallConfig>>({});
  const [roomSplices, setRoomSplices] = useState<Record<string, RoomSpliceConfig>>({});

  const pushLog = useCallback((msg: string) => {
    const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    setEventLog(prev => [`${t} · ${msg}`, ...prev].slice(0, 40));
  }, []);

  const areaRef = useRef<HTMLInputElement>(null);
  const budgetRef = useRef<HTMLInputElement>(null);
  const operationController = useRef<AbortController | null>(null);
  const previewController = useRef<AbortController | null>(null);
  const previewTimerRef = useRef<number | null>(null);
  const recalcFlashTimerRef = useRef<number | null>(null);
  const sequence = useRef(0);
  const loadSequence = useRef(0);
  const mutation = useRef(false);

  // 60fps direct-DOM refs (always mounted in DOM for zero-re-render drag updates)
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
  const budgetAccentRef = useRef<HTMLDivElement>(null);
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
    return materials.map(m => {
      const q = source?.quotes.find(item => item.material_id === m.id);
      return {
        id: m.id,
        name: m.name,
        packSize: m.pack_size ? Number(m.pack_size) : null,
        unitPrice: q?.unit_price ? Number(q.unit_price) : null,
        color: AUTHENTIC_TILE_COLORS[m.id] ?? (m.color || '#8E9094'),
      };
    });
  }, [isConfirmedStudy, confirmedSelections, materials, source]);

  const floorCandidatesRef = useRef(floorCandidates);
  floorCandidatesRef.current = floorCandidates;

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
        priceBasis: sel.quote ? `冻结报价 v${sel.quote.revision}` : '报价待补',
        color: sel.material.color || '#6B859E',
        imageUrl: sel.material.image_url || undefined,
        fireClass: sel.material.category === 'tile' || sel.material.category === 'stone' ? 'A' : 'B1',
        fireEvidence: 'category_baseline',
        slipGrade: 'unknown',
        slipEvidence: 'unknown',
        slipRating: '未核验',
        fireRating: '未核验',
        wearAndJoint: sel.material.notes || '以冻结工作台规格为准。',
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
      'poc-tile-05': '炭灰高密细面砖，重色沉稳高级，需配合充足照明。',
      'poc-tile-06': '白色样板待核报价与防污测试，暂不参与完整成本排序。',
    };
    return materials.map(m => {
      const q = source?.quotes.find(item => item.material_id === m.id);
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
        thickness: '9.5 mm',
        packSizeM2: m.pack_size ? Number(m.pack_size) : 1.44,
        packUnit: '1.44 m²/箱 (4片/箱)',
        unitPrice: q ? Number(q.unit_price) : null,
        priceBasis: q ? '模拟含税参考价' : '报价待补 · 不以 ¥0 替代',
        color: AUTHENTIC_TILE_COLORS[m.id] ?? (m.color || '#8E9094'),
        imageUrl: m.image_url || undefined,
        fireClass: 'A',
        fireEvidence: 'category_baseline',
        slipGrade: m.id === 'poc-tile-04' ? 'R11' : 'R10',
        slipEvidence: 'category_baseline',
        slipRating: m.id === 'poc-tile-04' ? 'R11' : 'R10',
        fireRating: 'A 级不燃',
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

  const lockedConstants = useMemo(() => {
    const base = current ?? saved;
    if (!base || !draft) return null;
    return buildLockedConstants(base, draft, baseScaleFactor);
  }, [saved, current, draft?.assignments, draft?.budget, baseScaleFactor]);
  const lockedConstantsRef = useRef(lockedConstants);
  lockedConstantsRef.current = lockedConstants;

  useEffect(() => {
    if (!saved?.study) return;
    const storageKey = `aurora.spatial.v1.${saved.study.id}`;
    const defaultSecondary = isConfirmedStudy ? (confirmedSelections[1]?.key ?? confirmedSelections[0]?.key ?? '') : 'poc-tile-02';
    let restoredWalls: Record<string, RoomWallConfig> | null = null;
    let restoredSplices: Record<string, RoomSpliceConfig> | null = null;
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw) {
        const parsed = JSON.parse(raw) as { walls?: Record<string, RoomWallConfig>; splices?: Record<string, RoomSpliceConfig> };
        restoredWalls = parsed.walls ?? null;
        restoredSplices = parsed.splices ?? null;
      }
    } catch { /* ignore */ }
    const nextWalls: Record<string, RoomWallConfig> = {};
    const nextSplices: Record<string, RoomSpliceConfig> = {};
    for (const z of saved.study.source.zones) {
      nextWalls[z.id] = restoredWalls?.[z.id] ?? makeDefaultWallConfig();
      nextSplices[z.id] = restoredSplices?.[z.id] ?? makeDefaultSpliceConfig(defaultSecondary);
    }
    setRoomWalls(nextWalls);
    setRoomSplices(nextSplices);
  }, [saved?.study.id]);

  useEffect(() => {
    if (!saved?.study.id || !Object.keys(roomWalls).length) return;
    try { localStorage.setItem(`aurora.spatial.v1.${saved.study.id}`, JSON.stringify({ walls: roomWalls, splices: roomSplices })); } catch { /* ignore */ }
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
    } catch { /* keep */ }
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
    if (previewTimerRef.current !== null) { window.clearTimeout(previewTimerRef.current); previewTimerRef.current = null; }
    setUncertain(null);
    setSaved(data);
    setDraft(structuredClone(data.study.changes));
    setPreview(null);
    setLiveSnapshot(null);
    setSyncState('idle');
    setPointsByZone({});
    setScaleMultiplier(1);
    const frozen = data.study.catalog_snapshots?.[data.study.changes.assignments[data.study.changes.selected_zone]];
    if (frozen) { setMaterialSubTab('official'); setInspected(inspectSnapshot(frozen)); }
    else if (data.study.kind === 'confirmed_workbench_study') { setMaterialSubTab('floor'); setInspected(null); }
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
      if (data.study) {
        adopt(data as Result);
        const msg = `已加载 v${data.study.revision}（${activeTarget.kind === 'confirmed' ? ws : '四区域样本'}）`;
        setNotice(msg);
        pushLog(msg);
      } else {
        setSaved(null);
        setDraft(null);
        setAvailable((data as { source_available: boolean }).source_available);
      }
      void refreshStudiesList();
    } catch (e) {
      if (seq === loadSequence.current) setError(errorText(e));
    } finally {
      if (seq === loadSequence.current) { setLoading(false); endOperation(); }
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
      if (recalcFlashTimerRef.current !== null) window.clearTimeout(recalcFlashTimerRef.current);
    };
  }, [target.kind, target.kind === 'confirmed' ? target.workspace : 'demo', target.kind === 'confirmed' ? target.studyId : '']);

  useEffect(() => {
    setArea(measurement?.quantity ?? '');
    setNote(measurement?.note ?? '');
    setFormError('');
  }, [selectedId, measurement]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen(v => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void save();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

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
    setCalibrateTick(t => t + 1);
    setSyncState('syncing');
    setError('');
    setRetryAction('preview');
    const previewPath = target.kind === 'confirmed' ? `poc/studies/${target.studyId}/preview` : 'poc/preview';
    const ws: Workspace = target.kind === 'confirmed' ? target.workspace : 'demo';

    const timer = window.setTimeout(() => {
      previewTimerRef.current = null;
      if (controller.signal.aborted) return;
      request<Result>(ws, previewPath, 'POST', { expected_revision: saved.study.revision, changes: draft }, { signal: controller.signal, timeoutMs: REQUEST_TIMEOUT })
        .then(data => {
          if (seq === sequence.current) {
            setPreview(data);
            setLiveSnapshot(null);
            setPending(false);
            setSyncState('synced');
            pushLog(`后端 Decimal 校准完成 · 主材 ${money(data.replacement.computed.estimate.total)}`);
          }
        })
        .catch(e => {
          if (seq === sequence.current) { setError(errorText(e)); setPending(false); setSyncState('idle'); }
        });
    }, PREVIEW_DEBOUNCE_MS);
    previewTimerRef.current = timer;
    return () => { window.clearTimeout(timer); if (previewTimerRef.current === timer) previewTimerRef.current = null; sequence.current++; controller.abort(); };
  }, [draftPricingKey, saved, pricingDirty, attempt, target]);

  const spatialComposite = useMemo<SpatialCompositeSnapshot>(() => {
    const primaryTotal = current
      ? (current.replacement.computed.estimate.total != null ? Number(current.replacement.computed.estimate.total) : null)
      : liveSnapshot ? liveSnapshot.replacement.total : (saved?.replacement.computed.estimate.total != null ? Number(saved.replacement.computed.estimate.total) : null);
    const primaryKnown = current
      ? Number(current.replacement.computed.estimate.known_subtotal ?? 0)
      : liveSnapshot ? liveSnapshot.replacement.knownSubtotal : Number(saved?.replacement.computed.estimate.known_subtotal ?? 0);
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

  // 60fps direct-DOM painter + SIGNATURE transient volt flash (#D8FF3E) ONLY while actively recalculating
  const paintFastCalcToDom = useCallback((snap: FastCalcSnapshot, spatial: SpatialCompositeSnapshot) => {
    if (totalAreaRef.current) totalAreaRef.current.textContent = formatQtyFast(snap.replacement.area, 2);
    for (const [zid, val] of Object.entries(snap.zoneAreas)) {
      const el = zoneAreaRefs.current[zid];
      if (el) el.textContent = `${formatQtyFast(val, 2)} m²`;
    }
    const selVal = snap.zoneAreas[selectedIdRef.current];
    if (areaRef.current && selVal != null) areaRef.current.value = formatAreaForBackend(selVal);
    if (baselineTotalRef.current) baselineTotalRef.current.textContent = formatMoneyFast(snap.baseline.total);
    if (replacementTotalRef.current) replacementTotalRef.current.textContent = formatMoneyFast(snap.replacement.total);
    if (differenceLabelRef.current) differenceLabelRef.current.textContent = snap.difference == null ? '地面差额' : snap.difference <= 0 ? '较基准节省' : '较基准增加';
    if (differenceRef.current) differenceRef.current.textContent = snap.difference == null ? '待计价' : formatMoneyFast(Math.abs(snap.difference));
    if (addonTotalRef.current) addonTotalRef.current.textContent = formatMoneyFast(spatial.totalAddonCost);
    if (addonSubRef.current) addonSubRef.current.textContent = formatAddonSub(spatial);
    if (grandTotalRef.current) grandTotalRef.current.textContent = formatMoneyFast(spatial.grandTotal);

    // Trigger signature volt-lime flash exclusively on active 60fps recalculation frames
    const flashTargets = [grandTotalRef.current, replacementTotalRef.current, totalAreaRef.current];
    for (const el of flashTargets) el?.classList.add('is-recalcing');
    if (recalcFlashTimerRef.current !== null) window.clearTimeout(recalcFlashTimerRef.current);
    recalcFlashTimerRef.current = window.setTimeout(() => {
      for (const el of flashTargets) el?.classList.remove('is-recalcing');
      recalcFlashTimerRef.current = null;
    }, 220);

    if (budgetStatusRef.current) {
      const curBudget = lockedConstantsRef.current?.budget;
      const isOver = curBudget != null && spatial.grandBudgetGap != null && spatial.grandBudgetGap < 0;
      if (curBudget == null) {
        budgetStatusRef.current.textContent = '未设预算';
        budgetStatusRef.current.classList.remove('au-overbudget');
      } else if (spatial.grandBudgetGap == null) {
        budgetStatusRef.current.textContent = '费用不完整';
        budgetStatusRef.current.classList.remove('au-overbudget');
      } else {
        budgetStatusRef.current.textContent = `${isOver ? '超预算 ' : '余量 '}${formatMoneyFast(Math.abs(spatial.grandBudgetGap))}`;
        budgetStatusRef.current.classList.toggle('au-overbudget', isOver);
      }
      if (budgetAccentRef.current) {
        budgetAccentRef.current.style.opacity = isOver ? '1' : '0';
      }
    }
    if (boxesReadoutRef.current) boxesReadoutRef.current.textContent = formatSpatialFoot(summarizeBoxesFromFast(snap, schemeRef.current), spatial);
    if (calcStateRef.current) calcStateRef.current.textContent = `实时重算 · ${snap.computeMs.toFixed(2)}ms`;
  }, []);

  const handleLiveGeometryFrame = useCallback((frame: LiveGeometryFrame) => {
    const constants = lockedConstantsRef.current;
    if (!constants) return;
    if (previewTimerRef.current !== null) { window.clearTimeout(previewTimerRef.current); previewTimerRef.current = null; }
    previewController.current?.abort();
    let nextAreas: Record<string, number | null>;
    let nextSplices = roomSplicesRef.current;
    let nextScale = (constants.metersPerUnit || 0.0254) * scaleMultiplierRef.current;
    if (frame.kind === 'vertex') { nextAreas = { ...liveAreasRef.current, [frame.zoneId]: frame.areaM2 }; nextScale = frame.scaleFactor; }
    else if (frame.kind === 'splice') {
      nextAreas = { ...liveAreasRef.current, [frame.zoneId]: frame.primaryAreaM2 };
      nextScale = frame.scaleFactor;
      const prev = roomSplicesRef.current[frame.zoneId];
      if (prev) nextSplices = { ...roomSplicesRef.current, [frame.zoneId]: { ...prev, ratio: frame.ratio } };
    } else { nextAreas = { ...liveAreasRef.current, ...frame.areasByZone }; nextScale = frame.scaleFactor; }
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
      nextMeasurements[commit.zoneId] = { quantity: formatted, confirmed: true, note: commit.noteOverride || '墙体边界内实时调整' };
    } else if (commit.kind === 'splice') {
      setRoomSplices(prev => { const cur = prev[commit.zoneId]; return cur ? { ...prev, [commit.zoneId]: { ...cur, ratio: commit.ratio } } : prev; });
      const formatted = formatAreaForBackend(commit.primaryAreaM2);
      nextAreas[commit.zoneId] = Number(formatted);
      nextMeasurements[commit.zoneId] = { quantity: formatted, confirmed: true, note: `拼接主材区 ${Math.round(commit.ratio * 100)}%` };
    } else {
      setScaleMultiplier(commit.scaleMultiplier);
      for (const [zid, areaM2] of Object.entries(commit.areasByZone)) {
        if (nextMeasurements[zid]) {
          const formatted = formatAreaForBackend(areaM2);
          nextAreas[zid] = Number(formatted);
          nextMeasurements[zid] = { quantity: formatted, confirmed: true, note: `比例尺 ${commit.scaleMultiplier.toFixed(2)}×` };
        }
      }
      pushLog(`比例尺已校准至 ${commit.scaleMultiplier.toFixed(2)}×`);
    }
    liveAreasRef.current = nextAreas;
    setLiveSnapshot(evaluateFastCalc(constants, nextAreas));
    setSyncState('syncing');
    setError('');
    setNotice('');
    setDraft({ ...currentDraft, measurements: nextMeasurements });
  }, [pushLog]);

  const handleResetGeometry = useCallback(() => {
    if (!saved || !draft) return;
    setPointsByZone({});
    setScaleMultiplier(1);
    setRoomSplices(prev => { const next: Record<string, RoomSpliceConfig> = {}; for (const [zid, cfg] of Object.entries(prev)) next[zid] = { ...cfg, enabled: false }; return next; });
    setLiveSnapshot(null);
    setSyncState('idle');
    setDraft({ ...draft, measurements: structuredClone(saved.study.changes.measurements) });
    setNotice('已复位至原始确认图纸');
    pushLog('图纸边界与比例尺已复位');
  }, [saved, draft, pushLog]);

  function change(next: Changes) {
    if (pricingKey(next) !== draftPricingKey) { sequence.current++; setPreview(null); setPending(true); setCalibrateTick(t => t + 1); setSyncState('syncing'); }
    setError('');
    setNotice('');
    setDraft(next);
  }

  function updateSelectedSplice(patch: Partial<RoomSpliceConfig>) {
    if (!selectedId || !draft || !zone?.points?.length) return;
    const fallbackSec = floorCandidates.find(c => c.id !== draft.assignments[selectedId])?.id ?? floorCandidates[0]?.id ?? '';
    const nextCfg: RoomSpliceConfig = { ...(roomSplices[selectedId] ?? makeDefaultSpliceConfig(fallbackSec)), ...patch };
    setRoomSplices(prev => ({ ...prev, [selectedId]: nextCfg }));
    const wallPoly = zone.points as Point2D[];
    const nextMeasurements = { ...draft.measurements };
    if (nextCfg.enabled) {
      const split = clipPolygonByAxis(wallPoly, nextCfg.axis, nextCfg.ratio);
      const formatted = formatAreaForBackend(polygonAreaM2(split.primary, activeScaleFactor));
      nextMeasurements[selectedId] = { quantity: formatted, confirmed: true, note: `拼接主材区 ${Math.round(nextCfg.ratio * 100)}%` };
      if (lockedConstantsRef.current) setLiveSnapshot(evaluateFastCalc(lockedConstantsRef.current, { ...liveAreasRef.current, [selectedId]: Number(formatted) }));
      change({ ...draft, measurements: nextMeasurements });
    } else if (patch.enabled === false) {
      const savedQty = saved?.study.changes.measurements[selectedId]?.quantity;
      const restored = Math.abs(scaleMultiplier - 1) < 1e-4 && savedQty ? savedQty : formatAreaForBackend(polygonAreaM2(wallPoly, activeScaleFactor));
      nextMeasurements[selectedId] = { quantity: restored, confirmed: true, note: '恢复整室墙内地面面积' };
      change({ ...draft, measurements: nextMeasurements });
    }
  }

  function updateSelectedWall(patch: Partial<RoomWallConfig>) {
    if (!selectedId) return;
    setRoomWalls(prev => ({ ...prev, [selectedId]: { ...(prev[selectedId] ?? makeDefaultWallConfig()), ...patch } }));
  }

  function applyWallMaterialToAll(materialId: string) {
    setRoomWalls(prev => {
      const next: Record<string, RoomWallConfig> = {};
      for (const zid of zoneIds) next[zid] = { ...(prev[zid] ?? makeDefaultWallConfig()), enabled: materialId !== 'wall-none', materialId };
      return next;
    });
    const msg = `已同步墙面「${getWallMaterial(materialId).name}」至全部 ${zoneIds.length} 个空间`;
    setNotice(msg);
    pushLog(msg);
  }

  function switchStudyTarget(raw: string) {
    if (hasDraft || uncertain) { setNotice('当前有未保存修改，请先保存或撤销再切换。'); return; }
    setTarget(valueToTarget(raw));
  }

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
      } else setSelectedWbId('');
    } catch (e) { setCreateError(errorText(e)); } finally { setCreateLoading(false); }
  }, []);

  async function openCreateStudyModal() {
    if (hasDraft || uncertain) { setNotice('请先保存或撤销当前草稿再新建试算。'); return; }
    setCreateModalOpen(true);
    await loadWorkbenchesForModal(createWorkspace);
  }

  async function submitCreateConfirmedStudy() {
    if (!selectedWbDetail) return;
    const board = selectedWbDetail.board;
    if (!createName.trim() || !createZoneIds.length) { setCreateError('请填写名称并选择 1–4 个区域。'); return; }
    const baseMat = board.materials.find(m => m.id === createBaselineMat);
    if (!baseMat) { setCreateError('请选择基准地面材料。'); return; }
    const makeSelection = (mId: string) => {
      const m = board.materials.find(item => item.id === mId)!;
      const q = board.quotes.find(item => item.material_id === m.id && item.material_revision === m.revision && item.status === 'approved')
        ?? board.quotes.find(item => item.material_id === m.id && item.material_revision === m.revision) ?? null;
      return { material_id: m.id, material_revision: m.revision, quote_id: q ? q.id : null, quote_revision: q ? q.revision : null };
    };
    const baseChoice = makeSelection(baseMat.id);
    setCreateLoading(true);
    setCreateError('');
    try {
      const created = await request<Result>(createWorkspace, 'poc/studies', 'POST', {
        name: createName.trim(),
        workbench_id: board.id,
        expected_workbench_revision: board.revision,
        zone_ids: createZoneIds,
        baseline: Object.fromEntries(createZoneIds.map(zid => [zid, baseChoice])),
        alternatives: createAltMats.filter(id => id !== baseMat.id).map(makeSelection),
      });
      setCreateModalOpen(false);
      await refreshStudiesList();
      setTarget({ kind: 'confirmed', workspace: createWorkspace, studyId: created.study.id });
      adopt(created);
      pushLog(`已新建试算「${created.study.name ?? created.study.id}」`);
    } catch (e) { setCreateError(errorText(e)); } finally { setCreateLoading(false); }
  }

  async function create() {
    if (mutation.current) return;
    mutation.current = true;
    setBusy(true);
    setError('');
    const options = beginOperation('create');
    try { adopt(await request<Result>('demo', 'poc', 'POST', undefined, options)); }
    catch (e) { setError(errorText(e)); }
    finally { mutation.current = false; setBusy(false); endOperation(); }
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
      const msg = `已保存版本 v${data.study.revision}`;
      setNotice(msg);
      pushLog(msg);
      void refreshStudiesList();
    } catch (e) {
      if (!(e instanceof HttpError) || e.status === 409 || e.status >= 500) { setUncertain(sent); setRetryAction('verify'); setError('保存回执未确认，请先核对。'); }
      else setError(errorText(e));
    } finally { mutation.current = false; setBusy(false); endOperation(); }
  }

  async function verifySave() {
    if (!uncertain || mutation.current) return;
    mutation.current = true;
    setBusy(true);
    const options = beginOperation('verify');
    const getPath = target.kind === 'confirmed' ? `poc/studies/${target.studyId}` : 'poc';
    try {
      const data = await request<Result | { study: null }>(activeWorkspace, getPath, 'GET', undefined, options);
      if (data.study && (uncertain.revision === null || same(data.study.changes, uncertain.changes))) { adopt(data as Result); setNotice(`已核对 v${data.study.revision}`); }
      else { setUncertain(null); setNotice('草稿保留，可重新保存。'); }
    } catch (e) { setError(errorText(e)); }
    finally { mutation.current = false; setBusy(false); endOperation(); }
  }

  function cancel() {
    if (!saved || uncertain) return;
    adopt(saved);
    setNotice('已撤销未保存修改');
    pushLog('已撤销草稿修改');
    setConfirmReload(false);
  }

  function select(id: string) {
    if (!draft || busy || loading || uncertain) return;
    if (areaDirty) { setFormError('请先确认或取消当前面积编辑。'); return; }
    change({ ...draft, selected_zone: id });
  }

  function confirmArea() {
    if (!draft || !zone || uncertain) return;
    if (!/^\d+(\.\d{1,12})?$/.test(area) || Number(area) <= 0 || Number(area) > 1000000) { setFormError('请输入有效面积。'); return; }
    if (!note.trim()) { setFormError('请填写计量说明。'); return; }
    setFormError('');
    const nextDraft = { ...draft, measurements: { ...draft.measurements, [selectedId]: { quantity: area, note, confirmed: true } } };
    if (lockedConstantsRef.current) setLiveSnapshot(evaluateFastCalc(lockedConstantsRef.current, { ...liveAreasRef.current, [selectedId]: Number(area) }));
    change(nextDraft);
  }

  function confirmBudget() {
    if (!draft || uncertain) return;
    if (budget && (!/^\d+(\.\d{1,2})?$/.test(budget) || Number(budget) > 1000000000)) { setFormError('请输入有效预算。'); return; }
    setFormError('');
    change({ ...draft, budget: budget || null });
  }

  async function exportSchedule() {
    if (!saved || hasDraft || mutation.current || uncertain) return;
    mutation.current = true;
    setBusy(true);
    const options = beginOperation('export');
    const exportUrl = target.kind === 'confirmed'
      ? `/api/poc/studies/${target.studyId}/export?workspace=${target.workspace}&expected_revision=${saved.study.revision}`
      : `/api/poc/export?expected_revision=${saved.study.revision}`;
    try {
      const blob = await withRequestDeadline(async signal => {
        const res = await fetch(exportUrl, { signal });
        if (!res.ok) throw new Error('导出失败');
        return res.blob();
      }, options);
      const link = document.createElement('a');
      const href = URL.createObjectURL(blob);
      link.href = href;
      link.download = `材研清单-v${saved.study.revision}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(href), 5000);
      pushLog(`已导出清单 CSV (v${saved.study.revision})`);
    } catch (e) { setError(errorText(e)); }
    finally { mutation.current = false; setBusy(false); endOperation(); }
  }

  const ctx: Context = { state, workspace: activeWorkspace, run: async a => a(), reload: async () => {}, navigate: () => { location.hash = 'projects'; }, edit: () => {}, importData: () => {} };
  const snapshots = current?.study.catalog_snapshots ?? saved?.study.catalog_snapshots;
  const selectedKey = isConfirmedStudy ? (scheme === 'baseline' ? saved?.study.baseline_assignments?.[selectedId] : draft?.assignments[selectedId]) : (scheme === 'baseline' ? 'poc-tile-01' : draft?.assignments[selectedId]);
  const selectedConfirmedSnap = isConfirmedStudy && selectedKey ? saved?.study.selections?.[selectedKey] : undefined;
  const selectedSnapshot = !isConfirmedStudy && scheme === 'replacement' ? snapshots?.[draft?.assignments[selectedId] ?? ''] : undefined;
  const material = selectedConfirmedSnap?.material ?? selectedSnapshot?.material ?? materials.find(m => m.id === selectedKey);
  const quote = selectedConfirmedSnap ? selectedConfirmedSnap.quote : selectedSnapshot ? selectedSnapshot.engineQuote : source?.quotes.find(q => q.material_id === material?.id);
  const scene = (current ?? saved)?.[scheme];

  const selectedWall = roomWalls[selectedId] ?? makeDefaultWallConfig();
  const selectedSplice = roomSplices[selectedId] ?? makeDefaultSpliceConfig(floorCandidates[1]?.id ?? floorCandidates[0]?.id ?? '');
  const selectedSpliceDetail = getDetailAssembly(selectedSplice.detailId);
  const selectedWallPoly = wallPolygonsByZone[selectedId];
  const selectedWallPerimM = selectedWallPoly ? polygonPerimeterM(selectedWallPoly, activeScaleFactor) : 0;
  const selectedWallNetM2 = selectedWall.enabled && selectedWall.materialId !== 'wall-none' ? Math.max(0, selectedWallPerimM * selectedWall.heightM - selectedWall.openingDeductionM2) : 0;
  const selectedRoomWallAreaM2 = selectedWallPoly ? polygonAreaM2(selectedWallPoly, activeScaleFactor) : 0;

  const hasFastPreview = !current && liveSnapshot !== null;
  const displayArea = current ? quantity(current.replacement.computed.area) : hasFastPreview ? formatQtyFast(liveSnapshot.replacement.area, 2) : quantity(saved?.replacement.computed.area);
  const displayBaseline = current ? money(current.baseline.computed.estimate.total) : hasFastPreview ? formatMoneyFast(liveSnapshot.baseline.total) : '正在重算…';
  const displayReplacement = current ? money(current.replacement.computed.estimate.total) : hasFastPreview ? formatMoneyFast(liveSnapshot.replacement.total) : '正在重算…';
  const rawDiff = current ? (current.difference != null ? Number(current.difference) : null) : hasFastPreview ? liveSnapshot.difference : undefined;
  const displayDiffLabel = rawDiff == null ? '地面差额' : rawDiff <= 0 ? '较基准节省' : '较基准增加';
  const displayDiff = rawDiff === undefined ? '正在重算…' : rawDiff == null ? '待计价' : formatMoneyFast(Math.abs(rawDiff));
  const displayAddon = formatMoneyFast(spatialComposite.totalAddonCost);
  const displayGrand = formatMoneyFast(spatialComposite.grandTotal);
  const rawGrandGap = spatialComposite.grandBudgetGap;
  const isOverBudget = rawGrandGap != null && rawGrandGap < 0;
  const displayBudgetStatus = draft?.budget == null ? '未设预算' : rawGrandGap == null ? '费用不完整' : `${isOverBudget ? '超预算 ' : '余量 '}${formatMoneyFast(Math.abs(rawGrandGap))}`;
  const displayBoxes = formatSpatialFoot(current ? summarizeBoxesFromComputed(current, scheme) : hasFastPreview ? summarizeBoxesFromFast(liveSnapshot, scheme) : '', spatialComposite);

  const searchQ = search.trim().toLowerCase();
  const candidates = materials.filter(m => `${m.name} ${m.sku}`.toLowerCase().includes(searchQ));
  const filteredSelections = confirmedSelections.filter(s => `${s.material.name} ${s.material.sku} ${s.material.spec}`.toLowerCase().includes(searchQ));
  const filteredWalls = WALL_MATERIALS.filter(w => `${w.name} ${w.code} ${w.spec}`.toLowerCase().includes(searchQ));
  const filteredDetails = DETAIL_LIBRARY.filter(d => `${d.code} ${d.name} ${d.applicable}`.toLowerCase().includes(searchQ));

  const canSave = dirty && !pending && !!current && !busy && !loading && !areaDirty && !budgetDirty && !error && !uncertain;
  const canExport = !!saved && !hasDraft && !busy && !loading && !uncertain;
  const reopen = () => hasDraft || uncertain ? setConfirmReload(true) : void load();
  const retryFailed = () => { if (retryAction === 'verify') void verifySave(); else if (retryAction === 'preview') setAttempt(v => v + 1); else if (retryAction === 'export') void exportSchedule(); else if (retryAction === 'save') void save(); else if (retryAction === 'create') void create(); else reopen(); };

  const addMaterialToPool = (card: CompareMaterialCard, openCompare?: boolean) => {
    setCustomPoolCards(prev => [card, ...prev.filter(c => c.id !== card.id)]);
    pushLog(`已加入比选池：${card.name}`);
    if (openCompare) { setCompareInitDomain('floor'); setViewTab('compare'); }
  };

  const cmdActions = useMemo(() => {
    const list: { id: string; group: string; label: string; shortcut?: string; run: () => void }[] = [
      { id: 'tab-plan', group: '视图', label: '切换到图纸算量', run: () => setViewTab('plan') },
      { id: 'tab-compare', group: '视图', label: '切换到横向对比与 3D 预演', run: () => setViewTab('compare') },
      { id: 'tab-discover', group: '视图', label: '打开 AI 搜材与小样入库', run: () => setViewTab('discover') },
      { id: 'reset-geo', group: '图纸', label: '复位图纸边界与比例尺至 1.00×', run: handleResetGeometry },
      { id: 'save', group: '版本', label: '保存当前版本', shortcut: 'Ctrl+S', run: () => void save() },
      { id: 'old-poc', group: '其他版本', label: '打开日照玻璃版 (#poc)', run: () => { location.hash = '#poc'; } },
      { id: 'old-desktop', group: '其他版本', label: '打开赛博桌面版 (#desktop)', run: () => { location.hash = '#desktop'; } },
    ];
    for (const z of source?.zones ?? []) {
      list.push({ id: `zone-${z.id}`, group: '空间', label: `定位区域：${z.name}`, run: () => { setViewTab('plan'); select(z.id); } });
    }
    const q = cmdQuery.trim().toLowerCase();
    return q ? list.filter(a => `${a.group} ${a.label}`.toLowerCase().includes(q)) : list;
  }, [cmdQuery, source, handleResetGeometry]);

  const modalEligibleZones = selectedWbDetail?.board.zones.filter(z => z.surface_type === 'floor' && z.unit === 'm2' && !!z.drawing_id && !!z.region_id && z.quantity != null) ?? [];
  const modalFloorMaterials = selectedWbDetail?.board.materials.filter(m => m.unit === 'm2' && Array.isArray((m as unknown as { uses?: string[] }).uses) && ((m as unknown as { uses?: string[] }).uses ?? []).includes('floor')) ?? [];

  return (
    <div className={cn('p5-app', reduced && 'reduce-motion')}>
      {/* ── UNIFIED 46PX PRECISION HEADER (No fake menus / no fake filenames) ── */}
      <header className="no-print h-[46px] shrink-0 bg-[var(--p5-bg-1)] border-b border-[var(--p5-hairline)] px-4 flex items-center justify-between gap-4 select-none z-30">
        {/* Left: Brand + Study Switcher */}
        <div className="flex items-center gap-3 min-w-0">
          <div className="flex items-center gap-2 shrink-0">
            <span className="w-6 h-6 rounded-[6px] bg-[var(--p5-bg-2)] border border-[var(--p5-hairline-strong)] grid place-items-center">
              <span className="w-2 h-2 rounded-full bg-[var(--p5-cyan)] shadow-[0_0_8px_rgba(91,227,245,0.65)]" />
            </span>
            <span className="text-[15px] font-medium tracking-tight text-[var(--p5-fg)]">材研</span>
          </div>

          <span className="h-4 w-px bg-[var(--p5-hairline-strong)]" />

          <select
            aria-label="切换试算来源"
            value={targetToValue(target)}
            disabled={busy || loading}
            onChange={e => switchStudyTarget(e.target.value)}
            className="h-7 max-w-[190px] px-2.5 rounded-[6px] bg-[var(--p5-bg-2)] border border-[var(--p5-hairline)] text-[12px] text-[var(--p5-fg-2)] hover:text-[var(--p5-fg)] outline-none focus:border-[var(--p5-cyan)] cursor-pointer transition-colors"
          >
            <option value="legacy">四区域地面试算样本</option>
            {studiesList.map(item => (
              <option key={`${item.workspace}:${item.id}`} value={`confirmed:${item.workspace}:${item.id}`}>
                {item.name} · v{item.revision}
              </option>
            ))}
          </select>

          <button
            type="button"
            title="从已确认工作台新建试算"
            disabled={busy || loading}
            onClick={() => void openCreateStudyModal()}
            className="h-7 px-2 rounded-[6px] text-[12px] text-[var(--p5-muted)] hover:text-[var(--p5-fg)] hover:bg-[var(--p5-bg-2)] inline-flex items-center gap-1 cursor-pointer transition-colors"
          >
            <Plus size={13} />
            <span className="hidden xl:inline">新建</span>
          </button>
        </div>

        {/* Center: Clean 3-Tab Chinese Navigation */}
        <nav aria-label="工作区导航" className="flex items-center h-full gap-1">
          {[
            { id: 'plan' as ViewTab, label: '图纸算量', testId: 'v5-tab-plan' },
            { id: 'compare' as ViewTab, label: '横向对比', testId: 'v5-tab-compare', badge: customPoolCards.length > 0 ? `+${customPoolCards.length}` : undefined },
            { id: 'discover' as ViewTab, label: 'AI 搜材', testId: 'v5-tab-discover' },
          ].map(tab => {
            const active = viewTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                data-testid={tab.testId}
                disabled={tab.id !== 'plan' && (!saved || loading)}
                onClick={() => {
                  if (tab.id === 'compare') setCompareInitDomain('floor');
                  setViewTab(tab.id);
                }}
                className={cn(
                  'relative h-full px-3.5 text-[13px] inline-flex items-center gap-1.5 cursor-pointer transition-colors duration-150 disabled:opacity-35',
                  active ? 'text-[var(--p5-fg)] font-medium' : 'text-[var(--p5-muted)] hover:text-[var(--p5-fg-2)]',
                )}
              >
                <span>{tab.label}</span>
                {tab.id === 'plan' && hasDraft && <span className="w-1.5 h-1.5 rounded-full bg-[var(--p5-cyan)]" title="有未保存修改" />}
                {tab.badge && <span className="p5-num text-[11px] px-1.5 py-0.2 rounded-[4px] bg-[var(--p5-cyan-soft)] text-[var(--p5-cyan)]">{tab.badge}</span>}
                {active && <span className="absolute inset-x-2 bottom-0 h-[1.5px] bg-[var(--p5-cyan)] shadow-[0_0_8px_rgba(91,227,245,0.6)]" />}
              </button>
            );
          })}
        </nav>

        {/* Right: Quiet Actions */}
        <div className="flex items-center gap-1.5 shrink-0">
          {hasDraft && (
            <button
              type="button"
              onClick={cancel}
              disabled={busy || loading || !!uncertain}
              className="h-7 px-2.5 rounded-[6px] text-[12px] text-[var(--p5-fg-2)] hover:text-[var(--p5-fg)] hover:bg-[var(--p5-bg-2)] inline-flex items-center gap-1 cursor-pointer transition-colors"
            >
              <Undo2 size={12} />撤销
            </button>
          )}
          <button
            type="button"
            onClick={reopen}
            disabled={busy || loading}
            title="重新加载"
            className="h-7 w-7 rounded-[6px] grid place-items-center text-[var(--p5-muted)] hover:text-[var(--p5-fg)] hover:bg-[var(--p5-bg-2)] cursor-pointer transition-colors"
          >
            <RefreshCw size={13} />
          </button>
          <button
            type="button"
            onClick={() => void exportSchedule()}
            disabled={!canExport}
            title="导出 CSV 清单"
            className="h-7 px-2.5 rounded-[6px] text-[12px] text-[var(--p5-fg-2)] hover:text-[var(--p5-fg)] hover:bg-[var(--p5-bg-2)] disabled:opacity-35 inline-flex items-center gap-1 cursor-pointer transition-colors"
          >
            <Download size={12} />
            <span className="hidden lg:inline">导出</span>
          </button>
          <button
            type="button"
            onClick={() => void save()}
            disabled={!canSave}
            className={cn(
              'h-7 px-3 text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition-all disabled:opacity-35',
              canSave
                ? 'p5-brand-cut bg-[var(--p5-cyan)] text-[#081218] hover:brightness-105'
                : 'rounded-[6px] bg-[var(--p5-bg-2)] text-[var(--p5-fg-2)] border border-[var(--p5-hairline)]',
            )}
          >
            <Save size={12} />保存
          </button>
          <button
            type="button"
            onClick={() => setCmdOpen(true)}
            title="命令面板 (Ctrl+K)"
            className="h-7 px-2 rounded-[6px] bg-[var(--p5-bg-2)] border border-[var(--p5-hairline)] text-[var(--p5-muted)] hover:text-[var(--p5-fg)] p5-num text-[11px] inline-flex items-center gap-1 cursor-pointer transition-colors"
          >
            <Command size={11} />K
          </button>
        </div>
      </header>

      {/* ── MAIN WORKSPACE BODY ── */}
      {!saved || !draft ? (
        <main className="flex-1 flex flex-col items-center justify-center gap-3 p-8 text-center bg-[var(--p5-bg-0)]">
          <FileText size={30} className="text-[var(--p5-cyan)]" />
          <h2 className="text-[20px] font-medium text-[var(--p5-fg)]">
            {loading ? '正在加载本地试算…' : error ? '本地服务连接异常' : '初始化四区域材料试算'}
          </h2>
          {!loading && !error && !uncertain && target.kind === 'legacy' && (
            <button type="button" disabled={busy || !available} onClick={() => void create()} className="p5-brand-cut h-9 px-5 bg-[var(--p5-cyan)] text-[#081218] text-[13px] font-medium inline-flex items-center gap-1.5 cursor-pointer">
              {busy ? '正在建立…' : '打开固定样本'}<ChevronRight size={14} />
            </button>
          )}
        </main>
      ) : viewTab === 'compare' ? (
        <PrecisionCompareView
          studyName={isConfirmedStudy ? (saved.study.name ?? '确认试算') : '四区域地面材料试算'}
          studyRevision={saved.study.revision}
          zoneName={zone?.name ?? '当前区域'}
          zonePolygon={wallPolygonsByZone[selectedId]}
          activeWallColor={getWallMaterial(selectedWall.materialId).color}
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
          studyFloorCards={studyFloorCompareCards}
          customPoolCards={customPoolCards}
          isConfirmedStudy={isConfirmedStudy}
          onAdoptFloor={card => {
            if (!card.applyToken) return;
            setScheme('replacement');
            if (draft.assignments[selectedId] !== card.applyToken) {
              change({ ...draft, assignments: { ...draft.assignments, [selectedId]: card.applyToken } });
              pushLog(`已采纳地面材料：${card.name}（${zone?.name.split(' · ')[0]}）`);
            }
          }}
          onAdoptWall={wallId => {
            updateSelectedWall({ enabled: true, materialId: wallId });
            pushLog(`已采纳墙面材料：${getWallMaterial(wallId).name}`);
          }}
          onOpenDiscover={() => setViewTab('discover')}
          onBackToPlan={() => setViewTab('plan')}
        />
      ) : viewTab === 'discover' ? (
        <PrecisionDiscoveryView
          zoneName={zone?.name ?? '当前区域'}
          baselineName={material?.name ?? '浅灰哑光砖'}
          baselinePrice={quote?.unit_price ? Number(quote.unit_price) : null}
          customPool={customPoolCards}
          onAddMaterialToPool={addMaterialToPool}
        />
      ) : (
        <main className="flex-1 min-h-0 flex flex-col overflow-hidden" aria-busy={loading}>
          <div className="flex-1 min-h-0 flex overflow-hidden">
            {/* ── LEFT REGIONS PANEL (216px · Tier-1 Gunmetal) ── */}
            <aside aria-label="空间区域" className="w-[216px] shrink-0 border-r border-[var(--p5-hairline)] bg-[var(--p5-bg-1)] flex flex-col min-h-0">
              <div className="h-[38px] px-3.5 border-b border-[var(--p5-hairline)] flex items-center justify-between">
                <span className="text-[12px] font-medium text-[var(--p5-fg-2)]">空间区域</span>
                <span className="text-[13px] text-[var(--p5-fg)]">
                  <span ref={totalAreaRef} className="p5-hero-num">{displayArea}</span>
                  <span className="p5-num text-[11px] text-[var(--p5-muted)] ml-1">m²</span>
                </span>
              </div>

              <div className="flex-1 min-h-0 overflow-auto p-2.5 flex flex-col gap-2">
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
                        'group w-full text-left rounded-[8px] px-3 py-2.5 flex items-start gap-2.5 cursor-pointer transition-all duration-150',
                        isSel
                          ? 'p5-selected bg-[var(--p5-bg-2)]'
                          : 'bg-[var(--p5-bg-2)]/50 hover:bg-[var(--p5-bg-2)]',
                      )}
                    >
                      <span className="w-3.5 h-3.5 rounded-[4px] border border-white/15 mt-0.5 shrink-0" style={{ background: swatchHex }} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="text-[13px] font-medium text-[var(--p5-fg)] truncate">
                            {z.name.split(' · ')[0]}
                          </span>
                          {/* Code hidden by default; revealed on hover */}
                          <span className="p5-num text-[11px] text-[var(--p5-muted)] opacity-0 group-hover:opacity-100 transition-opacity duration-150 shrink-0">
                            {String(i + 1).padStart(2, '0')}
                          </span>
                        </div>

                        <div className="flex items-baseline justify-between gap-1 mt-1">
                          <span ref={el => { zoneAreaRefs.current[z.id] = el; }} className="p5-num text-[12px] text-[var(--p5-fg-2)]">
                            {`${quantity(measure.quantity)} m²`}
                          </span>
                          <span className="text-[11px] text-[var(--p5-muted)] truncate">{m?.name}</span>
                        </div>

                        {(sp?.enabled || wMat) && (
                          <div className="flex items-center gap-1.5 mt-1.5 text-[11px]">
                            {sp?.enabled && <span className="px-1.5 py-0.2 rounded-[4px] bg-[var(--p5-cyan-soft)] text-[var(--p5-cyan)]">拼材</span>}
                            {wMat && (
                              <span className="p5-num text-[var(--p5-muted)] opacity-0 group-hover:opacity-100 transition-opacity duration-150">
                                {wMat.code}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </aside>

            {/* ── CENTER DRAFTING VIEWPORT (Quiet Dot Matrix + Calibration-Only Beam) ── */}
            <section aria-label="图纸视口" className="p5-dot-mat p5-drawing-host flex-1 min-w-0 relative flex flex-col overflow-hidden">
              {/* Single-pass 1px cyan calibration beam ONLY during 300ms Decimal alignment */}
              {pending && <div key={calibrateTick} className="p5-calibrate-beam" aria-hidden="true" />}

              {/* Scheme switcher nested cleanly at left of the 38px CAD toolbar */}
              <div className="absolute top-[6px] left-2.5 z-20 inline-flex rounded-[6px] bg-[var(--p5-bg-0)] border border-[var(--p5-hairline)] p-0.5">
                <button
                  type="button"
                  aria-pressed={scheme === 'baseline'}
                  onClick={() => setScheme('baseline')}
                  className={cn(
                    'h-6 px-2 rounded-[4px] text-[11px] transition-colors cursor-pointer whitespace-nowrap',
                    scheme === 'baseline' ? 'bg-[var(--p5-bg-2)] text-[var(--p5-fg)] font-medium' : 'text-[var(--p5-muted)] hover:text-[var(--p5-fg-2)]',
                  )}
                >
                  基准方案
                </button>
                <button
                  type="button"
                  aria-pressed={scheme === 'replacement'}
                  onClick={() => setScheme('replacement')}
                  className={cn(
                    'h-6 px-2 rounded-[4px] text-[11px] transition-colors cursor-pointer whitespace-nowrap',
                    scheme === 'replacement' ? 'bg-[var(--p5-cyan-soft)] text-[var(--p5-cyan)] font-medium' : 'text-[var(--p5-muted)] hover:text-[var(--p5-fg-2)]',
                  )}
                >
                  替换方案
                </button>
              </div>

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
                  onGeometryNotice={msg => { setNotice(msg); pushLog(msg); }}
                />
              </div>
            </section>

            {/* ── RIGHT ACTION INSPECTOR (332px · Tier-1 Gunmetal) ── */}
            <aside aria-label="属性检视器" className="w-[332px] shrink-0 border-l border-[var(--p5-hairline)] bg-[var(--p5-bg-1)] flex flex-col min-h-0 overflow-hidden">
              <div className="h-[38px] px-4 border-b border-[var(--p5-hairline)] flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <h2 className="text-[15px] font-medium text-[var(--p5-fg)] truncate">{zone?.name.split(' · ')[0]}</h2>
                  <span className="text-[11px] text-[var(--p5-muted)] shrink-0">
                    {scheme === 'baseline' ? '基准只读' : '替换编辑'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => { setCompareInitDomain('floor'); setViewTab('compare'); }}
                  className="text-[12px] text-[var(--p5-cyan)] hover:underline cursor-pointer shrink-0"
                >
                  3D 对比
                </button>
              </div>

              {/* Actionable Area Editor */}
              <div className="p-3.5 border-b border-[var(--p5-hairline)] space-y-2 shrink-0">
                <div className="flex items-center gap-2">
                  <div className="relative flex-1">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-[11px] text-[var(--p5-muted)] pointer-events-none">净面积</span>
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
                      className="p5-num w-full h-8 pl-14 pr-8 rounded-[6px] border border-[var(--p5-hairline-strong)] bg-[var(--p5-bg-0)] text-[13px] text-right text-[var(--p5-fg)] outline-none focus:border-[var(--p5-cyan)] transition-colors"
                    />
                    <span className="p5-num absolute right-2.5 top-1/2 -translate-y-1/2 text-[11px] text-[var(--p5-muted)]">m²</span>
                  </div>
                  <button
                    type="button"
                    onClick={confirmArea}
                    disabled={busy || loading || !!uncertain}
                    className="p5-brand-cut h-8 px-3.5 bg-[var(--p5-cyan)] text-[#081218] text-[12px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-40 hover:brightness-105 shrink-0"
                  >
                    <Check size={13} strokeWidth={2.4} />确认
                  </button>
                </div>

                <div className="flex items-center justify-between text-[11px] text-[var(--p5-muted)]">
                  <span className="inline-flex items-center gap-1">
                    <Lock size={10} className="text-[var(--p5-cyan)]" />
                    墙界 <span className="p5-num text-[var(--p5-fg-2)]">{selectedRoomWallAreaM2.toFixed(2)} m²</span>
                  </span>
                  <span className="p5-num text-[12px] text-[var(--p5-fg-2)]">
                    {quote ? `¥${quote.unit_price}/m²` : '单价待补'}
                  </span>
                </div>

                {areaDirty && (
                  <div className="space-y-1.5 pt-1.5 border-t border-[var(--p5-hairline)]">
                    <input value={note} placeholder="填写复尺依据（必填）" onChange={e => setNote(e.target.value)} className="w-full h-7 px-2.5 rounded-[5px] border border-[var(--p5-hairline-strong)] bg-[var(--p5-bg-0)] text-[12px] text-[var(--p5-fg)] outline-none focus:border-[var(--p5-cyan)]" />
                    <button type="button" onClick={() => { setArea(measurement?.quantity ?? ''); setNote(measurement?.note ?? ''); setFormError(''); }} className="text-[11px] text-[var(--p5-muted)] hover:text-[var(--p5-fg)] underline cursor-pointer">取消面积编辑</button>
                  </div>
                )}
                {formError && <p role="alert" className="text-[11px] text-[var(--p5-crimson)]">{formError}</p>}
              </div>

              {/* Clean 3-Tab Switcher (No numeric prefix clutter) */}
              <div className="grid grid-cols-3 border-b border-[var(--p5-hairline)] text-[12px] shrink-0">
                {[
                  { id: 'materials' as InspectorTab, label: '选材' },
                  { id: 'geometry' as InspectorTab, label: '几何拼接' },
                  { id: 'walls' as InspectorTab, label: '墙面节点' },
                ].map(t => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setInspectorTab(t.id)}
                    className={cn(
                      'relative py-2.5 text-center transition-colors cursor-pointer',
                      inspectorTab === t.id
                        ? 'text-[var(--p5-fg)] font-medium'
                        : 'text-[var(--p5-muted)] hover:text-[var(--p5-fg-2)]',
                    )}
                  >
                    {t.label}
                    {inspectorTab === t.id && <span className="absolute inset-x-4 bottom-0 h-[1.5px] bg-[var(--p5-cyan)]" />}
                  </button>
                ))}
              </div>

              {/* Inspector Body */}
              <div className="flex-1 min-h-0 overflow-auto p-3.5 space-y-3">
                {inspectorTab === 'materials' && (
                  <>
                    <div className="flex items-center gap-2">
                      <div className="relative flex-1">
                        <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--p5-muted)]" />
                        <input
                          value={search}
                          onChange={e => setSearch(e.target.value)}
                          placeholder="搜索材料…"
                          className="w-full h-8 pl-7 pr-2.5 rounded-[6px] border border-[var(--p5-hairline)] bg-[var(--p5-bg-0)] text-[12px] text-[var(--p5-fg)] placeholder:text-[var(--p5-muted)] outline-none focus:border-[var(--p5-cyan)] transition-colors"
                        />
                      </div>
                      {!isConfirmedStudy && (
                        <div className="inline-flex rounded-[6px] bg-[var(--p5-bg-0)] border border-[var(--p5-hairline)] p-0.5 text-[11px]">
                          <button type="button" onClick={() => setMaterialSubTab('floor')} className={cn('px-2 py-1 rounded-[4px] cursor-pointer transition-colors', materialSubTab === 'floor' ? 'bg-[var(--p5-bg-2)] text-[var(--p5-fg)] font-medium' : 'text-[var(--p5-muted)]')}>基准库</button>
                          <button type="button" onClick={() => setMaterialSubTab('official')} className={cn('px-2 py-1 rounded-[4px] cursor-pointer transition-colors', materialSubTab === 'official' ? 'bg-[var(--p5-bg-2)] text-[var(--p5-fg)] font-medium' : 'text-[var(--p5-muted)]')}>官方</button>
                        </div>
                      )}
                    </div>

                    {scheme === 'baseline' && (
                      <div className="px-3 py-2 rounded-[6px] bg-[var(--p5-bg-2)] flex items-center justify-between text-[12px]">
                        <span className="text-[var(--p5-fg-2)]">当前为基准方案（只读）</span>
                        <button type="button" onClick={() => setScheme('replacement')} className="text-[var(--p5-cyan)] font-medium hover:underline cursor-pointer">切换替换</button>
                      </div>
                    )}

                    {isConfirmedStudy ? (
                      <div className="grid grid-cols-2 gap-2.5">
                        {filteredSelections.map(sel => {
                          const isPicked = selectedKey === sel.key;
                          return (
                            <button
                              key={sel.key}
                              type="button"
                              disabled={busy || loading || !!uncertain || scheme === 'baseline' || areaDirty || !!zone?.locked}
                              onClick={() => { if (draft.assignments[selectedId] !== sel.key) change({ ...draft, assignments: { ...draft.assignments, [selectedId]: sel.key } }); }}
                              className={cn(
                                'group rounded-[8px] bg-[var(--p5-bg-2)] overflow-hidden text-left cursor-pointer transition-all duration-150 disabled:opacity-45 hover:bg-[var(--p5-bg-3)]',
                                isPicked && 'p5-selected',
                              )}
                            >
                              <div className="relative h-[74px] w-full overflow-hidden" style={{ background: sel.material.color || '#6B859E' }}>
                                {sel.material.image_url && <img src={sel.material.image_url} alt={sel.material.name} className="w-full h-full object-cover" onError={e => { e.currentTarget.hidden = true; }} />}
                                <span className="p5-num absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-[4px] bg-[#0d1016]/80 text-[11px] text-[var(--p5-fg-2)] opacity-0 group-hover:opacity-100 transition-opacity duration-150">
                                  {sel.material.sku || '快照'}
                                </span>
                                {isPicked && (
                                  <span className="absolute top-1.5 right-1.5 w-4 h-4 rounded-full bg-[var(--p5-cyan)] text-[#081218] grid place-items-center">
                                    <Check size={10} strokeWidth={3} />
                                  </span>
                                )}
                              </div>
                              <div className="px-2.5 py-2 flex items-baseline justify-between gap-1.5">
                                <span className="text-[12px] text-[var(--p5-fg)] truncate">{sel.material.name}</span>
                                <span className="p5-num text-[12px] text-[var(--p5-fg)] shrink-0">{sel.quote ? `¥${sel.quote.unit_price}` : '待补'}</span>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    ) : materialSubTab === 'official' ? (
                      <div className="space-y-3">
                        <PocCatalog search={search} onInspect={setInspected} selected={inspected?.row.id} />
                        {inspected && <CatalogDetails value={inspected} disabled={busy || loading || !!uncertain || scheme === 'baseline' || areaDirty} onApply={token => change({ ...draft, assignments: { ...draft.assignments, [selectedId]: token } })} />}
                      </div>
                    ) : (
                      <div className="grid grid-cols-2 gap-2.5">
                        {candidates.map(m => {
                          const q = source!.quotes.find(item => item.material_id === m.id);
                          const isPicked = material?.id === m.id;
                          return (
                            <button
                              key={m.id}
                              type="button"
                              disabled={busy || loading || !!uncertain || scheme === 'baseline' || areaDirty}
                              aria-pressed={isPicked}
                              onClick={() => { if (draft.assignments[selectedId] !== m.id) change({ ...draft, assignments: { ...draft.assignments, [selectedId]: m.id } }); }}
                              className={cn(
                                'group rounded-[8px] bg-[var(--p5-bg-2)] overflow-hidden text-left cursor-pointer transition-all duration-150 disabled:opacity-45 hover:bg-[var(--p5-bg-3)]',
                                isPicked && 'p5-selected',
                              )}
                            >
                              {/* Clean full-bleed swatch hero */}
                              <div className="relative h-[74px] w-full overflow-hidden" style={{ background: AUTHENTIC_TILE_COLORS[m.id] ?? m.color }}>
                                {m.image_url && <img src={m.image_url} alt={m.name} className="w-full h-full object-cover" onError={e => { e.currentTarget.hidden = true; }} />}
                                {/* SKU hidden by default, shown on hover */}
                                <span className="p5-num absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-[4px] bg-[#0d1016]/80 text-[11px] text-[var(--p5-fg-2)] opacity-0 group-hover:opacity-100 transition-opacity duration-150">
                                  {m.sku}
                                </span>
                                {isPicked && (
                                  <span className="absolute top-1.5 right-1.5 w-4 h-4 rounded-full bg-[var(--p5-cyan)] text-[#081218] grid place-items-center shadow">
                                    <Check size={10} strokeWidth={3} />
                                  </span>
                                )}
                              </div>
                              {/* Neutral crisp white name + price cleanly BELOW swatch */}
                              <div className="px-2.5 py-2 flex items-baseline justify-between gap-1.5">
                                <span className="text-[12px] text-[var(--p5-fg)] truncate">{m.name}</span>
                                <span className="p5-num text-[12px] text-[var(--p5-fg)] shrink-0">{q ? `¥${q.unit_price}` : '待补'}</span>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </>
                )}

                {inspectorTab === 'geometry' && (
                  <>
                    {selectedWallPoly && !selectedSplice.enabled && (() => {
                      const activePts = (pointsByZone[selectedId] ?? selectedWallPoly) as Point2D[];
                      const edgeLengths = polygonEdgeLengthsM(activePts, activeScaleFactor);
                      return (
                        <section className="rounded-[8px] bg-[var(--p5-bg-2)]/70 border border-[var(--p5-hairline)] p-3 space-y-2.5">
                          <div className="flex items-center justify-between">
                            <span className="text-[12px] font-medium text-[var(--p5-fg)] flex items-center gap-1.5">
                              <Ruler size={12} className="text-[var(--p5-cyan)]" />边长微调
                              <span className="p5-num text-[11px] text-[var(--p5-muted)]">({edgeLengths.length}点)</span>
                            </span>
                            <button
                              type="button"
                              disabled={busy || loading || !!uncertain || edgeLengths.length >= 30}
                              onClick={() => {
                                let longestIdx = 0;
                                for (let i = 1; i < edgeLengths.length; i++) if (edgeLengths[i] > edgeLengths[longestIdx]) longestIdx = i;
                                const nextPts = insertPolygonVertex(activePts, longestIdx);
                                handleLiveGeometryCommit({ kind: 'vertex', zoneId: selectedId, points: nextPts, areaM2: polygonAreaM2(nextPts, activeScaleFactor), scaleFactor: activeScaleFactor, clampedToWall: false });
                              }}
                              className="px-2 py-0.5 rounded-[5px] bg-[var(--p5-cyan-soft)] text-[var(--p5-cyan)] text-[11px] cursor-pointer hover:brightness-110"
                            >
                              + 控制点
                            </button>
                          </div>
                          <div className="grid grid-cols-2 gap-2">
                            {edgeLengths.map((lenM, idx) => (
                              <label key={`${selectedId}-${idx}-${lenM.toFixed(3)}`} className="flex items-center gap-1.5 px-2.5 h-8 rounded-[6px] border border-[var(--p5-hairline)] bg-[var(--p5-bg-0)] p5-num text-[12px]">
                                <span className="text-[11px] text-[var(--p5-muted)] w-5">L{idx + 1}</span>
                                <input
                                  defaultValue={lenM.toFixed(2)}
                                  onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                                  onBlur={e => {
                                    const val = Number(e.currentTarget.value.trim());
                                    if (!Number.isFinite(val) || val <= 0.05 || Math.abs(val - lenM) < 0.005) { e.currentTarget.value = lenM.toFixed(2); return; }
                                    const res = resizePolygonEdge(activePts, selectedWallPoly, idx, val, activeScaleFactor);
                                    handleLiveGeometryCommit({ kind: 'vertex', zoneId: selectedId, points: res.points, areaM2: polygonAreaM2(res.points, activeScaleFactor), scaleFactor: activeScaleFactor, clampedToWall: res.clampedToWall });
                                  }}
                                  className="w-full bg-transparent text-right text-[var(--p5-fg)] outline-none"
                                />
                                <span className="text-[11px] text-[var(--p5-muted)]">m</span>
                              </label>
                            ))}
                          </div>
                        </section>
                      );
                    })()}

                    <section className="rounded-[8px] bg-[var(--p5-bg-2)]/70 border border-[var(--p5-hairline)] p-3 space-y-2.5">
                      <div className="flex items-center justify-between">
                        <span className="text-[12px] font-medium text-[var(--p5-fg)] flex items-center gap-1.5">
                          <Scissors size={12} className="text-[var(--p5-cyan)]" />双材分区拼接
                        </span>
                        <button
                          type="button"
                          onClick={() => updateSelectedSplice({ enabled: !selectedSplice.enabled })}
                          className={cn(
                            'px-2.5 py-0.5 rounded-[5px] text-[11px] cursor-pointer transition-colors',
                            selectedSplice.enabled ? 'bg-[var(--p5-cyan-soft)] text-[var(--p5-cyan)] font-medium' : 'bg-[var(--p5-bg-1)] text-[var(--p5-muted)] hover:text-[var(--p5-fg)]',
                          )}
                        >
                          {selectedSplice.enabled ? '已开启' : '开启拼接'}
                        </button>
                      </div>
                      {selectedSplice.enabled ? (
                        <div className="space-y-2 text-[12px]">
                          <div className="grid grid-cols-2 gap-1.5">
                            <button type="button" onClick={() => updateSelectedSplice({ axis: 'x' })} className={cn('h-7 rounded-[5px] border cursor-pointer', selectedSplice.axis === 'x' ? 'bg-[var(--p5-cyan-soft)] text-[var(--p5-cyan)] border-[var(--p5-cyan)]/40' : 'bg-[var(--p5-bg-0)] border-[var(--p5-hairline)] text-[var(--p5-fg-2)]')}>纵向切分</button>
                            <button type="button" onClick={() => updateSelectedSplice({ axis: 'y' })} className={cn('h-7 rounded-[5px] border cursor-pointer', selectedSplice.axis === 'y' ? 'bg-[var(--p5-cyan-soft)] text-[var(--p5-cyan)] border-[var(--p5-cyan)]/40' : 'bg-[var(--p5-bg-0)] border-[var(--p5-hairline)] text-[var(--p5-fg-2)]')}>横向切分</button>
                          </div>
                          <select value={selectedSplice.secondaryMaterialId} onChange={e => updateSelectedSplice({ secondaryMaterialId: e.target.value })} className="w-full h-8 px-2.5 rounded-[6px] border border-[var(--p5-hairline)] bg-[var(--p5-bg-0)] text-[var(--p5-fg)]">
                            {floorCandidates.map(c => <option key={c.id} value={c.id}>{c.name} ({c.unitPrice != null ? `¥${c.unitPrice}` : '待补'})</option>)}
                          </select>
                          <div className="flex items-center gap-2.5 p-2 rounded-[6px] bg-[var(--p5-bg-0)] border border-[var(--p5-hairline)]">
                            <DetailDiagram svgKey={selectedSpliceDetail.svgKey} compact />
                            <div className="min-w-0">
                              <div className="text-[12px] text-[var(--p5-fg)] truncate">{selectedSpliceDetail.name}</div>
                              <div className="p5-num text-[11px] text-[var(--p5-muted)]">¥{selectedSpliceDetail.unitPrice}/m</div>
                            </div>
                          </div>
                        </div>
                      ) : <p className="text-[12px] text-[var(--p5-muted)] leading-relaxed">开启后可在墙体边界内切分双材质，并直接拖动分割线实时重算。</p>}
                    </section>
                  </>
                )}

                {inspectorTab === 'walls' && (
                  <div className="space-y-3">
                    <section className="rounded-[8px] bg-[var(--p5-bg-2)]/70 border border-[var(--p5-hairline)] p-3 space-y-2.5">
                      <div className="flex items-center justify-between">
                        <span className="text-[12px] font-medium text-[var(--p5-fg)] flex items-center gap-1.5">
                          <PaintBucket size={12} className="text-[var(--p5-cyan)]" />墙面饰面
                        </span>
                        <button type="button" onClick={() => applyWallMaterialToAll(selectedWall.materialId)} className="px-2 py-0.5 rounded-[5px] bg-[var(--p5-cyan-soft)] text-[var(--p5-cyan)] text-[11px] cursor-pointer">
                          同步全空间
                        </button>
                      </div>
                      <div className="space-y-1.5">
                        {filteredWalls.map(w => {
                          const isPicked = selectedWall.enabled && selectedWall.materialId === w.id;
                          return (
                            <button
                              key={w.id}
                              type="button"
                              onClick={() => updateSelectedWall({ enabled: w.id !== 'wall-none', materialId: w.id })}
                              className={cn(
                                'group w-full text-left p-2 rounded-[6px] flex items-center gap-2.5 cursor-pointer transition-all',
                                isPicked ? 'p5-selected bg-[var(--p5-bg-2)]' : 'bg-[var(--p5-bg-1)] hover:bg-[var(--p5-bg-2)]',
                              )}
                            >
                              <span className="w-6 h-6 rounded-[4px] border border-white/15 shrink-0" style={{ background: w.color }} />
                              <div className="min-w-0 flex-1">
                                <div className="text-[12px] text-[var(--p5-fg)] truncate">{w.name}</div>
                                <div className="text-[11px] text-[var(--p5-muted)] truncate">{w.spec}</div>
                              </div>
                              <span className="p5-num text-[12px] text-[var(--p5-fg-2)] shrink-0">{w.unitPrice != null ? `¥${w.unitPrice}` : '不计'}</span>
                            </button>
                          );
                        })}
                      </div>
                      {selectedWall.enabled && selectedWall.materialId !== 'wall-none' && (
                        <div className="grid grid-cols-2 gap-2.5 pt-2 border-t border-[var(--p5-hairline)] text-[11px] text-[var(--p5-fg-2)]">
                          <label className="space-y-1">
                            <span>层高 <span className="p5-num text-[var(--p5-fg)]">{selectedWall.heightM.toFixed(2)}m</span></span>
                            <input type="range" min="2.2" max="4.5" step="0.05" value={selectedWall.heightM} onChange={e => updateSelectedWall({ heightM: Number(e.target.value) })} className="w-full accent-[#5be3f5]" />
                          </label>
                          <label className="space-y-1">
                            <span>扣洞口 m²</span>
                            <input type="number" min="0" max="50" step="0.5" value={selectedWall.openingDeductionM2} onChange={e => updateSelectedWall({ openingDeductionM2: Math.max(0, Number(e.target.value) || 0) })} className="p5-num w-full h-7 px-2 rounded-[5px] border border-[var(--p5-hairline)] bg-[var(--p5-bg-0)] text-[var(--p5-fg)]" />
                          </label>
                        </div>
                      )}
                    </section>

                    <section className="space-y-1.5">
                      <div className="text-[12px] font-medium text-[var(--p5-fg-2)] flex items-center gap-1.5">
                        <Wrench size={12} className="text-[var(--p5-cyan)]" />节点大样库
                      </div>
                      {filteredDetails.map(d => (
                        <div key={d.id} className="rounded-[6px] bg-[var(--p5-bg-2)]/70 border border-[var(--p5-hairline)] p-2 flex items-center gap-2.5">
                          <DetailDiagram svgKey={d.svgKey} compact />
                          <div className="min-w-0 flex-1">
                            <div className="p5-num text-[11px] text-[var(--p5-muted)]">{d.code} · ¥{d.unitPrice}/m</div>
                            <div className="text-[12px] text-[var(--p5-fg)] truncate">{d.name}</div>
                          </div>
                        </div>
                      ))}
                    </section>
                  </div>
                )}
              </div>
            </aside>
          </div>

          {/* ── FULL-WIDTH BOTTOM PRECISION COST CONSOLE (108px · Tier-1 Gunmetal) ── */}
          <section
            aria-label="实时造价控制台"
            className="h-[108px] shrink-0 bg-[var(--p5-bg-1)] border-t border-[var(--p5-hairline)] flex flex-col overflow-hidden relative"
          >
            {/* Quiet 2px crimson top accent rule shown ONLY when overbudget */}
            <div
              ref={budgetAccentRef}
              className="pointer-events-none absolute top-0 right-0 w-[34%] h-[2px] bg-[var(--p5-crimson)] transition-opacity duration-200"
              style={{ opacity: isOverBudget ? 1 : 0 }}
            />

            {/* Single-line Console Tab Bar */}
            <div className="h-7 shrink-0 px-5 border-b border-[var(--p5-hairline)] flex items-center justify-between gap-4">
              <div className="flex items-center h-full gap-1 text-[12px] shrink-0">
                {[
                  { id: 'cost' as ConsoleTab, label: '实时造价' },
                  { id: 'groups' as ConsoleTab, label: '规格与分项' },
                  { id: 'log' as ConsoleTab, label: '变更记录' },
                ].map(tab => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setConsoleTab(tab.id)}
                    className={cn(
                      'relative h-full px-3 transition-colors cursor-pointer whitespace-nowrap',
                      consoleTab === tab.id ? 'text-[var(--p5-fg)] font-medium' : 'text-[var(--p5-muted)] hover:text-[var(--p5-fg-2)]',
                    )}
                  >
                    {tab.label}
                    {consoleTab === tab.id && <span className="absolute inset-x-2 bottom-0 h-[1.5px] bg-[var(--p5-cyan)]" />}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-3 text-[11px] min-w-0">
                <span ref={boxesReadoutRef} className="p5-num text-[var(--p5-muted)] truncate">
                  {displayBoxes || '整箱向上取整 · 墙面节点同步'}
                </span>
                <span
                  ref={calcStateRef}
                  role="status"
                  className={cn(
                    'p5-num px-2 py-0.5 rounded-[4px] whitespace-nowrap shrink-0',
                    pending
                      ? 'bg-[var(--p5-cyan-soft)] text-[var(--p5-cyan)]'
                      : syncState === 'synced'
                        ? 'bg-[var(--p5-ok-soft)] text-[var(--p5-ok)]'
                        : 'bg-[var(--p5-bg-2)] text-[var(--p5-muted)]',
                  )}
                >
                  {pending ? '校准中…' : syncState === 'synced' ? 'Decimal 已对齐' : '60fps 就绪'}
                </span>
              </div>
            </div>

            {/* Console Tab 1: Live Precision Figures (Hero 32px Light Weight + Signature Volt Flash on Drag) */}
            <div className={cn('flex-1 min-h-0 px-5 grid grid-cols-[minmax(0,0.9fr)_minmax(0,0.9fr)_minmax(0,1fr)_minmax(330px,1.5fr)] gap-5 items-center', consoleTab !== 'cost' && 'hidden')}>
              <div className="min-w-0">
                <div className="text-[11px] text-[var(--p5-muted)]">基准地面</div>
                <strong ref={baselineTotalRef} data-testid="baseline-total" className="block p5-hero-num text-[20px] leading-tight mt-0.5 text-[var(--p5-fg-2)]">
                  {displayBaseline}
                </strong>
                <div className="text-[11px] text-[var(--p5-muted)] truncate mt-0.5">
                  <span ref={differenceLabelRef}>{displayDiffLabel}</span>{' '}
                  <span ref={differenceRef} data-testid="difference" className="p5-num text-[var(--p5-fg-2)]">{displayDiff}</span>
                </div>
              </div>

              <div className="min-w-0 border-l border-[var(--p5-hairline)] pl-5">
                <div className="text-[11px] text-[var(--p5-cyan)]">替换主材（整箱实买）</div>
                <strong ref={replacementTotalRef} data-testid="replacement-total" className="block p5-hero-num text-[20px] leading-tight mt-0.5 text-[var(--p5-fg)]">
                  {displayReplacement}
                </strong>
                <div className="text-[11px] text-[var(--p5-muted)] truncate mt-0.5">墙界锁定 · 后端权威校准</div>
              </div>

              <div className="min-w-0 border-l border-[var(--p5-hairline)] pl-5">
                <div className="text-[11px] text-[var(--p5-muted)]">拼接、墙面与节点</div>
                <strong ref={addonTotalRef} data-testid="spatial-addon-total" className="block p5-hero-num text-[20px] leading-tight mt-0.5 text-[var(--p5-fg-2)]">
                  {displayAddon}
                </strong>
                <span ref={addonSubRef} className="block text-[11px] text-[var(--p5-muted)] truncate mt-0.5 p5-num">
                  {formatAddonSub(spatialComposite)}
                </span>
              </div>

              <div className="min-w-0 border-l border-[var(--p5-hairline)] pl-5 flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <label htmlFor="p5-budget" className="block text-[11px] text-[var(--p5-muted)]">综合总造价</label>
                  <strong
                    ref={grandTotalRef}
                    data-testid="grand-total"
                    className="block p5-hero-num text-[32px] leading-none mt-1 text-[var(--p5-fg)]"
                  >
                    {displayGrand}
                  </strong>
                </div>

                <div className="flex flex-col items-end gap-1.5 shrink-0">
                  <div className="flex items-center gap-1.5 text-[11px]">
                    <span className="text-[var(--p5-muted)]">预算 ¥</span>
                    <input
                      ref={budgetRef}
                      id="p5-budget"
                      aria-label="项目预算"
                      value={budget}
                      inputMode="decimal"
                      disabled={busy || loading || !!uncertain}
                      onChange={e => setBudget(e.target.value)}
                      onBlur={() => { if (budgetDirty) confirmBudget(); }}
                      onKeyDown={e => { if (e.key === 'Enter') confirmBudget(); if (e.key === 'Escape') setBudget(draft.budget ?? ''); }}
                      className="p5-num w-[82px] h-6 px-2 rounded-[5px] border border-[var(--p5-hairline-strong)] bg-[var(--p5-bg-0)] text-[12px] text-[var(--p5-fg)] text-right outline-none focus:border-[var(--p5-cyan)] transition-colors"
                    />
                  </div>
                  <span
                    ref={budgetStatusRef}
                    data-testid="budget-status"
                    className={cn(
                      'p5-num inline-flex items-center px-2 py-0.5 rounded-[5px] text-[11px] border border-[var(--p5-hairline)] bg-[var(--p5-bg-2)] text-[var(--p5-fg-2)] whitespace-nowrap',
                      isOverBudget && 'au-overbudget',
                    )}
                  >
                    {displayBudgetStatus}
                  </span>
                </div>
              </div>
            </div>

            {/* Console Tab 2: Material Spec & Authoritative Decimal Breakdown */}
            <div className={cn('flex-1 min-h-0 overflow-auto px-5 py-2 grid grid-cols-4 gap-3 text-[11px]', consoleTab !== 'groups' && 'hidden')}>
              <div className="rounded-[6px] bg-[var(--p5-bg-2)]/70 p-2 space-y-0.5">
                <div className="text-[var(--p5-cyan)] font-medium">当前主材 · {material?.sku ?? '—'}</div>
                <div className="text-[var(--p5-fg)] truncate">{material?.name ?? '—'} · {material?.spec || '待核对'}</div>
                <div className="p5-num text-[var(--p5-muted)] truncate">包装 {material?.pack_size ? `${material.pack_size}m²/箱` : '待核'} · 损耗 {Number(zone?.waste_rate ?? 0) * 100}%</div>
              </div>
              {current ? (['baseline', 'replacement'] as const).map(key => (
                <div key={key} className="rounded-[6px] bg-[var(--p5-bg-2)]/70 p-2 space-y-0.5">
                  <div className="text-[var(--p5-fg-2)] font-medium">{key === 'baseline' ? '基准采购组' : '替换采购组'}</div>
                  {current[key].computed.estimate.groups.map((g, i) => (
                    <div key={i} className="p5-num text-[var(--p5-fg-2)] truncate">
                      {String(g.net_quantity ?? '—')}→{String(g.purchase_quantity ?? '—')}m² ({String(g.pack_count ?? '—')}箱) = {money(g.amount as string | null)}
                    </div>
                  ))}
                </div>
              )) : <div className="col-span-2 text-[var(--p5-muted)]">等待后端 Decimal 同步…</div>}
              <div className="rounded-[6px] bg-[var(--p5-bg-2)]/70 p-2 space-y-0.5">
                <div className="text-[var(--p5-fg-2)] font-medium">空间附加项</div>
                <div className="p5-num text-[var(--p5-fg-2)]">拼材：{spatialComposite.spliceAreaM2.toFixed(1)}m² = {formatMoneyFast(spatialComposite.spliceFloorCost)}</div>
                <div className="p5-num text-[var(--p5-fg-2)]">墙面：{spatialComposite.wallNetAreaM2.toFixed(1)}m² = {formatMoneyFast(spatialComposite.wallMaterialCost)}</div>
                <div className="p5-num text-[var(--p5-fg-2)]">节点：{(spatialComposite.spliceSeamLengthM + spatialComposite.wallPerimeterNetM).toFixed(1)}m = {formatMoneyFast(spatialComposite.totalDetailCost)}</div>
              </div>
            </div>

            {/* Console Tab 3: Clean Event Log */}
            <div className={cn('flex-1 min-h-0 overflow-auto px-5 py-2 p5-num text-[11px] space-y-0.5 text-[var(--p5-muted)]', consoleTab !== 'log' && 'hidden')}>
              {eventLog.map((line, i) => <div key={i} className={i === 0 ? 'text-[var(--p5-fg-2)]' : ''}>{line}</div>)}
            </div>
          </section>
        </main>
      )}

      {/* ── SLIM 24PX BOTTOM STATUS BAR ── */}
      <footer className="no-print h-6 shrink-0 bg-[var(--p5-bg-0)] text-[var(--p5-muted)] border-t border-[var(--p5-hairline)] px-4 flex items-center justify-between text-[11px] z-20">
        <div className="flex items-center gap-3 min-w-0 truncate">
          {confirmReload ? (
            <span className="flex items-center gap-2 text-[var(--p5-fg)]">
              <span>放弃草稿并重新加载？</span>
              <button type="button" onClick={() => void load()} className="px-1.5 rounded-[4px] bg-[var(--p5-crimson)] text-white cursor-pointer">确认</button>
              <button type="button" onClick={() => setConfirmReload(false)} className="px-1.5 rounded-[4px] bg-[var(--p5-bg-2)] cursor-pointer">取消</button>
            </span>
          ) : error ? (
            <span className="inline-flex items-center gap-1.5 text-[var(--p5-crimson)] truncate">
              <AlertCircle size={11} />{error}
              <button type="button" onClick={retryFailed} className="underline ml-1 cursor-pointer">重试</button>
            </span>
          ) : (
            <span className="truncate">{notice || '拖拽顶点或比例尺时 60fps 实时重算，松手后自动执行 Decimal 校准'}</span>
          )}
        </div>

        <div className="flex items-center gap-4 shrink-0">
          <span className="hidden lg:inline p5-num">
            1U={baseScaleFactor ?? 0.0254}m · v{saved?.study.revision ?? 0} · CNY/m²
          </span>
          <label className="inline-flex items-center gap-1 cursor-pointer hover:text-[var(--p5-fg-2)]">
            <input type="checkbox" checked={reduced} onChange={e => setReduced(e.target.checked)} className="accent-[#5be3f5]" />
            <span>减少动态</span>
          </label>
          <a href="#poc" className="hover:text-[var(--p5-fg)] transition-colors">#poc</a>
          <a href="#desktop" className="hover:text-[var(--p5-fg)] transition-colors">#desktop</a>
        </div>
      </footer>

      {/* ── COMMAND PALETTE (Ctrl+K / ⌘K) ── */}
      <StudioDialog open={cmdOpen} onOpenChange={setCmdOpen}>
        <StudioDialogContent title="命令面板" className="rounded-[10px] bg-[var(--p5-bg-1)] text-[var(--p5-fg)] border-[var(--p5-hairline-strong)] p-0 shadow-2xl">
          <div className="flex items-center gap-2.5 px-4 py-3 border-b border-[var(--p5-hairline)]">
            <Command size={14} className="text-[var(--p5-cyan)]" />
            <input
              autoFocus
              value={cmdQuery}
              onChange={e => setCmdQuery(e.target.value)}
              placeholder="搜索视图、空间区域或操作…"
              className="flex-1 bg-transparent text-[13px] text-[var(--p5-fg)] placeholder:text-[var(--p5-muted)] outline-none"
            />
            <span className="p5-num text-[11px] px-1.5 py-0.5 rounded-[4px] bg-[var(--p5-bg-2)] text-[var(--p5-muted)]">ESC</span>
          </div>
          <div className="max-h-72 overflow-auto p-1.5 space-y-0.5">
            {cmdActions.map(act => (
              <button
                key={act.id}
                type="button"
                onClick={() => { act.run(); setCmdOpen(false); setCmdQuery(''); }}
                className="w-full px-3 py-2 rounded-[6px] text-left hover:bg-[var(--p5-bg-2)] flex items-center justify-between gap-2 text-[12px] cursor-pointer transition-colors"
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <span className="px-1.5 py-0.5 rounded-[4px] bg-[var(--p5-bg-2)] text-[var(--p5-muted)] text-[11px] shrink-0">{act.group}</span>
                  <span className="truncate text-[var(--p5-fg)]">{act.label}</span>
                </span>
                {act.shortcut && <span className="p5-num text-[11px] text-[var(--p5-muted)] shrink-0">{act.shortcut}</span>}
              </button>
            ))}
          </div>
        </StudioDialogContent>
      </StudioDialog>

      {/* ── CONFIRMED STUDY MODAL ── */}
      <StudioDialog open={createModalOpen} onOpenChange={setCreateModalOpen}>
        <StudioDialogContent title="新建确认试算" className="rounded-[10px] bg-[var(--p5-bg-1)] text-[var(--p5-fg)] border-[var(--p5-hairline-strong)] shadow-2xl">
          <div className="px-5 py-3.5 border-b border-[var(--p5-hairline)] flex items-center justify-between">
            <h2 className="text-[15px] font-medium">新建确认试算</h2>
            <button type="button" onClick={() => setCreateModalOpen(false)} className="text-[var(--p5-muted)] hover:text-[var(--p5-fg)] cursor-pointer"><X size={15} /></button>
          </div>
          <div className="p-5 space-y-3.5 text-[12px]">
            <div className="grid grid-cols-2 gap-3">
              <label className="space-y-1">
                <span className="text-[11px] text-[var(--p5-muted)]">工作区</span>
                <select value={createWorkspace} onChange={e => { const ws = e.target.value as Workspace; setCreateWorkspace(ws); void loadWorkbenchesForModal(ws); }} className="w-full h-8 px-2.5 rounded-[6px] bg-[var(--p5-bg-0)] border border-[var(--p5-hairline-strong)] text-[var(--p5-fg)]">
                  <option value="local">local</option>
                  <option value="demo">demo</option>
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-[11px] text-[var(--p5-muted)]">来源工作台</span>
                <select value={selectedWbId} onChange={e => setSelectedWbId(e.target.value)} className="w-full h-8 px-2.5 rounded-[6px] bg-[var(--p5-bg-0)] border border-[var(--p5-hairline-strong)] text-[var(--p5-fg)]">
                  {workbenches.map(wb => <option key={wb.id} value={wb.id}>{wb.name} (v{wb.revision})</option>)}
                </select>
              </label>
            </div>
            <label className="block space-y-1">
              <span className="text-[11px] text-[var(--p5-muted)]">试算名称</span>
              <input value={createName} onChange={e => setCreateName(e.target.value)} className="w-full h-8 px-2.5 rounded-[6px] bg-[var(--p5-bg-0)] border border-[var(--p5-hairline-strong)] text-[var(--p5-fg)] outline-none focus:border-[var(--p5-cyan)]" />
            </label>
            {createError && <p className="text-[var(--p5-crimson)]">{createError}</p>}
          </div>
          <div className="px-5 py-3.5 border-t border-[var(--p5-hairline)] flex justify-end gap-2 text-[12px]">
            <button type="button" onClick={() => setCreateModalOpen(false)} className="h-8 px-3.5 rounded-[6px] bg-[var(--p5-bg-2)] text-[var(--p5-fg-2)] cursor-pointer hover:text-[var(--p5-fg)]">取消</button>
            <button type="button" disabled={createLoading || !modalEligibleZones.length || !modalFloorMaterials.length} onClick={() => void submitCreateConfirmedStudy()} className="p5-brand-cut h-8 px-4 bg-[var(--p5-cyan)] text-[#081218] font-medium cursor-pointer disabled:opacity-40 hover:brightness-105">
              {createLoading ? '创建中…' : '创建并进入'}
            </button>
          </div>
        </StudioDialogContent>
      </StudioDialog>
    </div>
  );
}
