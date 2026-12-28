import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle, ArrowUpRight, Check, ChevronRight, Columns3, Command, Download,
  FileText, Layers, Lock, PaintBucket, PanelBottomClose, PanelBottomOpen,
  PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen, Plus, RefreshCw,
  Ruler, Save, Scissors, Search, Sparkles, Sun, Terminal, Undo2, Wrench, X, Zap, Moon,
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
import {
  StudioDialog,
  StudioDialogContent,
  StudioPopover,
  StudioPopoverContent,
  StudioPopoverTrigger,
} from '@/components/ui/primitives';
import { cn } from '@/lib/utils';
import CyberCompareView, { type CyberChassisId } from './CyberCompareView';
import CyberDiscoveryView from './CyberDiscoveryView';
import '@/auroraFonts.css';
import './cyberDesktop.css';
import './cyberRefined.css';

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
type DocTab = 'plan' | 'compare' | 'discover';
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
    ? '本地服务连接失败。请启动当前地址的本机服务后重试；当前草稿已保留。'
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
  if (spatial.spliceAreaM2 > 0) parts.push(`拼材 ${spatial.spliceFloorCost == null ? '待补' : `¥${Math.round(spatial.spliceFloorCost).toLocaleString('zh-CN')}`}`);
  if (spatial.wallNetAreaM2 > 0) parts.push(`墙面 ${spatial.wallMaterialCost == null ? '待补' : `¥${Math.round(spatial.wallMaterialCost).toLocaleString('zh-CN')}`}`);
  if (spatial.totalDetailCost > 0) parts.push(`节点 ¥${Math.round(spatial.totalDetailCost).toLocaleString('zh-CN')}`);
  return parts.length ? parts.join(' · ') : '未启用拼接与墙面';
}

export default function CyberDesktopApp() {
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

  // Native Desktop Workstation State
  const [chassis, setChassis] = useState<CyberChassisId>(() => {
    try {
      const s = window.localStorage.getItem('aurora_cyber_chassis_v2') as CyberChassisId | null;
      return s === 'ceramic-01' ? 'ceramic-01' : 'gunmetal-02';
    } catch { return 'gunmetal-02'; }
  });
  const toggleChassis = (next: CyberChassisId) => {
    setChassis(next);
    try { window.localStorage.setItem('aurora_cyber_chassis_v2', next); } catch { /* ignore */ }
  };
  const [docTab, setDocTab] = useState<DocTab>('plan');
  const [compareInitDomain, setCompareInitDomain] = useState<'floor' | 'wall'>('floor');
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('materials');
  const [materialSubTab, setMaterialSubTab] = useState<'floor' | 'official'>('floor');
  const [consoleTab, setConsoleTab] = useState<ConsoleTab>('cost');
  const [outlinerOpen, setOutlinerOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [consoleOpen, setConsoleOpen] = useState(true);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdQuery, setCmdQuery] = useState('');
  const [customPoolCards, setCustomPoolCards] = useState<CompareMaterialCard[]>([]);
  const [inspected, setInspected] = useState<InspectedCatalog | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [eventLog, setEventLog] = useState<string[]>(['[BOOT] AURORA CYBER-CAD DESKTOP WORKSTATION READY · 60FPS ENGINE ARMED']);

  const [pointsByZone, setPointsByZone] = useState<Record<string, Point2D[]>>({});
  const [scaleMultiplier, setScaleMultiplier] = useState(1);
  const [roomWalls, setRoomWalls] = useState<Record<string, RoomWallConfig>>({});
  const [roomSplices, setRoomSplices] = useState<Record<string, RoomSpliceConfig>>({});

  const pushLog = useCallback((msg: string) => {
    const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    setEventLog(prev => [`[${t}] ${msg}`, ...prev].slice(0, 40));
  }, []);

  const areaRef = useRef<HTMLInputElement>(null);
  const budgetRef = useRef<HTMLInputElement>(null);
  const operationController = useRef<AbortController | null>(null);
  const previewController = useRef<AbortController | null>(null);
  const previewTimerRef = useRef<number | null>(null);
  const sequence = useRef(0);
  const loadSequence = useRef(0);
  const mutation = useRef(false);

  // 60fps direct DOM refs (always mounted in DOM!)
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
        priceBasis: q ? `模拟含税参考价` : '报价待补 · 不以 ¥0 替代',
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
        const msg = `LOADED REV.${data.study.revision} (${activeTarget.kind === 'confirmed' ? ws : 'DEMO 4-ZONE'}) · WALL-LOCK ACTIVE`;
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
    };
  }, [target.kind, target.kind === 'confirmed' ? target.workspace : 'demo', target.kind === 'confirmed' ? target.studyId : '']);

  useEffect(() => {
    setArea(measurement?.quantity ?? '');
    setNote(measurement?.note ?? '');
    setFormError('');
  }, [selectedId, measurement]);

  // Desktop keyboard shortcuts: Ctrl/Cmd+K (Command Palette) & Ctrl/Cmd+S (Save)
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
            pushLog(`DECIMAL SYNC OK · GRAND ${money(data.replacement.computed.estimate.total)}`);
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

  // 60fps direct DOM painter (ZERO React state updates during drag!)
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
    if (budgetStatusRef.current) {
      const curBudget = lockedConstantsRef.current?.budget;
      if (curBudget == null) {
        budgetStatusRef.current.textContent = '未设预算';
        budgetStatusRef.current.classList.remove('au-overbudget');
      } else if (spatial.grandBudgetGap == null) {
        budgetStatusRef.current.textContent = '费用不完整';
        budgetStatusRef.current.classList.remove('au-overbudget');
      } else {
        budgetStatusRef.current.textContent = `${spatial.grandBudgetGap < 0 ? '超预算 ' : '余量 '}${formatMoneyFast(Math.abs(spatial.grandBudgetGap))}`;
        budgetStatusRef.current.classList.toggle('au-overbudget', spatial.grandBudgetGap < 0);
      }
    }
    if (boxesReadoutRef.current) boxesReadoutRef.current.textContent = formatSpatialFoot(summarizeBoxesFromFast(snap, schemeRef.current), spatial);
    if (calcStateRef.current) calcStateRef.current.textContent = `60 fps · ${snap.computeMs.toFixed(2)}ms`;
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
      nextMeasurements[commit.zoneId] = { quantity: formatted, confirmed: true, note: commit.noteOverride || '墙体边界内实时收缩试算' };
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
      pushLog(`SCALE COMMIT ${commit.scaleMultiplier.toFixed(2)}×`);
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
    setNotice('GEOMETRY RESET · 已复位至原始确认图纸');
    pushLog('GEOMETRY RESET TO CONFIRMED PLAN');
  }, [saved, draft, pushLog]);

  function change(next: Changes) {
    if (pricingKey(next) !== draftPricingKey) { sequence.current++; setPreview(null); setPending(true); setSyncState('syncing'); }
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
      pushLog(`CREATED STUDY ${created.study.name ?? created.study.id}`);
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
      const msg = `SAVED REV.${data.study.revision}`;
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
    setNotice('REVERTED TO SAVED REVISION');
    pushLog('REVERTED DRAFT CHANGES');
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
      link.download = `Aurora-CyberCAD-v${saved.study.revision}.csv`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(href), 5000);
      pushLog(`EXPORTED CSV v${saved.study.revision}`);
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
  const selectedWallMat = getWallMaterial(selectedWall.materialId);
  const selectedWallDetail = getDetailAssembly(selectedWall.detailId);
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
  const displayBudgetStatus = draft?.budget == null ? '未设预算' : rawGrandGap == null ? '费用不完整' : `${rawGrandGap < 0 ? '超预算 ' : '余量 '}${formatMoneyFast(Math.abs(rawGrandGap))}`;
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
    pushLog(`ADDED TO POOL: ${card.name}`);
    if (openCompare) { setCompareInitDomain('floor'); setDocTab('compare'); }
  };

  // Command palette actions
  const cmdActions = useMemo(() => {
    const list: { id: string; group: string; label: string; shortcut?: string; run: () => void }[] = [
      { id: 'tab-plan', group: 'VIEWPORT', label: '切换到 2D 图纸算量视口 (MATERIAL_STUDY.dxf)', run: () => setDocTab('plan') },
      { id: 'tab-compare', group: 'VIEWPORT', label: '切换到 3D GTAO 横向比选矩阵 (SPEC_COMPARE.mat)', run: () => setDocTab('compare') },
      { id: 'tab-discover', group: 'VIEWPORT', label: '打开 AI 自主搜材与光学小样扫描仪', run: () => setDocTab('discover') },
      { id: 'chassis-ceramic', group: 'CHASSIS', label: '切换明亮钛银机壳 (CERAMIC-01)', run: () => toggleChassis('ceramic-01') },
      { id: 'chassis-gunmetal', group: 'CHASSIS', label: '切换冷枪灰机甲机壳 (GUNMETAL-02)', run: () => toggleChassis('gunmetal-02') },
      { id: 'reset-geo', group: 'GEOMETRY', label: '复位全部图纸边界与比例尺至 1.00×', run: handleResetGeometry },
      { id: 'save', group: 'FILE', label: '保存当前版本', shortcut: 'Ctrl+S', run: () => void save() },
      { id: 'old-poc', group: 'SYSTEM', label: '返回旧版界面 (#poc 完整保留)', run: () => { location.hash = '#poc'; } },
    ];
    for (const z of source?.zones ?? []) {
      list.push({ id: `zone-${z.id}`, group: 'SECTOR', label: `聚焦空间区域：${z.name}`, run: () => { setDocTab('plan'); select(z.id); } });
    }
    const q = cmdQuery.trim().toLowerCase();
    return q ? list.filter(a => `${a.group} ${a.label}`.toLowerCase().includes(q)) : list;
  }, [cmdQuery, source, handleResetGeometry]);

  const modalEligibleZones = selectedWbDetail?.board.zones.filter(z => z.surface_type === 'floor' && z.unit === 'm2' && !!z.drawing_id && !!z.region_id && z.quantity != null) ?? [];
  const modalFloorMaterials = selectedWbDetail?.board.materials.filter(m => m.unit === 'm2' && Array.isArray((m as unknown as { uses?: string[] }).uses) && ((m as unknown as { uses?: string[] }).uses ?? []).includes('floor')) ?? [];

  return (
    <div className={cn('cyber-app', reduced && 'reduce-motion')} data-cyber-chassis={chassis}>
      {/* 2px Holographic Cyberpunk Spectrum Top Rail */}
      <div className="cy-spectrum-bar no-print" />

      {/* ── NATIVE DESKTOP TITLEBAR + MENU + DOCUMENT TABS (38px) ─────── */}
      <header className="no-print h-[38px] shrink-0 bg-[var(--cy-titlebar)] text-[var(--cy-titlebar-fg)] border-b border-[var(--cy-cyan)]/25 flex items-center justify-between gap-2 px-2 select-none z-30">
        {/* Left: Native App Brand + Desktop Menus */}
        <div className="flex items-center gap-1.5 min-w-0">
          <div className="flex items-center gap-2 pr-2 border-r border-white/15 shrink-0">
            <span className="w-5 h-5 rounded-[5px] bg-[linear-gradient(135deg,var(--cy-cyan-bright),var(--cy-cyan)_55%,#2b3440)] shadow-[0_0_14px_-4px_var(--cy-accent-glow)]" aria-hidden="true" />
            <span className="hidden lg:inline-flex items-baseline gap-1.5">
              <span className="font-display text-[13.5px] font-semibold tracking-[-0.01em]">Aurora</span>
              <span className="cy-ui text-[12px] text-[var(--cy-titlebar-muted)]">材研</span>
            </span>
          </div>

          {/* Native Desktop Menu Bar Popovers */}
          <div className="hidden xl:flex items-center gap-0.5 text-[12px] cy-ui text-[var(--cy-titlebar-muted)]">
            <StudioPopover>
              <StudioPopoverTrigger asChild>
                <button type="button" className="px-2 py-1 hover:bg-white/10 hover:text-white cursor-pointer">文件</button>
              </StudioPopoverTrigger>
              <StudioPopoverContent align="start" className="w-52 p-1.5 bg-[var(--cy-titlebar)] text-[var(--cy-titlebar-fg)] border-[var(--cy-cyan)]/40 text-xs font-mono">
                <button type="button" onClick={() => void openCreateStudyModal()} className="w-full text-left px-2.5 py-1.5 hover:bg-white/10 cursor-pointer flex justify-between"><span>新建确认试算…</span><span className="opacity-50">NEW</span></button>
                <button type="button" disabled={!canSave} onClick={() => void save()} className="w-full text-left px-2.5 py-1.5 hover:bg-white/10 disabled:opacity-35 cursor-pointer flex justify-between"><span>保存版本</span><span className="opacity-50">⌘S</span></button>
                <button type="button" disabled={!canExport} onClick={() => void exportSchedule()} className="w-full text-left px-2.5 py-1.5 hover:bg-white/10 disabled:opacity-35 cursor-pointer flex justify-between"><span>导出 CSV 清单</span><span className="opacity-50">CSV</span></button>
                <div className="my-1 border-t border-white/10" />
                <a href="#poc" className="block px-2.5 py-1.5 hover:bg-white/10 text-[var(--cy-cyan-bright)]">返回旧版 #poc ↗</a>
                <a href="#workbench" className="block px-2.5 py-1.5 hover:bg-white/10 text-white/75">原工作室 #workbench ↗</a>
              </StudioPopoverContent>
            </StudioPopover>

            <StudioPopover>
              <StudioPopoverTrigger asChild>
                <button type="button" className="px-2 py-1 hover:bg-white/10 hover:text-white cursor-pointer">视图</button>
              </StudioPopoverTrigger>
              <StudioPopoverContent align="start" className="w-52 p-1.5 bg-[var(--cy-titlebar)] text-[var(--cy-titlebar-fg)] border-[var(--cy-cyan)]/40 text-xs font-mono">
                <button type="button" onClick={() => setOutlinerOpen(v => !v)} className="w-full text-left px-2.5 py-1.5 hover:bg-white/10 cursor-pointer">{outlinerOpen ? '✓ ' : ''}区域大纲 Outliner</button>
                <button type="button" onClick={() => setInspectorOpen(v => !v)} className="w-full text-left px-2.5 py-1.5 hover:bg-white/10 cursor-pointer">{inspectorOpen ? '✓ ' : ''}属性面板 Inspector</button>
                <button type="button" onClick={() => setConsoleOpen(v => !v)} className="w-full text-left px-2.5 py-1.5 hover:bg-white/10 cursor-pointer">{consoleOpen ? '✓ ' : ''}底部算量控制台 Console</button>
              </StudioPopoverContent>
            </StudioPopover>
          </div>

          {/* Native Desktop Document Tab Strip */}
          <nav aria-label="文档标签页" className="flex items-center h-[38px] gap-0.5 ml-2 p-0.5">
            <button
              type="button"
              data-testid="desktop-tab-plan"
              onClick={() => setDocTab('plan')}
              className={cn(
                'h-7 px-3 flex items-center gap-1.5 cy-ui text-[12.5px] cursor-pointer whitespace-nowrap',
                docTab === 'plan'
                  ? 'bg-white/10 text-white font-medium shadow-[inset_0_0_0_1px_rgba(255,255,255,0.06)]'
                  : 'text-[var(--cy-titlebar-muted)] hover:bg-white/5 hover:text-white',
              )}
            >
              <span>{isConfirmedStudy ? (saved?.study.name?.slice(0, 12) ?? '图纸算量') : '图纸算量'}</span>
              {hasDraft && <span className="w-1.5 h-1.5 rounded-full bg-[var(--cy-accent)] shadow-[0_0_8px_var(--cy-accent-glow)]" title="未保存修改" />}
            </button>

            <button
              type="button"
              data-testid="desktop-tab-compare"
              disabled={!saved || loading}
              onClick={() => { setCompareInitDomain('floor'); setDocTab('compare'); }}
              className={cn(
                'h-7 px-3 flex items-center gap-1.5 cy-ui text-[12.5px] cursor-pointer whitespace-nowrap disabled:opacity-35',
                docTab === 'compare'
                  ? 'bg-white/10 text-white font-medium shadow-[inset_0_0_0_1px_rgba(255,255,255,0.06)]'
                  : 'text-[var(--cy-titlebar-muted)] hover:bg-white/5 hover:text-white',
              )}
            >
              <span>横向对比</span>
              {customPoolCards.length > 0 && <span className="px-1.5 rounded-full bg-white/12 text-[var(--cy-cyan-bright)] text-[10px] tabular-nums">+{customPoolCards.length}</span>}
            </button>

            <button
              type="button"
              data-testid="desktop-tab-discover"
              disabled={!saved || loading}
              onClick={() => setDocTab('discover')}
              className={cn(
                'h-7 px-3 flex items-center gap-1.5 cy-ui text-[12.5px] cursor-pointer whitespace-nowrap disabled:opacity-35',
                docTab === 'discover'
                  ? 'bg-white/10 text-white font-medium shadow-[inset_0_0_0_1px_rgba(255,255,255,0.06)]'
                  : 'text-[var(--cy-titlebar-muted)] hover:bg-white/5 hover:text-white',
              )}
            >
              <span>AI 搜材</span>
            </button>

            <button
              type="button"
              title="从已确认工作台新建试算"
              disabled={busy || loading}
              onClick={() => void openCreateStudyModal()}
              className="h-7 w-7 grid place-items-center text-[var(--cy-titlebar-muted)] hover:text-white hover:bg-white/10 cursor-pointer"
            >
              <Plus size={13} />
            </button>
          </nav>
        </div>

        {/* Right: Chassis Toggle + Command Palette + Study Selector + Hardware Actions */}
        <div className="flex items-center gap-1.5 shrink-0">
          <select
            aria-label="切换试算来源"
            value={targetToValue(target)}
            disabled={busy || loading}
            onChange={e => switchStudyTarget(e.target.value)}
            className="hidden 2xl:block h-6 max-w-[160px] px-2 bg-white/10 border border-white/15 font-mono text-[10.5px] text-white outline-none"
          >
            <option value="legacy" className="bg-[#161b24]">DEMO · 4-ZONE</option>
            {studiesList.map(item => (
              <option key={`${item.workspace}:${item.id}`} value={`confirmed:${item.workspace}:${item.id}`} className="bg-[#161b24]">
                [{item.workspace}] {item.name} v{item.revision}
              </option>
            ))}
          </select>

          {/* Bright Ceramic vs Mid-Slate Chassis Switch */}
          <div role="group" aria-label="切换机身配色" data-testid="chassis-switcher" className="inline-flex rounded-md border border-white/10 bg-white/5 p-0.5 cy-ui text-[11px]">
            <button
              type="button"
              data-testid="chassis-ceramic-01"
              onClick={() => toggleChassis('ceramic-01')}
              className={cn(
                'px-2 py-0.5 inline-flex items-center gap-1 cursor-pointer transition-colors',
                chassis === 'ceramic-01' ? 'bg-white/15 text-white font-medium' : 'text-white/55 hover:text-white',
              )}
            >
              <Sun size={10} />钛银
            </button>
            <button
              type="button"
              data-testid="chassis-gunmetal-02"
              onClick={() => toggleChassis('gunmetal-02')}
              className={cn(
                'px-2 py-0.5 inline-flex items-center gap-1 cursor-pointer transition-colors',
                chassis === 'gunmetal-02' ? 'bg-white/15 text-white font-medium' : 'text-white/55 hover:text-white',
              )}
            >
              <Moon size={10} />枪灰
            </button>
          </div>

          <button
            type="button"
            data-testid="cmd-palette-trigger"
            onClick={() => setCmdOpen(true)}
            className="h-6 px-2 border border-white/15 bg-white/8 hover:bg-white/15 font-mono text-[10px] text-[var(--cy-cyan-bright)] inline-flex items-center gap-1 cursor-pointer"
            title="打开命令面板 (Ctrl+K)"
          >
            <Command size={10} />⌘K
          </button>

          <div className="flex items-center gap-0.5 border-l border-white/15 pl-1.5">
            <button type="button" title="撤销" aria-label="取消修改" disabled={!hasDraft || busy || !!uncertain} onClick={cancel} className="w-6 h-6 grid place-items-center text-white/75 hover:bg-white/15 disabled:opacity-30 cursor-pointer"><Undo2 size={13} /></button>
            <button type="button" title="重载" aria-label="重开" disabled={busy || loading || !saved} onClick={reopen} className="w-6 h-6 grid place-items-center text-white/75 hover:bg-white/15 disabled:opacity-30 cursor-pointer"><RefreshCw size={13} /></button>
            <button type="button" title="保存 (Ctrl+S)" aria-label="保存版本" disabled={!canSave} onClick={() => void save()} className={cn('w-6 h-6 grid place-items-center disabled:opacity-30 cursor-pointer', canSave ? 'bg-[var(--cy-volt)] text-[var(--cy-volt-ink)]' : 'text-white/75 hover:bg-white/15')}><Save size={13} /></button>
            <button type="button" disabled={!canExport} onClick={() => void exportSchedule()} className="cy-cut-btn h-6 px-2.5 ml-1 bg-[var(--cy-cyan)] text-[#06121a] font-mono text-[10.5px] font-bold inline-flex items-center gap-1 disabled:opacity-35 cursor-pointer">
              <Download size={11} />CSV
            </button>
          </div>
        </div>
      </header>

      {/* ── MAIN DESKTOP WORKSTATION FRAME (Activity Rail + Docked Panes) ─ */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Far-Left Native Activity & Dock Tool Rail (48px) */}
        <aside aria-label="工作台工具轨" className="no-print w-12 shrink-0 bg-[var(--cy-rail)] text-[var(--cy-rail-fg)] border-r border-black/25 flex flex-col items-center py-2 justify-between z-20">
          <div className="flex flex-col items-center gap-1.5 w-full">
            {[
              { id: 'plan' as DocTab, icon: Ruler, label: '2D 图纸算量', code: '01' },
              { id: 'compare' as DocTab, icon: Columns3, label: '3D GTAO 比选矩阵', code: '02' },
              { id: 'discover' as DocTab, icon: Sparkles, label: 'AI 搜材与小样扫描', code: '03' },
            ].map(item => {
              const Icon = item.icon;
              const active = docTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  title={item.label}
                  disabled={item.id !== 'plan' && (!saved || loading)}
                  onClick={() => setDocTab(item.id)}
                  className={cn(
                    'relative w-9 h-9 mx-auto flex items-center justify-center cursor-pointer disabled:opacity-35',
                    active ? 'text-white bg-white/10' : 'text-[var(--cy-titlebar-muted)] hover:text-white hover:bg-white/5',
                  )}
                >
                  {active && <span className="absolute -left-[6px] top-2 bottom-2 w-[2px] rounded-full bg-[var(--cy-accent)]" />}
                  <Icon size={16} strokeWidth={1.75} />
                </button>
              );
            })}

            <div className="w-6 h-px bg-white/15 my-1" />

            {docTab === 'plan' && (
              <>
                <button type="button" title="开关区域大纲 (Outliner)" onClick={() => setOutlinerOpen(v => !v)} className={cn('w-9 h-8 grid place-items-center cursor-pointer transition-colors', outlinerOpen ? 'text-[var(--cy-cyan-bright)] bg-white/10' : 'text-white/45 hover:text-white')}>
                  {outlinerOpen ? <PanelLeftClose size={15} /> : <PanelLeftOpen size={15} />}
                </button>
                <button type="button" title="开关属性面板 (Inspector)" onClick={() => setInspectorOpen(v => !v)} className={cn('w-9 h-8 grid place-items-center cursor-pointer transition-colors', inspectorOpen ? 'text-[var(--cy-cyan-bright)] bg-white/10' : 'text-white/45 hover:text-white')}>
                  {inspectorOpen ? <PanelRightClose size={15} /> : <PanelRightOpen size={15} />}
                </button>
                <button type="button" title="开关底部算量控制台 (Console)" onClick={() => setConsoleOpen(v => !v)} className={cn('w-9 h-8 grid place-items-center cursor-pointer transition-colors', consoleOpen ? 'text-[var(--cy-cyan-bright)] bg-white/10' : 'text-white/45 hover:text-white')}>
                  {consoleOpen ? <PanelBottomClose size={15} /> : <PanelBottomOpen size={15} />}
                </button>
              </>
            )}
          </div>

          <div className="flex flex-col items-center gap-2">
            <button type="button" title="命令面板 (Ctrl+K)" onClick={() => setCmdOpen(true)} className="w-9 h-8 grid place-items-center text-[var(--cy-titlebar-muted)] hover:text-white hover:bg-white/10 cursor-pointer">
              <Terminal size={15} />
            </button>
            <a href="#poc" title="切换回旧版界面 (#poc)" className="w-9 h-8 grid place-items-center text-white/55 hover:text-[var(--cy-cyan-bright)] hover:bg-white/10" aria-label="返回旧版 #poc">
              <ArrowUpRight size={15} />
            </a>
          </div>
        </aside>

        {/* Active Document Viewport */}
        {!saved || !draft ? (
          <main className="flex-1 flex flex-col items-center justify-center gap-3 p-8 text-center bg-[var(--cy-panel)]">
            <FileText size={34} className="text-[var(--cy-cyan)]" />
            <h2 className="font-display text-xl font-medium">
              {loading ? '正在读取本地试算…' : error ? '连接失败' : '打开四区域样本'}
            </h2>
            {!loading && !error && !uncertain && target.kind === 'legacy' && (
              <button type="button" disabled={busy || !available} onClick={() => void create()} className="cy-cut-btn h-9 px-5 bg-[var(--cy-volt)] text-[var(--cy-volt-ink)] font-mono text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer">
                {busy ? '正在建立…' : '打开固定样本'}<ChevronRight size={14} />
              </button>
            )}
          </main>
        ) : docTab === 'compare' ? (
          <CyberCompareView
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
            chassis={chassis}
            studyFloorCards={studyFloorCompareCards}
            customPoolCards={customPoolCards}
            isConfirmedStudy={isConfirmedStudy}
            onAdoptFloor={card => {
              if (!card.applyToken) return;
              setScheme('replacement');
              if (draft.assignments[selectedId] !== card.applyToken) {
                change({ ...draft, assignments: { ...draft.assignments, [selectedId]: card.applyToken } });
                pushLog(`ADOPTED FLOOR: ${card.name} -> ${zone?.name.split(' · ')[0]}`);
              }
            }}
            onAdoptWall={wallId => {
              updateSelectedWall({ enabled: true, materialId: wallId });
              pushLog(`ADOPTED WALL: ${getWallMaterial(wallId).name}`);
            }}
            onOpenDiscover={() => setDocTab('discover')}
            onBackToPlan={() => setDocTab('plan')}
          />
        ) : docTab === 'discover' ? (
          <CyberDiscoveryView
            zoneName={zone?.name ?? '当前区域'}
            baselineName={material?.name ?? '浅灰哑光砖'}
            baselinePrice={quote?.unit_price ? Number(quote.unit_price) : null}
            customPool={customPoolCards}
            onAddMaterialToPool={addMaterialToPool}
          />
        ) : (
          <main className="flex-1 min-h-0 flex flex-col overflow-hidden" aria-busy={loading}>
            <div className="flex-1 min-h-0 flex overflow-hidden">
            {/* ── LEFT DOCKED SCENE OUTLINER (208px · Action-Focused) ──── */}
            {outlinerOpen && (
              <aside aria-label="区域大纲" className="w-[208px] shrink-0 border-r border-[var(--cy-border-strong)] bg-[var(--cy-panel)] flex flex-col min-h-0">
                <div className="h-8 px-3 bg-[var(--cy-panel-alt)] border-b border-[var(--cy-border)] flex items-center justify-between">
                  <span className="cy-ui text-[11.5px] font-semibold text-[var(--cy-fg)] flex items-center gap-1.5">
                    <span className="w-1.5 h-1.5 rounded-full bg-[var(--cy-accent)]" />空间区域
                    <span className="cy-code text-[10px] text-[var(--cy-muted)]">({source!.zones.length})</span>
                  </span>
                  <span className="cy-display text-[13px] font-bold tabular-nums text-[var(--cy-fg)]">
                    <span ref={totalAreaRef}>{displayArea}</span>
                    <small className="cy-code text-[10px] font-normal text-[var(--cy-muted)] ml-0.5">m²</small>
                  </span>
                </div>

                <div className="flex-1 min-h-0 overflow-auto p-2 flex flex-col gap-2">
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
                      <div key={z.id} className={cn('cy-bevel-shell', isSel && 'is-active')}>
                        <button
                          type="button"
                          aria-pressed={isSel}
                          disabled={busy || loading || !!uncertain}
                          onClick={() => select(z.id)}
                          className={cn(
                            'cy-bevel-inner relative w-full text-left pl-3 pr-2.5 py-2.5 flex items-start gap-2.5 cursor-pointer transition-colors',
                            isSel ? 'bg-[var(--cy-elevated)]' : 'bg-[var(--cy-panel)] hover:bg-[var(--cy-elevated)]',
                          )}
                        >
                          <div className="flex flex-col items-center gap-1 pt-0.5 shrink-0">
                            <span className="w-4 h-4 rounded-[4px] ring-1 ring-inset ring-black/15" style={{ background: swatchHex }} />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-1">
                              <span className="cy-display text-[13.5px] font-medium truncate leading-tight">
                                {z.name.split(' · ')[0]}
                              </span>
                              <span className={cn('w-4 h-4 grid place-items-center text-[9px] font-bold', measure.confirmed ? 'bg-[var(--cy-ok-soft)] text-[var(--cy-ok)]' : 'bg-[var(--cy-well)] text-[var(--cy-muted)]')}>
                                {measure.confirmed ? <Check size={10} /> : '?'}
                              </span>
                            </div>
                            <div className="flex items-baseline justify-between gap-1 mt-1">
                              <span ref={el => { zoneAreaRefs.current[z.id] = el; }} className="cy-display text-[12px] font-semibold tabular-nums text-[var(--cy-fg-soft)]">
                                {`${quantity(measure.quantity)} m²`}
                              </span>
                              <span className="cy-ui text-[10.5px] text-[var(--cy-muted)] truncate">{m?.name}</span>
                            </div>
                            {(sp?.enabled || wMat) && (
                              <div className="flex gap-1 mt-1.5 cy-code text-[9px]">
                                {sp?.enabled && <span className="px-1.5 py-0.2 bg-[var(--cy-volt)] text-[var(--cy-volt-ink)] font-bold">拼材</span>}
                                {wMat && <span className="px-1.5 py-0.2 bg-[var(--cy-well)] text-[var(--cy-fg-soft)] font-semibold">{wMat.code}</span>}
                              </div>
                            )}
                          </div>
                        </button>
                      </div>
                    );
                  })}
                </div>
              </aside>
            )}

            {/* ── CENTER COLUMN: UNIFIED CAD ACTION BAR + BLUEPRINT ────── */}
            <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
              <section aria-label="图纸视口" className="flex-1 min-h-0 flex flex-col overflow-hidden">
                <div className="cy-ruler-h shrink-0 px-6 flex items-center justify-between cy-code text-[10px] text-[var(--cy-muted)]">
                  <span>{zone?.name.split(' · ')[0] ?? '全部区域'} · FFL ±0.000</span>
                  <span>比例 {scaleMultiplier.toFixed(2)}× · 墙界锁定</span>
                </div>

                <div className="flex-1 min-h-0 flex overflow-hidden">
                  <div className="cy-ruler-v shrink-0" aria-hidden="true" />

                  <div className="cy-viewport-mat cy-optic-frame cy-drawing-host flex-1 min-w-0 relative flex flex-col overflow-hidden">
                    <div className="cy-laser-sweep" aria-hidden="true" />

                    {/* Scheme Switch nested cleanly into left end of the 36px CAD Action Bar */}
                    <div className="absolute top-[5px] left-2 z-20 inline-flex bg-black/35 border border-[var(--cy-cyan)]/40 p-0.5">
                      <button
                        type="button"
                        aria-pressed={scheme === 'baseline'}
                        onClick={() => setScheme('baseline')}
                        className={cn(
                          'h-6 px-2.5 cy-ui text-[11px] font-semibold transition-colors cursor-pointer',
                          scheme === 'baseline' ? 'bg-[var(--cy-volt)] text-[var(--cy-volt-ink)]' : 'text-white/75 hover:text-white',
                        )}
                      >
                        基准方案
                      </button>
                      <button
                        type="button"
                        aria-pressed={scheme === 'replacement'}
                        onClick={() => setScheme('replacement')}
                        className={cn(
                          'h-6 px-2.5 cy-ui text-[11px] font-semibold transition-colors cursor-pointer',
                          scheme === 'replacement' ? 'bg-[var(--cy-cyan-bright)] text-[#07111a]' : 'text-white/75 hover:text-white',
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
                  </div>
                </div>
              </section>
            </div>

            {/* ── RIGHT ACTION-FIRST INSPECTOR (336px · Controls Only) ─── */}
            {inspectorOpen && (
              <aside aria-label="属性检视器" className="w-[336px] shrink-0 border-l border-[var(--cy-border-strong)] bg-[var(--cy-panel)] flex flex-col min-h-0 overflow-hidden">
                <div className="h-8 px-3 bg-[var(--cy-panel-alt)] border-b border-[var(--cy-border)] flex items-center justify-between">
                  <span className="cy-ui text-[11.5px] font-semibold text-[var(--cy-fg)] flex items-center gap-1.5">
                    <span className="cy-display text-[14px] font-bold tracking-wide uppercase">{zone?.name.split(' · ')[0]}</span>
                    <span className="text-[10.5px] font-normal text-[var(--cy-muted)]">· {scheme === 'baseline' ? '基准只读' : '替换编辑'}</span>
                  </span>
                  <div className="flex items-center gap-2 text-[11px]">
                    <button
                      type="button"
                      onClick={() => { setCompareInitDomain('floor'); setDocTab('compare'); }}
                      className="cy-ui font-semibold text-[var(--cy-cyan)] hover:underline cursor-pointer"
                    >
                      3D对比
                    </button>
                    <span className="text-[var(--cy-border-strong)]">/</span>
                    <button
                      type="button"
                      onClick={() => setDocTab('discover')}
                      className="cy-ui font-semibold text-[var(--cy-fg-soft)] hover:text-[var(--cy-cyan)] cursor-pointer"
                    >
                      AI搜材
                    </button>
                  </div>
                </div>

                {/* Compact Actionable Area Editor */}
                <div className="p-2.5 bg-[var(--cy-elevated)] border-b border-[var(--cy-border-strong)] space-y-1.5 shrink-0">
                  <div className="flex items-center gap-1.5">
                    <div className="relative flex-1">
                      <span className="absolute left-2.5 top-1/2 -translate-y-1/2 cy-ui text-[10.5px] text-[var(--cy-muted)] pointer-events-none">净面积</span>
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
                        className="w-full h-8 pl-14 pr-7 border border-[var(--cy-border-strong)] bg-[var(--cy-panel)] cy-display text-[14px] font-bold tabular-nums text-right text-[var(--cy-fg)] outline-none focus:border-[var(--cy-cyan)]"
                      />
                      <span className="absolute right-2 top-1/2 -translate-y-1/2 cy-code text-[10px] text-[var(--cy-muted)]">m²</span>
                    </div>
                    <button
                      type="button"
                      onClick={confirmArea}
                      disabled={busy || loading || !!uncertain}
                      className="cy-cut-btn h-8 px-3.5 bg-[var(--cy-volt)] text-[var(--cy-volt-ink)] cy-ui text-xs font-bold inline-flex items-center gap-1 cursor-pointer disabled:opacity-40 hover:brightness-95"
                    >
                      <Check size={13} strokeWidth={2.5} />确认
                    </button>
                  </div>

                  <div className="flex items-center justify-between text-[11px] text-[var(--cy-muted)]">
                    <span className="inline-flex items-center gap-1"><Lock size={10} className="text-[var(--cy-cyan)]" />墙界 <b className="cy-code font-semibold text-[var(--cy-fg-soft)]">{selectedRoomWallAreaM2.toFixed(2)} m²</b></span>
                    <span className="cy-display font-bold text-[var(--cy-cyan)]">{quote ? `¥${quote.unit_price}/m²` : '单价待补'}</span>
                  </div>

                  {areaDirty && (
                    <div className="space-y-1.5 pt-1 border-t border-[var(--cy-border)]">
                      <input value={note} placeholder="填写复尺依据（必填）" onChange={e => setNote(e.target.value)} className="w-full h-7 px-2 border border-[var(--cy-border-strong)] bg-[var(--cy-panel)] text-xs" />
                      <button type="button" onClick={() => { setArea(measurement?.quantity ?? ''); setNote(measurement?.note ?? ''); setFormError(''); }} className="text-[11px] text-[var(--cy-muted)] underline cursor-pointer">取消面积编辑</button>
                    </div>
                  )}
                  {formError && <p role="alert" className="text-[11px] font-bold text-[var(--cy-crimson)]">{formError}</p>}
                </div>

                {/* Clean 3-Tab Action Switcher (Crisp Chinese UI font!) */}
                <div className="grid grid-cols-3 border-b border-[var(--cy-border-strong)] bg-[var(--cy-panel-alt)] cy-ui text-[12px] shrink-0">
                  {[
                    { id: 'materials' as InspectorTab, code: '01', label: '选材' },
                    { id: 'geometry' as InspectorTab, code: '02', label: '几何拼接' },
                    { id: 'walls' as InspectorTab, code: '03', label: '墙面节点' },
                  ].map(t => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setInspectorTab(t.id)}
                      className={cn(
                        'py-2 inline-flex items-center justify-center gap-1 border-b-2 transition-colors cursor-pointer',
                        inspectorTab === t.id
                          ? 'border-[var(--cy-cyan)] bg-[var(--cy-panel)] text-[var(--cy-fg)] font-semibold'
                          : 'border-transparent text-[var(--cy-muted)] hover:text-[var(--cy-fg)]',
                      )}
                    >
                      <span className="cy-code text-[9.5px] text-[var(--cy-cyan)]">{t.code}</span>{t.label}
                    </button>
                  ))}
                </div>

                {/* Inspector Scrollable Body */}
                <div className="flex-1 min-h-0 overflow-auto p-3 space-y-3">
                  {inspectorTab === 'materials' && (
                    <>
                      <div className="flex items-center gap-1.5">
                        <div className="relative flex-1">
                          <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--cy-muted)]" />
                          <input
                            value={search}
                            onChange={e => setSearch(e.target.value)}
                            placeholder="搜索材料名称或编号…"
                            className="w-full h-8 pl-7 pr-2 border border-[var(--cy-border-strong)] bg-[var(--cy-elevated)] cy-ui text-[11.5px] outline-none focus:border-[var(--cy-cyan)]"
                          />
                        </div>
                        {!isConfirmedStudy && (
                          <div className="inline-flex border border-[var(--cy-border-strong)] bg-[var(--cy-well)] p-0.5 cy-ui text-[11px]">
                            <button type="button" onClick={() => setMaterialSubTab('floor')} className={cn('px-2 py-0.5 cursor-pointer', materialSubTab === 'floor' ? 'bg-[var(--cy-titlebar)] text-[var(--cy-volt)] font-semibold' : 'text-[var(--cy-muted)]')}>基准库</button>
                            <button type="button" onClick={() => setMaterialSubTab('official')} className={cn('px-2 py-0.5 cursor-pointer', materialSubTab === 'official' ? 'bg-[var(--cy-titlebar)] text-[var(--cy-volt)] font-semibold' : 'text-[var(--cy-muted)]')}>官方</button>
                          </div>
                        )}
                      </div>

                      {scheme === 'baseline' && (
                        <div className="px-2.5 py-2 bg-[var(--cy-titlebar)] text-white flex items-center justify-between text-[11.5px]">
                          <span className="text-[var(--cy-cyan-bright)]">当前为基准方案（只读）</span>
                          <button type="button" onClick={() => setScheme('replacement')} className="px-2 py-0.5 bg-[var(--cy-volt)] text-[var(--cy-volt-ink)] font-semibold cursor-pointer">切替换</button>
                        </div>
                      )}

                      {isConfirmedStudy ? (
                        <div className="grid grid-cols-2 gap-2.5">
                          {filteredSelections.map(sel => {
                            const isPicked = selectedKey === sel.key;
                            return (
                              <div key={sel.key} className={cn('cy-bevel-shell h-[112px]', isPicked && 'is-active')}>
                                <button
                                  type="button"
                                  disabled={busy || loading || !!uncertain || scheme === 'baseline' || areaDirty || !!zone?.locked}
                                  onClick={() => { if (draft.assignments[selectedId] !== sel.key) change({ ...draft, assignments: { ...draft.assignments, [selectedId]: sel.key } }); }}
                                  className="cy-bevel-inner cy-cartridge-sheen relative h-full w-full text-left overflow-hidden cursor-pointer disabled:opacity-45"
                                  style={{ background: sel.material.color || '#6B859E' }}
                                >
                                  {sel.material.image_url && <img src={sel.material.image_url} alt={sel.material.name} className="w-full h-full object-cover" onError={e => { e.currentTarget.hidden = true; }} />}
                                  <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-[4px] bg-black/40 backdrop-blur-sm text-white/80 cy-code text-[10px]">{sel.material.sku || 'SNAP'}</span>
                                  {isPicked && <span className="absolute top-1.5 right-2.5 w-4 h-4 bg-[var(--cy-volt)] text-[var(--cy-volt-ink)] grid place-items-center"><Check size={10} strokeWidth={3} /></span>}
                                  <div className="absolute inset-x-0 bottom-0 px-2.5 py-2 bg-gradient-to-t from-[#0d121a]/92 via-[#0d121a]/75 to-transparent flex items-end justify-between gap-1">
                                    <span className="cy-ui text-[12px] font-semibold text-white truncate">{sel.material.name}</span>
                                    <span className="cy-display text-[13px] font-medium text-white/95 tabular-nums shrink-0">{sel.quote ? `¥${sel.quote.unit_price}` : '待补'}</span>
                                  </div>
                                </button>
                              </div>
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
                              <div key={m.id} className={cn('cy-bevel-shell h-[112px]', isPicked && 'is-active')}>
                                <button
                                  type="button"
                                  disabled={busy || loading || !!uncertain || scheme === 'baseline' || areaDirty}
                                  aria-pressed={isPicked}
                                  onClick={() => { if (draft.assignments[selectedId] !== m.id) change({ ...draft, assignments: { ...draft.assignments, [selectedId]: m.id } }); }}
                                  className="cy-bevel-inner cy-cartridge-sheen relative h-full w-full text-left overflow-hidden cursor-pointer disabled:opacity-45"
                                  style={{ background: AUTHENTIC_TILE_COLORS[m.id] ?? m.color }}
                                >
                                  {m.image_url && <img src={m.image_url} alt={m.name} className="w-full h-full object-cover" onError={e => { e.currentTarget.hidden = true; }} />}
                                  <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-[4px] bg-black/40 backdrop-blur-sm text-white/80 cy-code text-[10px]">
                                    {m.sku}
                                  </span>
                                  {isPicked && (
                                    <span className="absolute top-1.5 right-2.5 w-4 h-4 bg-[var(--cy-volt)] text-[var(--cy-volt-ink)] grid place-items-center shadow">
                                      <Check size={10} strokeWidth={3} />
                                    </span>
                                  )}
                                  <div className="absolute inset-x-0 bottom-0 px-2.5 py-2 bg-gradient-to-t from-[#0d121a]/92 via-[#0d121a]/75 to-transparent flex items-end justify-between gap-1">
                                    <span className="cy-ui text-[12px] font-semibold text-white truncate">{m.name}</span>
                                    <span className="cy-display text-[13px] font-medium text-white/95 tabular-nums shrink-0">{q ? `¥${q.unit_price}` : '待补'}</span>
                                  </div>
                                </button>
                              </div>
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
                          <section className="border border-[var(--cy-border-strong)] bg-[var(--cy-elevated)] p-3 space-y-2.5">
                            <div className="flex items-center justify-between">
                              <span className="font-mono text-[11px] font-bold flex items-center gap-1.5"><Ruler size={12} className="text-[var(--cy-cyan)]" />EDGES ({edgeLengths.length} PTS)</span>
                              <button
                                type="button"
                                disabled={busy || loading || !!uncertain || edgeLengths.length >= 30}
                                onClick={() => {
                                  let longestIdx = 0;
                                  for (let i = 1; i < edgeLengths.length; i++) if (edgeLengths[i] > edgeLengths[longestIdx]) longestIdx = i;
                                  const nextPts = insertPolygonVertex(activePts, longestIdx);
                                  handleLiveGeometryCommit({ kind: 'vertex', zoneId: selectedId, points: nextPts, areaM2: polygonAreaM2(nextPts, activeScaleFactor), scaleFactor: activeScaleFactor, clampedToWall: false });
                                }}
                                className="px-2 py-0.5 bg-[var(--cy-titlebar)] text-[var(--cy-volt)] font-mono text-[10px] font-bold cursor-pointer"
                              >
                                + 控制点
                              </button>
                            </div>
                            <div className="grid grid-cols-2 gap-2">
                              {edgeLengths.map((lenM, idx) => (
                                <label key={`${selectedId}-${idx}-${lenM.toFixed(3)}`} className="flex items-center gap-1.5 px-2 h-8 border border-[var(--cy-border)] bg-[var(--cy-panel)] font-mono text-xs">
                                  <span className="text-[10px] font-bold text-[var(--cy-cyan)] w-5">L{idx + 1}</span>
                                  <input
                                    defaultValue={lenM.toFixed(2)}
                                    onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                                    onBlur={e => {
                                      const val = Number(e.currentTarget.value.trim());
                                      if (!Number.isFinite(val) || val <= 0.05 || Math.abs(val - lenM) < 0.005) { e.currentTarget.value = lenM.toFixed(2); return; }
                                      const res = resizePolygonEdge(activePts, selectedWallPoly, idx, val, activeScaleFactor);
                                      handleLiveGeometryCommit({ kind: 'vertex', zoneId: selectedId, points: res.points, areaM2: polygonAreaM2(res.points, activeScaleFactor), scaleFactor: activeScaleFactor, clampedToWall: res.clampedToWall });
                                    }}
                                    className="w-full bg-transparent text-right font-bold tabular-nums outline-none"
                                  />
                                  <span className="text-[10px] text-[var(--cy-muted)]">m</span>
                                </label>
                              ))}
                            </div>
                          </section>
                        );
                      })()}

                      <section className="border border-[var(--cy-border-strong)] bg-[var(--cy-elevated)] p-3 space-y-2.5">
                        <div className="flex items-center justify-between">
                          <span className="font-mono text-[11px] font-bold flex items-center gap-1.5"><Scissors size={12} className="text-[var(--cy-cyan)]" />ROOM SPLICE</span>
                          <button type="button" onClick={() => updateSelectedSplice({ enabled: !selectedSplice.enabled })} className={cn('px-2.5 py-0.5 font-mono text-[10px] font-bold cursor-pointer', selectedSplice.enabled ? 'bg-[var(--cy-volt)] text-[var(--cy-volt-ink)]' : 'bg-[var(--cy-well)] text-[var(--cy-fg-soft)]')}>
                            {selectedSplice.enabled ? 'ON · 已开启' : 'OFF · 开启拼接'}
                          </button>
                        </div>
                        {selectedSplice.enabled ? (
                          <div className="space-y-2 font-mono text-[11px]">
                            <div className="grid grid-cols-2 gap-1.5">
                              <button type="button" onClick={() => updateSelectedSplice({ axis: 'x' })} className={cn('h-7 border cursor-pointer', selectedSplice.axis === 'x' ? 'bg-[var(--cy-titlebar)] text-[var(--cy-volt)] font-bold' : 'bg-[var(--cy-panel)] border-[var(--cy-border)]')}>纵向 |</button>
                              <button type="button" onClick={() => updateSelectedSplice({ axis: 'y' })} className={cn('h-7 border cursor-pointer', selectedSplice.axis === 'y' ? 'bg-[var(--cy-titlebar)] text-[var(--cy-volt)] font-bold' : 'bg-[var(--cy-panel)] border-[var(--cy-border)]')}>横向 —</button>
                            </div>
                            <select value={selectedSplice.secondaryMaterialId} onChange={e => updateSelectedSplice({ secondaryMaterialId: e.target.value })} className="w-full h-8 px-2 border border-[var(--cy-border-strong)] bg-[var(--cy-panel)]">
                              {floorCandidates.map(c => <option key={c.id} value={c.id}>{c.name} ({c.unitPrice != null ? `¥${c.unitPrice}` : '待补'})</option>)}
                            </select>
                            <div className="flex items-center gap-2 p-2 border border-[var(--cy-border)] bg-[var(--cy-panel)]">
                              <DetailDiagram svgKey={selectedSpliceDetail.svgKey} compact />
                              <div className="min-w-0">
                                <div className="font-bold truncate">{selectedSpliceDetail.code} · {selectedSpliceDetail.name}</div>
                                <div className="text-[10px] text-[var(--cy-muted)]">¥{selectedSpliceDetail.unitPrice}/m</div>
                              </div>
                            </div>
                          </div>
                        ) : <p className="text-xs text-[var(--cy-muted)]">开启后可在墙体边界内切分双材质并拖动切分柄 60fps 实时算量。</p>}
                      </section>
                    </>
                  )}

                  {inspectorTab === 'walls' && (
                    <div className="space-y-3">
                      <section className="border border-[var(--cy-border-strong)] bg-[var(--cy-elevated)] p-3 space-y-2">
                        <div className="flex items-center justify-between">
                          <span className="font-mono text-[11px] font-bold flex items-center gap-1.5"><PaintBucket size={12} className="text-[var(--cy-cyan)]" />WALL FINISH</span>
                          <button type="button" onClick={() => applyWallMaterialToAll(selectedWall.materialId)} className="px-2 py-0.5 bg-[var(--cy-titlebar)] text-[var(--cy-volt)] font-mono text-[10px] font-bold cursor-pointer">同步全空间</button>
                        </div>
                        <div className="space-y-1.5">
                          {filteredWalls.map(w => {
                            const isPicked = selectedWall.enabled && selectedWall.materialId === w.id;
                            return (
                              <button key={w.id} type="button" onClick={() => updateSelectedWall({ enabled: w.id !== 'wall-none', materialId: w.id })} className={cn('w-full text-left p-2 border flex items-center gap-2.5 cursor-pointer', isPicked ? 'border-[var(--cy-cyan)] bg-[var(--cy-cyan-soft)]' : 'border-[var(--cy-border)] bg-[var(--cy-panel)]')}>
                                <span className="w-6 h-6 border border-black/20 shrink-0" style={{ background: w.color }} />
                                <div className="min-w-0 flex-1">
                                  <div className="text-xs font-bold truncate">{w.code} · {w.name}</div>
                                  <div className="font-mono text-[10px] text-[var(--cy-muted)] truncate">{w.spec}</div>
                                </div>
                                <span className="font-mono text-[11px] font-bold text-[var(--cy-cyan)]">{w.unitPrice != null ? `¥${w.unitPrice}` : '不计'}</span>
                              </button>
                            );
                          })}
                        </div>
                        {selectedWall.enabled && selectedWall.materialId !== 'wall-none' && (
                          <div className="grid grid-cols-2 gap-2 pt-2 border-t border-[var(--cy-border)] font-mono text-[10.5px]">
                            <label className="space-y-1">
                              <span>层高 {selectedWall.heightM.toFixed(2)}m</span>
                              <input type="range" min="2.2" max="4.5" step="0.05" value={selectedWall.heightM} onChange={e => updateSelectedWall({ heightM: Number(e.target.value) })} className="w-full accent-[#00c8ff]" />
                            </label>
                            <label className="space-y-1">
                              <span>扣洞口 m²</span>
                              <input type="number" min="0" max="50" step="0.5" value={selectedWall.openingDeductionM2} onChange={e => updateSelectedWall({ openingDeductionM2: Math.max(0, Number(e.target.value) || 0) })} className="w-full h-7 px-2 border border-[var(--cy-border-strong)] bg-[var(--cy-panel)]" />
                            </label>
                          </div>
                        )}
                      </section>

                      <section className="space-y-1.5">
                        <div className="font-mono text-[10.5px] font-bold flex items-center gap-1.5"><Wrench size={12} className="text-[var(--cy-cyan)]" />DETAIL ASSEMBLIES</div>
                        {filteredDetails.map(d => (
                          <div key={d.id} className="border border-[var(--cy-border)] bg-[var(--cy-elevated)] p-2 flex items-center gap-2.5 text-xs">
                            <DetailDiagram svgKey={d.svgKey} compact />
                            <div className="min-w-0 flex-1">
                              <div className="font-mono text-[10px] text-[var(--cy-cyan)] font-bold">{d.code} · ¥{d.unitPrice}/m</div>
                              <div className="font-bold truncate">{d.name}</div>
                            </div>
                          </div>
                        ))}
                      </section>
                    </div>
                  )}
                </div>
              </aside>
            )}
            </div>

            {/* ── FULL-WIDTH BOTTOM DOCKED NATIVE DESKTOP TELEMETRY CONSOLE ─ */}
            {consoleOpen && (
              <section
                aria-label="成本比较控制台"
                className="h-[112px] shrink-0 bg-[var(--cy-console)] text-[var(--cy-console-fg)] border-t-2 border-[var(--cy-cyan)] flex flex-col overflow-hidden"
              >
                {/* Single-line Desktop Console Tab Strip */}
                <div className="h-7 shrink-0 px-4 bg-black/35 border-b border-white/10 flex items-center justify-between gap-4">
                  <div className="flex items-center h-full gap-1 cy-ui text-[11.5px] shrink-0">
                    {[
                      { id: 'cost' as ConsoleTab, code: '01', label: '实时造价' },
                      { id: 'groups' as ConsoleTab, code: '02', label: '规格与分项依据' },
                      { id: 'log' as ConsoleTab, code: '03', label: '系统日志' },
                    ].map(tab => (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setConsoleTab(tab.id)}
                        className={cn(
                          'h-full px-3 border-b-2 transition-colors cursor-pointer whitespace-nowrap inline-flex items-center gap-1.5',
                          consoleTab === tab.id
                            ? 'border-[var(--cy-volt)] text-[var(--cy-volt)] font-semibold bg-white/5'
                            : 'border-transparent text-[var(--cy-console-muted)] hover:text-white',
                        )}
                      >
                        <span className="cy-code text-[9.5px] opacity-70">{tab.code}</span>
                        <span>{tab.label}</span>
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center gap-3 text-[11px] min-w-0">
                    <span className="inline-flex items-center gap-1.5 text-[var(--cy-console-muted)] truncate">
                      <Zap size={11} className="text-[var(--cy-volt)] shrink-0" />
                      <span ref={boxesReadoutRef} className="cy-ui tabular-nums truncate">{displayBoxes || '整箱向上取整 · 墙面节点同步'}</span>
                    </span>
                    <span
                      ref={calcStateRef}
                      role="status"
                      className={cn(
                        'cy-code text-[10.5px] px-2 py-0.5 rounded-full tabular-nums whitespace-nowrap shrink-0 border',
                        syncState === 'synced' ? 'border-[var(--cy-ok)]/40 text-[var(--cy-ok)] bg-[var(--cy-ok-soft)]' : 'border-[var(--cy-cyan)]/30 text-[var(--cy-cyan-bright)] bg-[var(--cy-cyan-soft)]',
                      )}
                    >
                      {pending ? '同步中…' : syncState === 'synced' ? '已对齐 ✓' : '60 fps · 就绪'}
                    </span>
                  </div>
                </div>

                {/* Console Panel 1: Clear Hierarchy (Calm Readouts Left -> Hero Total + Interactive Budget Right) */}
                <div className={cn('flex-1 min-h-0 px-5 py-1.5 grid grid-cols-[minmax(0,0.9fr)_minmax(0,0.9fr)_minmax(0,1fr)_minmax(310px,1.45fr)] gap-5 items-center', consoleTab !== 'cost' && 'hidden')}>
                  <div className="min-w-0">
                    <div className="cy-ui text-[10.5px] text-[var(--cy-console-muted)]">基准地面</div>
                    <strong ref={baselineTotalRef} data-testid="baseline-total" className="block cy-display text-[21px] font-semibold tabular-nums leading-tight mt-0.5 text-white/90">
                      {displayBaseline}
                    </strong>
                    <div className="cy-ui text-[10.5px] text-white/70 truncate">
                      <span ref={differenceLabelRef}>{displayDiffLabel}</span>：
                      <b ref={differenceRef} data-testid="difference" className="cy-display font-medium text-[var(--cy-ok)] tabular-nums">{displayDiff}</b>
                    </div>
                  </div>

                  <div className="min-w-0 border-l border-white/10 pl-4">
                    <div className="cy-ui text-[10.5px] text-[var(--cy-cyan-bright)]">替换主材（整箱实买）</div>
                    <strong ref={replacementTotalRef} data-testid="replacement-total" className="block cy-display text-[21px] font-semibold tabular-nums leading-tight mt-0.5 text-[var(--cy-cyan-bright)]">
                      {displayReplacement}
                    </strong>
                    <div className="cy-ui text-[10.5px] text-[var(--cy-console-muted)] truncate">墙界锁定 · Decimal 对齐</div>
                  </div>

                  <div className="min-w-0 border-l border-white/10 pl-4">
                    <div className="cy-ui text-[10.5px] text-[var(--cy-console-muted)]">拼接 · 墙面 · 节点</div>
                    <strong ref={addonTotalRef} data-testid="spatial-addon-total" className="block cy-display text-[21px] font-semibold tabular-nums leading-tight mt-0.5 text-white/90">
                      {displayAddon}
                    </strong>
                    <span ref={addonSubRef} className="block cy-ui text-[10.5px] text-[var(--cy-console-muted)] truncate tabular-nums">
                      {formatAddonSub(spatialComposite)}
                    </span>
                  </div>

                  <div className="min-w-0 border-l border-white/15 pl-5 flex flex-col gap-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <div>
                        <label htmlFor="cy-budget" className="block cy-ui text-[11px] font-medium text-[var(--cy-console-muted)]">综合总造价</label>
                        <strong ref={grandTotalRef} data-testid="grand-total" className="cy-live-figure block cy-display text-[28px] font-light tracking-[-0.03em] tabular-nums leading-none mt-0.5 text-white">
                          {displayGrand}
                        </strong>
                      </div>
                      <div className="flex items-center gap-1.5 text-[11px] shrink-0">
                        <span className="cy-ui text-[var(--cy-console-muted)]">预算 ¥</span>
                        <input
                          ref={budgetRef}
                          id="cy-budget"
                          aria-label="项目预算"
                          value={budget}
                          inputMode="decimal"
                          disabled={busy || loading || !!uncertain}
                          onChange={e => setBudget(e.target.value)}
                          onBlur={() => { if (budgetDirty) confirmBudget(); }}
                          onKeyDown={e => { if (e.key === 'Enter') confirmBudget(); if (e.key === 'Escape') setBudget(draft.budget ?? ''); }}
                          className="w-[92px] h-7 px-2 border border-white/10 bg-white/5 cy-code text-[12.5px] tabular-nums text-white outline-none focus:border-[var(--cy-accent)]"
                        />
                      </div>
                    </div>
                    <span
                      ref={budgetStatusRef}
                      data-testid="budget-status"
                      className={cn(
                        'self-start inline-flex items-center justify-center px-2.5 py-0.5 rounded-full cy-ui text-[11px] font-medium tabular-nums border border-white/10 bg-white/5 text-white/75 whitespace-nowrap',
                        rawGrandGap != null && rawGrandGap < 0 && 'au-overbudget',
                      )}
                    >
                      {displayBudgetStatus}
                    </span>
                  </div>
                </div>

                {/* Console Panel 2: Relocated Material Spec + Authoritative Decimal Groups */}
                <div className={cn('flex-1 min-h-0 overflow-auto px-5 py-2 grid grid-cols-4 gap-3 text-[11px]', consoleTab !== 'groups' && 'hidden')}>
                  <div className="bg-white/5 border border-white/10 p-2 space-y-0.5">
                    <div className="cy-ui text-[10px] text-[var(--cy-volt)] font-semibold">当前主材规格 · {material?.sku ?? '—'}</div>
                    <div className="text-white/90 truncate">{material?.name ?? '—'} · {material?.spec || '待核对'}</div>
                    <div className="text-white/70 truncate">包装 {material?.pack_size ? `${material.pack_size}m²/箱` : '待核'} · 损耗 {Number(zone?.waste_rate ?? 0) * 100}%</div>
                    <div className="cy-code text-[10px] text-white/55 truncate">{quote ? `${quote.id} · v${quote.revision}` : '待补报价'}</div>
                  </div>
                  {current ? (['baseline', 'replacement'] as const).map(key => (
                    <div key={key} className="bg-white/5 border border-white/10 p-2 space-y-0.5">
                      <div className="cy-ui text-[10px] text-[var(--cy-cyan-bright)] font-semibold">{key === 'baseline' ? '基准采购组 (Decimal)' : '替换采购组 (Decimal)'}</div>
                      {current[key].computed.estimate.groups.map((g, i) => (
                        <div key={i} className="cy-code text-[10.5px] tabular-nums text-white/85 truncate">
                          {String(g.net_quantity ?? '—')}→{String(g.purchase_quantity ?? '—')}m² ({String(g.pack_count ?? '—')}箱) = {money(g.amount as string | null)}
                        </div>
                      ))}
                    </div>
                  )) : <div className="col-span-2 text-white/50">等待后端 Decimal 同步…</div>}
                  <div className="bg-white/5 border border-white/10 p-2 space-y-0.5">
                    <div className="cy-ui text-[10px] text-[var(--cy-volt)] font-semibold">空间附加项 (60fps)</div>
                    <div className="tabular-nums text-white/85">拼材：{spatialComposite.spliceAreaM2.toFixed(1)}m² = {formatMoneyFast(spatialComposite.spliceFloorCost)}</div>
                    <div className="tabular-nums text-white/85">墙面：{spatialComposite.wallNetAreaM2.toFixed(1)}m² = {formatMoneyFast(spatialComposite.wallMaterialCost)}</div>
                    <div className="tabular-nums text-white/85">节点：{(spatialComposite.spliceSeamLengthM + spatialComposite.wallPerimeterNetM).toFixed(1)}m = {formatMoneyFast(spatialComposite.totalDetailCost)}</div>
                  </div>
                </div>

                {/* Console Panel 3: Event Log */}
                <div className={cn('flex-1 min-h-0 overflow-auto px-5 py-2 cy-code text-[10.5px] space-y-0.5 text-[var(--cy-console-muted)]', consoleTab !== 'log' && 'hidden')}>
                  {eventLog.map((line, i) => <div key={i} className={i === 0 ? 'text-[var(--cy-cyan-bright)]' : ''}>{line}</div>)}
                </div>
              </section>
            )}
          </main>
        )}
      </div>

      {/* ── NATIVE 24PX DESKTOP STATUS BAR (Passive Technical Telemetry) ── */}
      <footer className="no-print h-6 shrink-0 bg-[var(--cy-titlebar)] text-[var(--cy-titlebar-muted)] border-t border-white/10 px-3 flex items-center justify-between text-[10.5px] z-20">
        <div className="flex items-center gap-3 min-w-0 truncate">
          <span className="cy-ui inline-flex items-center gap-1.5 text-[var(--cy-titlebar-muted)] shrink-0">
            <span className="w-1.5 h-1.5 rounded-full bg-[var(--cy-ok)] shadow-[0_0_6px_var(--cy-ok)]" />在线
          </span>
          {confirmReload ? (
            <span className="flex items-center gap-2 text-white">
              <span>放弃草稿并重开？</span>
              <button type="button" onClick={() => void load()} className="px-1.5 bg-[var(--cy-crimson)] text-white cursor-pointer">确认</button>
              <button type="button" onClick={() => setConfirmReload(false)} className="px-1.5 bg-white/15 cursor-pointer">取消</button>
            </span>
          ) : error ? (
            <span className="inline-flex items-center gap-1.5 text-[var(--cy-crimson)] truncate">
              <AlertCircle size={11} />{error}
              <button type="button" onClick={retryFailed} className="underline ml-1 cursor-pointer">重试</button>
            </span>
          ) : (
            <span className="truncate">{notice || '墙界锁定已启用 · 支持 60fps 拖拽实时算量与 Decimal 对齐'}</span>
          )}
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <span className="hidden lg:inline cy-code text-[10px] text-white/50">
            1U={baseScaleFactor ?? 0.0254}m · REV.{String(saved?.study.revision ?? 0).padStart(2, '0')} · CNY/m²
          </span>
          <label className="inline-flex items-center gap-1 cursor-pointer hover:text-white">
            <input type="checkbox" checked={reduced} onChange={e => setReduced(e.target.checked)} className="accent-[#00e5ff]" />
            <span>减少动态</span>
          </label>
          <a href="#poc" className="text-[var(--cy-cyan-bright)] hover:underline">旧版 #poc ↗</a>
        </div>
      </footer>

      {/* ── NATIVE COMMAND PALETTE (Ctrl+K / ⌘K) ──────────────────────── */}
      <StudioDialog open={cmdOpen} onOpenChange={setCmdOpen}>
        <StudioDialogContent title="Aurora Command Palette" className="bg-[#141a24] text-[#eef5fc] border-[var(--cy-cyan)]/50 p-0">
          <div className="flex items-center gap-2 px-3.5 py-2.5 border-b border-white/10">
            <Command size={14} className="text-[var(--cy-volt)]" />
            <input
              autoFocus
              value={cmdQuery}
              onChange={e => setCmdQuery(e.target.value)}
              placeholder="输入命令、空间名或切换机壳风格…"
              className="flex-1 bg-transparent font-mono text-xs text-white placeholder:text-white/45 outline-none"
            />
            <span className="font-mono text-[10px] px-1.5 py-0.5 bg-white/10 text-white/60">ESC</span>
          </div>
          <div className="max-h-72 overflow-auto divide-y divide-white/8 p-1.5">
            {cmdActions.map(act => (
              <button
                key={act.id}
                type="button"
                onClick={() => { act.run(); setCmdOpen(false); setCmdQuery(''); }}
                className="w-full px-3 py-2 text-left hover:bg-[var(--cy-cyan)]/20 flex items-center justify-between gap-2 font-mono text-xs cursor-pointer"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <span className="px-1.5 py-0.5 bg-white/10 text-[var(--cy-volt)] text-[9.5px] font-bold">{act.group}</span>
                  <span className="truncate">{act.label}</span>
                </span>
                {act.shortcut && <span className="text-[10px] text-white/45 shrink-0">{act.shortcut}</span>}
              </button>
            ))}
          </div>
        </StudioDialogContent>
      </StudioDialog>

      {/* ── CONFIRMED STUDY MODAL ─────────────────────────────────────── */}
      <StudioDialog open={createModalOpen} onOpenChange={setCreateModalOpen}>
        <StudioDialogContent title="新建确认试算 · /api/poc/studies" className="bg-[#161c26] text-[#eef5fc] border-[var(--cy-cyan)]/45">
          <div className="px-4 py-3 border-b border-white/10 flex items-center justify-between">
            <h2 className="font-display text-base font-extrabold tracking-wider uppercase">NEW CONFIRMED STUDY // /api/poc/studies</h2>
            <button type="button" onClick={() => setCreateModalOpen(false)} className="text-white/60 hover:text-white cursor-pointer"><X size={15} /></button>
          </div>
          <div className="p-4 space-y-3 text-xs font-mono">
            <div className="grid grid-cols-2 gap-2.5">
              <label className="space-y-1">
                <span className="text-white/60">工作区</span>
                <select value={createWorkspace} onChange={e => { const ws = e.target.value as Workspace; setCreateWorkspace(ws); void loadWorkbenchesForModal(ws); }} className="w-full h-8 px-2 bg-black/35 border border-white/20">
                  <option value="local">local</option>
                  <option value="demo">demo</option>
                </select>
              </label>
              <label className="space-y-1">
                <span className="text-white/60">来源工作台</span>
                <select value={selectedWbId} onChange={e => setSelectedWbId(e.target.value)} className="w-full h-8 px-2 bg-black/35 border border-white/20">
                  {workbenches.map(wb => <option key={wb.id} value={wb.id}>{wb.name} (v{wb.revision})</option>)}
                </select>
              </label>
            </div>
            <label className="block space-y-1">
              <span className="text-white/60">试算名称</span>
              <input value={createName} onChange={e => setCreateName(e.target.value)} className="w-full h-8 px-2.5 bg-black/35 border border-white/20" />
            </label>
            {createError && <p className="text-[var(--cy-crimson)]">{createError}</p>}
          </div>
          <div className="px-4 py-3 border-t border-white/10 flex justify-end gap-2 font-mono text-xs">
            <button type="button" onClick={() => setCreateModalOpen(false)} className="h-8 px-3 border border-white/20 cursor-pointer">取消</button>
            <button type="button" disabled={createLoading || !modalEligibleZones.length || !modalFloorMaterials.length} onClick={() => void submitCreateConfirmedStudy()} className="cy-cut-btn h-8 px-4 bg-[var(--cy-volt)] text-[var(--cy-volt-ink)] font-bold cursor-pointer disabled:opacity-40">
              {createLoading ? '冻结中…' : '创建并进入'}
            </button>
          </div>
        </StudioDialogContent>
      </StudioDialog>
    </div>
  );
}
