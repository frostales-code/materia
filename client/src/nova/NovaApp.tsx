import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle, Box, Check, ChevronDown, ChevronLeft, ChevronRight, Command, Download, Layers3, Pin, RotateCcw, Save, ScanSearch, Sparkles, Undo2,
} from 'lucide-react';
import { HttpError, request, withRequestDeadline } from '@/api';
import DrawingSurface, { type LiveGeometryCommit, type LiveGeometryFrame } from '@/DrawingSurface';
import MaterialSwatch3D from '@/MaterialSwatch3D';
import { sameChanges as same } from '@/pocChanges';
import { DEFAULT_FLOOR_SPLICE_DETAIL_ID, DEFAULT_WALL_FLOOR_DETAIL_ID, DEFAULT_WALL_MATERIAL_ID, WALL_MATERIALS, getWallMaterial } from '@/detailLibrary';
import {
  buildLockedConstants, clipPolygonByAxis, evaluateFastCalc, evaluateSpatialComposite, formatAreaForBackend,
  formatMoneyFast, formatQtyFast, polygonAreaM2,
  type FastCalcSnapshot, type FloorCandidateRef, type Point2D, type RoomSpliceConfig, type RoomWallConfig,
  type SpatialCompositeSnapshot, type StudySelectionSnapshot,
} from '@/fastCalc';
import type { CatalogSnapshot } from '@/PocCatalog';
import type { Context, State, Workspace } from '@/types';
import type { WorkbenchBoard, WorkbenchResponse } from '@/workbenchTypes';
import { cn } from '@/lib/utils';
import NovaCompare from './NovaCompare';
import NovaDiscover from './NovaDiscover';
import {
  AUTHENTIC_TILE_COLORS, JOINT_NOTES,
  ensureSwatchUrl, formatAreaDisplay, type NovaCard,
} from './novaShared';
import '@/auroraFonts.css';
import './nova.css';
import './novaIterations.css';

type Measure = { quantity: string | null; confirmed: boolean; note: string };
type Changes = { measurements: Record<string, Measure>; assignments: Record<string, string>; budget: string | null; selected_zone: string };
type Study = {
  id: string; revision: number; name?: string; kind?: string; source: WorkbenchBoard; catalog_version?: string; changes: Changes;
  selections?: Record<string, StudySelectionSnapshot>; baseline_assignments?: Record<string, string>;
  provenance?: { drawings?: { id: string; revision: number; scale_factor?: string | null }[] };
  catalog_snapshots?: Record<string, CatalogSnapshot>;
};
type Result = { study: Study; baseline: WorkbenchResponse; replacement: WorkbenchResponse; difference: string | null };
type StudyListItem = { id: string; name: string; revision: number; workspace: Workspace };
type StudyTarget = { kind: 'legacy' } | { kind: 'confirmed'; workspace: Workspace; studyId: string };
type Mode = 'plan' | 'compare' | 'discover';
type Sync = 'idle' | 'syncing' | 'synced';
type IterationId = '01' | '02' | '03' | '04' | '05' | '06' | '07' | '08' | '09' | '10' | '11' | '12' | '13' | '14';
type IterationGroup = 'color' | 'craft' | 'creative';

const ITERATIONS: { id: IterationId; group: IterationGroup; short: string; note: string; title: string; c1: string; c2: string }[] = [
  { id: '01', group: 'color', short: '黄白黑', note: '硬偏移黑底 · 机甲陶瓷', title: 'ITER-01 · 黄白黑机甲陶瓷（高对比基准）', c1: '#ffd600', c2: '#0d0f12' },
  { id: '02', group: 'color', short: '红白黑', note: '红黑双层偏移 · 赛道实验', title: 'ITER-02 · 红白黑赛道实验机（Akira 高对比）', c1: '#d91426', c2: '#0b0c0f' },
  { id: '03', group: 'color', short: '蓝白黑', note: '克莱因蓝底板 · 激光青屏', title: 'ITER-03 · 钴蓝白黑实验室（Klein 高对比）', c1: '#0047ff', c2: '#38e8ff' },
  { id: '04', group: 'color', short: '绿黑暗', note: '反相暗黑光桌 · 荧光绿影', title: 'ITER-04 · 荧光绿黑匣子（暗色高对比反相）', c1: '#c6ff00', c2: '#090b0e' },
  { id: '05', group: 'craft', short: '螺栓铭牌', note: '4角铆钉 · 3D实体键帽', title: 'ITER-05 · 机械螺栓铭牌（4角铆钉 + 3D实体按键 + 凹陷仪表）', c1: '#c93b00', c2: '#f4f2ec' },
  { id: '06', group: 'craft', short: '双切装甲', note: '斜斩头栏 · 平行四边形键', title: 'ITER-06 · 双切角斜斩装甲（斜切头栏 + 异形切角扣）', c1: '#ffb800', c2: '#00c2ff' },
  { id: '07', group: 'craft', short: '双线蓝图', note: '零阴影双线框 · 虚线折痕', title: 'ITER-07 · 瑞士双线建筑蓝图（零阴影双线外框 + 虚线折痕）', c1: '#0a0a0a', c2: '#cc2200' },
  { id: '08', group: 'craft', short: '货签撕口', note: '警示胶带冠 · 票据半圆口', title: 'ITER-08 · 工业货签撕口（警示胶带冠 + 票据半圆撕裂口）', c1: '#ffe600', c2: '#111111' },
  { id: '09', group: 'creative', short: '漫画网点', note: 'CMYK偏色叠印 · 斜切冲击', title: 'ITER-09 · 漫画网点 Risograph（半调网点 + 青红偏色叠印）', c1: '#ff1e6e', c2: '#00d4ff' },
  { id: '10', group: 'creative', short: '电子墨水', note: '抖动点阵纸面 · 黑白反相', title: 'ITER-10 · 电子墨水 E-Ink（点阵抖动 + 极简纸感反相）', c1: '#141412', c2: '#e8e8e0' },
  { id: '11', group: 'creative', short: '暗房胶片', note: '35mm齿孔边框 · 琥珀暗房', title: 'ITER-11 · 35mm 暗房胶片接触印相（齿孔底片 + 琥珀安全灯）', c1: '#ff9500', c2: '#141311' },
  { id: '12', group: 'creative', short: '磁带终端', note: '80年代米灰壳 · 琥珀扫描CRT', title: 'ITER-12 · 磁带未来主义 CRT（米灰塑壳 + 琥珀扫描线荧光屏）', c1: '#ffb000', c2: '#d8d3c2' },
  { id: '13', group: 'creative', short: '热成像仪', note: 'FLIR红外光谱 · 暗紫热力', title: 'ITER-13 · FLIR 红外热成像仪（连续热谱光带 + 暗紫光学舱）', c1: '#ff1e8a', c2: '#ffb800' },
  { id: '14', group: 'creative', short: '青花瓷建', note: '内嵌青花双框 · 朱砂印章', title: 'ITER-14 · 青花瓷建筑画报（宣纸钴蓝双框 + 朱砂印章）', c1: '#0d3b8e', c2: '#c92a1d' },
];

const VALID_ITERS = new Set<string>(ITERATIONS.map(i => i.id));

function readInitialIteration(): IterationId {
  try {
    const q = new URLSearchParams(window.location.search).get('iter');
    const norm = q ? q.padStart(2, '0') : '';
    if (VALID_ITERS.has(norm)) return norm as IterationId;
    const saved = window.localStorage.getItem('aurora.nova.iter');
    if (saved && VALID_ITERS.has(saved)) return saved as IterationId;
  } catch { /* ignore */ }
  return '01';
}

const TIMEOUT = 15000;
const DEBOUNCE = 300;
const emptyState: State = { materials: [], quotes: [], suppliers: [], projects: [], documents: [], drawings: [], sources: [], audit: [], capabilities: {} };
const money = (v: string | null | undefined) => v == null ? '待完整计价' : `¥${Number(v).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const qty = (v: string | null | undefined) => v == null ? '待确认' : Number(v).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
const pricingKey = (v: Changes | null) => v ? JSON.stringify([v.measurements, v.assignments, v.budget]) : '';
const errorText = (e: unknown) => {
  const m = e instanceof Error ? e.message : String(e);
  return /Failed to fetch|Load failed|NetworkError/i.test(m) ? '本地服务连接失败，草稿已保留。' : m;
};
const defaultWall = (): RoomWallConfig => ({ enabled: true, materialId: DEFAULT_WALL_MATERIAL_ID, heightM: 2.8, openingDeductionM2: 2.1, detailId: DEFAULT_WALL_FLOOR_DETAIL_ID });
const defaultSplice = (sec: string): RoomSpliceConfig => ({ enabled: false, axis: 'x', ratio: 0.55, secondaryMaterialId: sec, detailId: DEFAULT_FLOOR_SPLICE_DETAIL_ID });
const MODES: { id: Mode; label: string; icon: typeof Layers3; key: string }[] = [
  { id: 'plan', label: '算量', icon: Layers3, key: '1' },
  { id: 'compare', label: '比选', icon: ScanSearch, key: '2' },
  { id: 'discover', label: '搜材', icon: Sparkles, key: '3' },
];

function boxesLine(snap: FastCalcSnapshot | null, result: Result | null, scheme: 'baseline' | 'replacement') {
  if (snap) {
    const s = snap[scheme];
    return s.totalBoxes == null || s.totalPurchaseQty == null ? '含未知包装' : `${Math.round(s.totalBoxes)} 箱 · ${s.totalPurchaseQty.toFixed(1)} m²`;
  }
  if (!result) return '';
  const groups = result[scheme].computed.estimate.groups as Array<{ pack_count?: string | null; purchase_quantity?: string | null }>;
  let boxes = 0, purchase = 0;
  for (const g of groups) { if (g.pack_count == null || g.purchase_quantity == null) return '含未知包装'; boxes += Number(g.pack_count); purchase += Number(g.purchase_quantity); }
  return groups.length ? `${Math.round(boxes)} 箱 · ${purchase.toFixed(1)} m²` : '';
}

export default function NovaApp() {
  const [target, setTarget] = useState<StudyTarget>({ kind: 'legacy' });
  const [studies, setStudies] = useState<StudyListItem[]>([]);
  const [saved, setSaved] = useState<Result | null>(null);
  const [draft, setDraft] = useState<Changes | null>(null);
  const [preview, setPreview] = useState<Result | null>(null);
  const [liveSnapshot, setLiveSnapshot] = useState<FastCalcSnapshot | null>(null);
  const [sync, setSync] = useState<Sync>('idle');
  const [state, setState] = useState<State>(emptyState);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(false);
  const [uncertain, setUncertain] = useState<{ revision: number; changes: Changes } | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [available, setAvailable] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const [scheme, setScheme] = useState<'baseline' | 'replacement'>('replacement');
  const [area, setArea] = useState('');
  const [budget, setBudget] = useState('');
  const [formError, setFormError] = useState('');
  const [mode, setMode] = useState<Mode>('plan');
  const [iteration, setIteration] = useState<IterationId>(readInitialIteration);
  const [iterMenuOpen, setIterMenuOpen] = useState(false);
  const [presentation, setPresentation] = useState(false);

  const selectIteration = useCallback((id: IterationId) => {
    setIteration(id);
    try {
      window.localStorage.setItem('aurora.nova.iter', id);
      const url = new URL(window.location.href);
      url.searchParams.set('iter', id);
      window.history.replaceState(null, '', url.toString());
    } catch { /* ignore */ }
  }, []);

  const stepIteration = useCallback((delta: number) => {
    const idx = ITERATIONS.findIndex(x => x.id === iteration);
    const next = ITERATIONS[(idx + delta + ITERATIONS.length) % ITERATIONS.length];
    if (next) selectIteration(next.id);
  }, [iteration, selectIteration]);
  const [ledger3D, setLedger3D] = useState(false);
  const [pinned, setPinned] = useState<string[]>([]);
  const [pool, setPool] = useState<NovaCard[]>([]);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdQuery, setCmdQuery] = useState('');
  const [cmdIndex, setCmdIndex] = useState(0);
  const [pointsByZone, setPointsByZone] = useState<Record<string, Point2D[]>>({});
  const [scaleMultiplier, setScaleMultiplier] = useState(1);
  const [roomWalls, setRoomWalls] = useState<Record<string, RoomWallConfig>>({});
  const [roomSplices, setRoomSplices] = useState<Record<string, RoomSpliceConfig>>({});

  const opCtrl = useRef<AbortController | null>(null);
  const previewCtrl = useRef<AbortController | null>(null);
  const previewTimer = useRef<number | null>(null);
  const seq = useRef(0);
  const loadSeq = useRef(0);
  const mutation = useRef(false);
  const liveTimer = useRef<number | null>(null);
  const cmdOpenerRef = useRef<HTMLElement | null>(null);
  const cmdDialogRef = useRef<HTMLDivElement>(null);
  const hotkeyRef = useRef<(e: KeyboardEvent) => void>(() => {});

  const openCmd = useCallback((opener?: HTMLElement | null) => {
    cmdOpenerRef.current = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setCmdOpen(true);
    setCmdQuery('');
    setCmdIndex(0);
  }, []);

  const closeCmd = useCallback(() => {
    setCmdOpen(false);
    window.requestAnimationFrame(() => cmdOpenerRef.current?.focus());
  }, []);

  // 60fps direct-DOM targets
  const ledgerRef = useRef<HTMLElement>(null);
  const totalAreaRef = useRef<HTMLSpanElement>(null);
  const zoneAreaRefs = useRef<Record<string, HTMLElement | null>>({});
  const baselineRef = useRef<HTMLElement>(null);
  const replacementRef = useRef<HTMLElement>(null);
  const diffLabelRef = useRef<HTMLSpanElement>(null);
  const diffRef = useRef<HTMLElement>(null);
  const addonRef = useRef<HTMLElement>(null);
  const grandRef = useRef<HTMLElement>(null);
  const budgetStatusRef = useRef<HTMLSpanElement>(null);
  const budgetBarRef = useRef<HTMLSpanElement>(null);
  const mixFloorBarRef = useRef<HTMLSpanElement>(null);
  const mixWallBarRef = useRef<HTMLSpanElement>(null);
  const mixDetailBarRef = useRef<HTMLSpanElement>(null);
  const mixFloorPctRef = useRef<HTMLElement>(null);
  const mixWallPctRef = useRef<HTMLElement>(null);
  const mixDetailPctRef = useRef<HTMLElement>(null);
  const calcRef = useRef<HTMLSpanElement>(null);
  const boxesRef = useRef<HTMLSpanElement>(null);
  const areaInputRef = useRef<HTMLInputElement>(null);

  const workspace: Workspace = target.kind === 'confirmed' ? target.workspace : 'demo';
  const isConfirmed = saved?.study.kind === 'confirmed_workbench_study';
  const draftKey = pricingKey(draft);
  const pricingDirty = !!saved && draftKey !== pricingKey(saved.study.changes);
  // Focusing a different zone is pure navigation, never an unsaved mutation
  const dirty = pricingDirty;
  const current = pricingDirty ? preview : saved;
  const selectedId = draft?.selected_zone ?? '';
  const source = saved?.study.source;
  const zone = source?.zones.find(z => z.id === selectedId);
  const measurement = draft?.measurements[selectedId];
  const areaDirty = !!measurement && area.trim() !== formatAreaDisplay(measurement.quantity);
  const budgetDirty = budget !== (draft?.budget ?? '');
  const hasDraft = dirty || areaDirty || budgetDirty;
  const hasGeometryEdits = Object.keys(pointsByZone).length > 0 || Math.abs(scaleMultiplier - 1) > 1e-4 || Object.values(roomSplices).some(s => s.enabled);

  const selectedIdRef = useRef(selectedId); selectedIdRef.current = selectedId;
  const draftRef = useRef(draft); draftRef.current = draft;
  const wallsRef = useRef(roomWalls); wallsRef.current = roomWalls;
  const splicesRef = useRef(roomSplices); splicesRef.current = roomSplices;
  const scaleRef = useRef(scaleMultiplier); scaleRef.current = scaleMultiplier;
  const schemeRef = useRef(scheme); schemeRef.current = scheme;
  const liveAreas = useRef<Record<string, number | null>>({});

  // Auto-dismiss transient notices so the canvas stays clean
  useEffect(() => {
    if (!notice || error) return;
    const t = window.setTimeout(() => setNotice(''), 2600);
    return () => clearTimeout(t);
  }, [notice, error]);

  useEffect(() => {
    if (mode !== 'compare' && presentation) setPresentation(false);
  }, [mode, presentation]);

  useEffect(() => {
    if (!draft) return;
    const next: Record<string, number | null> = {};
    for (const [zid, m] of Object.entries(draft.measurements)) {
      next[zid] = m.confirmed && m.quantity != null && m.quantity !== '' ? Number(m.quantity) : null;
      const el = zoneAreaRefs.current[zid];
      if (el) el.textContent = qty(m.quantity);
    }
    liveAreas.current = next;
  }, [draft]);

  const baseScaleFactor = useMemo(() => {
    const drawingId = source?.zones.find(z => z.drawing_id)?.drawing_id;
    if (!drawingId) return null;
    const live = state.drawings.find(d => d.id === drawingId);
    if (live?.scale_factor && Number(live.scale_factor) > 0) return Number(live.scale_factor);
    const frozen = saved?.study.provenance?.drawings?.find(d => d.id === drawingId);
    return frozen?.scale_factor && Number(frozen.scale_factor) > 0 ? Number(frozen.scale_factor) : null;
  }, [source, state.drawings, saved]);
  const activeScale = (baseScaleFactor ?? 0.0254) * scaleMultiplier;

  const selections = useMemo(() => saved?.study.selections ? Object.entries(saved.study.selections).map(([key, s]) => ({ key, ...s })) : [], [saved?.study.selections]);
  const materials = useMemo(() => source?.materials.filter(m => m.id.startsWith('poc-tile-')) ?? [], [source]);

  const floorCandidates: FloorCandidateRef[] = useMemo(() => isConfirmed
    ? selections.map(s => ({ id: s.key, name: s.material.name, packSize: s.material.pack_size ? Number(s.material.pack_size) : null, unitPrice: s.quote?.unit_price ? Number(s.quote.unit_price) : null, color: s.material.color || '#6B859E' }))
    : materials.map(m => {
      const q = source?.quotes.find(i => i.material_id === m.id);
      return { id: m.id, name: m.name, packSize: m.pack_size ? Number(m.pack_size) : null, unitPrice: q?.unit_price ? Number(q.unit_price) : null, color: AUTHENTIC_TILE_COLORS[m.id] ?? (m.color || '#8E9094') };
    }), [isConfirmed, selections, materials, source]);
  const floorCandidatesRef = useRef(floorCandidates); floorCandidatesRef.current = floorCandidates;

  const studyCards = useMemo<NovaCard[]>(() => {
    if (isConfirmed) {
      return selections.map(s => ({
        id: s.key, applyToken: s.key, domain: 'floor', sourceKind: 'study_frozen', brand: '工作台冻结快照',
        name: s.material.name, sku: s.material.sku || s.material.id.slice(0, 8), materialType: s.material.category || '地面材料',
        spec: s.material.spec || '见工作台规格', thickness: '见产品规格书',
        packSizeM2: s.material.pack_size ? Number(s.material.pack_size) : null,
        packUnit: s.material.pack_size ? `${s.material.pack_size} m²/${s.material.pack_unit || '箱'}` : '包装待核',
        unitPrice: s.quote?.unit_price ? Number(s.quote.unit_price) : null, priceBasis: s.quote ? `冻结报价 v${s.quote.revision}` : '报价待补',
        color: s.material.color || '#6B859E', imageUrl: s.material.image_url || undefined,
        fireClass: s.material.category === 'tile' || s.material.category === 'stone' ? 'A' : 'B1', fireEvidence: 'category_baseline',
        slipGrade: 'unknown', slipEvidence: 'unknown', slipRating: '未核验', fireRating: '未核验',
        wearAndJoint: s.material.notes || '以冻结工作台规格为准。', recommendedDetailId: 'dt-fl-01', notes: s.material.notes || '',
        sources: [{ title: `工作台冻结快照 · ${s.material.name} v${s.material.revision}`, date: saved?.study.source.as_of, kind: '冻结快照' }],
      }));
    }
    return materials.map(m => {
      const q = source?.quotes.find(i => i.material_id === m.id);
      return {
        id: m.id, applyToken: m.id, domain: 'floor', sourceKind: 'study_mock', brand: '材研模拟基准', name: m.name, sku: m.sku,
        materialType: '哑光瓷砖', spec: m.spec || '600 × 600 mm', thickness: '9.5 mm',
        packSizeM2: m.pack_size ? Number(m.pack_size) : 1.44, packUnit: '1.44 m²/箱 (4片/箱)',
        unitPrice: q ? Number(q.unit_price) : null, priceBasis: q ? '模拟含税参考价' : '报价待补 · 不以 ¥0 替代',
        color: AUTHENTIC_TILE_COLORS[m.id] ?? (m.color || '#8E9094'), imageUrl: m.image_url || undefined,
        fireClass: 'A', fireEvidence: 'category_baseline',
        slipGrade: m.id === 'poc-tile-04' ? 'R11' : 'R10', slipEvidence: 'category_baseline',
        slipRating: m.id === 'poc-tile-04' ? 'R11' : 'R10', fireRating: 'A 级不燃',
        wearAndJoint: JOINT_NOTES[m.id] ?? (m.notes || '模拟候选，性能待现场封样核验。'),
        recommendedDetailId: m.id === 'poc-tile-02' ? 'dt-fl-02' : 'dt-fl-01', notes: m.notes || '',
        sources: [{ title: q?.locator || `${saved?.study.catalog_version ?? 'MOCK'} / ${m.sku}`, date: q?.quoted_on || '2026-10-10', kind: '模拟基准' }],
      };
    });
  }, [isConfirmed, selections, materials, source, saved]);
  const allCards = useMemo(() => [...studyCards, ...pool.filter(p => !studyCards.some(s => s.id === p.id))], [studyCards, pool]);

  const wallPolys = useMemo(() => {
    const map: Record<string, Point2D[]> = {};
    for (const z of source?.zones ?? []) if (z.points?.length) map[z.id] = z.points as Point2D[];
    return map;
  }, [source]);
  const wallPolysRef = useRef(wallPolys); wallPolysRef.current = wallPolys;
  const zoneIds = useMemo(() => (source?.zones ?? []).map(z => z.id), [source]);
  const zoneIdsRef = useRef(zoneIds); zoneIdsRef.current = zoneIds;

  const locked = useMemo(() => {
    const base = current ?? saved;
    return base && draft ? buildLockedConstants(base, draft, baseScaleFactor) : null;
  }, [saved, current, draft?.assignments, draft?.budget, baseScaleFactor]);
  const lockedRef = useRef(locked); lockedRef.current = locked;

  useEffect(() => {
    if (!saved?.study) return;
    const key = `aurora.spatial.v1.${saved.study.id}`;
    const sec = isConfirmed ? (selections[1]?.key ?? selections[0]?.key ?? '') : 'poc-tile-02';
    let rw: Record<string, RoomWallConfig> | null = null, rs: Record<string, RoomSpliceConfig> | null = null;
    try { const raw = localStorage.getItem(key); if (raw) { const p = JSON.parse(raw); rw = p.walls ?? null; rs = p.splices ?? null; } } catch { /* ignore */ }
    const w: Record<string, RoomWallConfig> = {}, s: Record<string, RoomSpliceConfig> = {};
    for (const z of saved.study.source.zones) { w[z.id] = rw?.[z.id] ?? defaultWall(); s[z.id] = rs?.[z.id] ?? defaultSplice(sec); }
    setRoomWalls(w); setRoomSplices(s);
  }, [saved?.study.id]);
  useEffect(() => {
    if (!saved?.study.id || !Object.keys(roomWalls).length) return;
    try { localStorage.setItem(`aurora.spatial.v1.${saved.study.id}`, JSON.stringify({ walls: roomWalls, splices: roomSplices })); } catch { /* ignore */ }
  }, [saved?.study.id, roomWalls, roomSplices]);

  const refreshStudies = useCallback(async () => {
    try {
      const [l, d] = await Promise.all([
        request<Omit<StudyListItem, 'workspace'>[]>('local', 'poc/studies', 'GET'),
        request<Omit<StudyListItem, 'workspace'>[]>('demo', 'poc/studies', 'GET'),
      ]);
      setStudies([...l.map(i => ({ ...i, workspace: 'local' as Workspace })), ...d.map(i => ({ ...i, workspace: 'demo' as Workspace }))]);
    } catch { /* keep */ }
  }, []);

  function beginOp() {
    const c = new AbortController();
    opCtrl.current?.abort();
    opCtrl.current = c;
    return { signal: c.signal, timeoutMs: TIMEOUT };
  }
  function adopt(data: Result) {
    seq.current++;
    previewCtrl.current?.abort();
    if (previewTimer.current !== null) { clearTimeout(previewTimer.current); previewTimer.current = null; }
    setUncertain(null); setSaved(data); setDraft(structuredClone(data.study.changes)); setPreview(null); setLiveSnapshot(null);
    setSync('idle'); setPointsByZone({}); setScaleMultiplier(1); setBudget(data.study.changes.budget ?? ''); setError(''); setFormError(''); setPending(false);
  }

  async function load(t: StudyTarget = target) {
    if (mutation.current) return;
    const ws: Workspace = t.kind === 'confirmed' ? t.workspace : 'demo';
    const s = ++loadSeq.current;
    const opts = beginOp();
    setLoading(true); setError('');
    try {
      const path = t.kind === 'confirmed' ? `poc/studies/${t.studyId}` : 'poc';
      const [data, catalog] = await Promise.all([
        request<Result | { study: null; source_available: boolean }>(ws, path, 'GET', undefined, opts),
        request<State>(ws, 'state', 'GET', undefined, opts),
      ]);
      if (s !== loadSeq.current) return;
      setState(catalog);
      if (data.study) adopt(data as Result);
      else { setSaved(null); setDraft(null); setAvailable((data as { source_available: boolean }).source_available); }
      void refreshStudies();
    } catch (e) { if (s === loadSeq.current) setError(errorText(e)); }
    finally { if (s === loadSeq.current) setLoading(false); }
  }

  useEffect(() => {
    void load(target);
    return () => { seq.current++; loadSeq.current++; opCtrl.current?.abort(); previewCtrl.current?.abort(); if (previewTimer.current !== null) clearTimeout(previewTimer.current); };
  }, [target.kind, target.kind === 'confirmed' ? target.workspace : '', target.kind === 'confirmed' ? target.studyId : '']);

  useEffect(() => { setArea(formatAreaDisplay(measurement?.quantity)); setFormError(''); }, [selectedId, measurement]);

  // Authoritative Decimal preview (300ms debounce, never during drag)
  useEffect(() => {
    if (!saved || !draft || !pricingDirty) { setPending(false); setPreview(null); if (!pricingDirty) setLiveSnapshot(null); return; }
    const s = ++seq.current;
    const c = new AbortController();
    previewCtrl.current = c;
    setPending(true); setSync('syncing'); setError('');
    const path = target.kind === 'confirmed' ? `poc/studies/${target.studyId}/preview` : 'poc/preview';
    const timer = window.setTimeout(() => {
      previewTimer.current = null;
      if (c.signal.aborted) return;
      request<Result>(workspace, path, 'POST', { expected_revision: saved.study.revision, changes: draft }, { signal: c.signal, timeoutMs: TIMEOUT })
        .then(d => { if (s === seq.current) { setPreview(d); setLiveSnapshot(null); setPending(false); setSync('synced'); } })
        .catch(e => { if (s === seq.current) { setError(errorText(e)); setPending(false); setSync('idle'); } });
    }, DEBOUNCE);
    previewTimer.current = timer;
    return () => { clearTimeout(timer); if (previewTimer.current === timer) previewTimer.current = null; seq.current++; c.abort(); };
  }, [draftKey, saved, pricingDirty, attempt, target]);

  const spatial = useMemo<SpatialCompositeSnapshot>(() => {
    const primary = current
      ? (current.replacement.computed.estimate.total != null ? Number(current.replacement.computed.estimate.total) : null)
      : liveSnapshot ? liveSnapshot.replacement.total : (saved?.replacement.computed.estimate.total != null ? Number(saved.replacement.computed.estimate.total) : null);
    const known = current ? Number(current.replacement.computed.estimate.known_subtotal ?? 0)
      : liveSnapshot ? liveSnapshot.replacement.knownSubtotal : Number(saved?.replacement.computed.estimate.known_subtotal ?? 0);
    return evaluateSpatialComposite({
      primaryFloorTotal: primary, primaryFloorKnownSubtotal: known,
      budget: draft?.budget != null && draft.budget !== '' ? Number(draft.budget) : null,
      zoneIds, wallPolygonsByZone: wallPolys, primaryAreasByZone: liveAreas.current, metersPerUnit: activeScale,
      roomWalls, roomSplices, floorCandidates,
    });
  }, [current, liveSnapshot, saved, draft?.budget, zoneIds, wallPolys, activeScale, roomWalls, roomSplices, floorCandidates]);

  const computeCostMix = (sp: SpatialCompositeSnapshot) => {
    const floor = Math.max(0, (sp.primaryFloorTotal ?? 0) + (sp.spliceFloorCost ?? 0));
    const wall = Math.max(0, sp.wallMaterialCost ?? 0);
    const detail = Math.max(0, sp.totalDetailCost);
    const sum = floor + wall + detail;
    if (sum <= 0) return { floorW: 0, wallW: 0, detailW: 0, floorPct: 0, wallPct: 0, detailPct: 0 };
    const floorW = (floor / sum) * 100;
    const wallW = (wall / sum) * 100;
    const detailW = Math.max(0, 100 - floorW - wallW);
    const floorPct = Math.round(floorW);
    const wallPct = Math.min(100 - floorPct, Math.round(wallW));
    const detailPct = Math.max(0, 100 - floorPct - wallPct);
    return { floorW, wallW, detailW, floorPct, wallPct, detailPct };
  };

  const paintBudget = (total: number | null, budgetNum: number | null | undefined, gap: number | null) => {
    if (budgetStatusRef.current) {
      budgetStatusRef.current.textContent = budgetNum == null ? '未设预算' : gap == null ? '费用不完整' : `${gap < 0 ? '超出' : '余量'} ${formatMoneyFast(Math.abs(gap))}`;
      budgetStatusRef.current.classList.toggle('is-over', gap != null && gap < 0);
    }
    if (budgetBarRef.current) {
      const pct = budgetNum && total != null ? Math.min(100, (total / budgetNum) * 100) : 0;
      budgetBarRef.current.style.width = `${pct}%`;
      budgetBarRef.current.classList.toggle('is-over', gap != null && gap < 0);
    }
  };

  const paint = useCallback((snap: FastCalcSnapshot, sp: SpatialCompositeSnapshot) => {
    if (totalAreaRef.current) totalAreaRef.current.textContent = formatQtyFast(snap.replacement.area, 2);
    for (const [zid, v] of Object.entries(snap.zoneAreas)) { const el = zoneAreaRefs.current[zid]; if (el) el.textContent = formatQtyFast(v, 2); }
    const selVal = snap.zoneAreas[selectedIdRef.current];
    if (areaInputRef.current && selVal != null) areaInputRef.current.value = formatAreaDisplay(formatAreaForBackend(selVal));
    if (baselineRef.current) baselineRef.current.textContent = formatMoneyFast(snap.baseline.total);
    if (replacementRef.current) replacementRef.current.textContent = formatMoneyFast(snap.replacement.total);
    if (diffLabelRef.current) diffLabelRef.current.textContent = snap.difference == null ? '差额' : snap.difference <= 0 ? '较基准节省' : '较基准增加';
    if (diffRef.current) { diffRef.current.textContent = snap.difference == null ? '待计价' : formatMoneyFast(Math.abs(snap.difference)); diffRef.current.dataset.tone = snap.difference == null ? '' : snap.difference <= 0 ? 'good' : 'bad'; }
    if (addonRef.current) addonRef.current.textContent = formatMoneyFast(sp.totalAddonCost);
    if (grandRef.current) grandRef.current.textContent = formatMoneyFast(sp.grandTotal);
    paintBudget(sp.grandTotal, lockedRef.current?.budget, sp.grandBudgetGap);
    const mix = computeCostMix(sp);
    if (mixFloorBarRef.current) mixFloorBarRef.current.style.width = `${mix.floorW}%`;
    if (mixWallBarRef.current) mixWallBarRef.current.style.width = `${mix.wallW}%`;
    if (mixDetailBarRef.current) mixDetailBarRef.current.style.width = `${mix.detailW}%`;
    if (mixFloorPctRef.current) mixFloorPctRef.current.textContent = `${mix.floorPct}%`;
    if (mixWallPctRef.current) mixWallPctRef.current.textContent = `${mix.wallPct}%`;
    if (mixDetailPctRef.current) mixDetailPctRef.current.textContent = `${mix.detailPct}%`;
    if (boxesRef.current) boxesRef.current.textContent = boxesLine(snap, null, schemeRef.current);
    if (calcRef.current) calcRef.current.textContent = `实时 · ${snap.computeMs.toFixed(2)} ms`;
    ledgerRef.current?.classList.add('is-live');
    if (liveTimer.current !== null) clearTimeout(liveTimer.current);
    liveTimer.current = window.setTimeout(() => ledgerRef.current?.classList.remove('is-live'), 700);
  }, []);

  const onFrame = useCallback((frame: LiveGeometryFrame) => {
    const c = lockedRef.current;
    if (!c) return;
    if (previewTimer.current !== null) { clearTimeout(previewTimer.current); previewTimer.current = null; }
    previewCtrl.current?.abort();
    let areas: Record<string, number | null>;
    let splices = splicesRef.current;
    let scale = (c.metersPerUnit || 0.0254) * scaleRef.current;
    if (frame.kind === 'vertex') { areas = { ...liveAreas.current, [frame.zoneId]: frame.areaM2 }; scale = frame.scaleFactor; }
    else if (frame.kind === 'splice') {
      areas = { ...liveAreas.current, [frame.zoneId]: frame.primaryAreaM2 }; scale = frame.scaleFactor;
      const prev = splicesRef.current[frame.zoneId];
      if (prev) splices = { ...splicesRef.current, [frame.zoneId]: { ...prev, ratio: frame.ratio } };
    } else { areas = { ...liveAreas.current, ...frame.areasByZone }; scale = frame.scaleFactor; }
    liveAreas.current = areas;
    const snap = evaluateFastCalc(c, areas);
    paint(snap, evaluateSpatialComposite({
      primaryFloorTotal: snap.replacement.total, primaryFloorKnownSubtotal: snap.replacement.knownSubtotal, budget: c.budget,
      zoneIds: zoneIdsRef.current, wallPolygonsByZone: wallPolysRef.current, primaryAreasByZone: areas, metersPerUnit: scale,
      roomWalls: wallsRef.current, roomSplices: splices, floorCandidates: floorCandidatesRef.current,
    }));
  }, [paint]);

  const onCommit = useCallback((commit: LiveGeometryCommit) => {
    const d = draftRef.current, c = lockedRef.current;
    if (!d || !c) return;
    const ms = { ...d.measurements };
    const areas = { ...liveAreas.current };
    if (commit.kind === 'vertex') {
      setPointsByZone(p => ({ ...p, [commit.zoneId]: commit.points }));
      const f = formatAreaForBackend(commit.areaM2);
      areas[commit.zoneId] = Number(f);
      ms[commit.zoneId] = { quantity: f, confirmed: true, note: commit.noteOverride || '墙体边界内实时收缩试算' };
    } else if (commit.kind === 'splice') {
      setRoomSplices(p => { const cur = p[commit.zoneId]; return cur ? { ...p, [commit.zoneId]: { ...cur, ratio: commit.ratio } } : p; });
      const f = formatAreaForBackend(commit.primaryAreaM2);
      areas[commit.zoneId] = Number(f);
      ms[commit.zoneId] = { quantity: f, confirmed: true, note: `拼接主材区 ${Math.round(commit.ratio * 100)}%` };
    } else {
      setScaleMultiplier(commit.scaleMultiplier);
      for (const [zid, a] of Object.entries(commit.areasByZone)) {
        if (ms[zid]) { const f = formatAreaForBackend(a); areas[zid] = Number(f); ms[zid] = { quantity: f, confirmed: true, note: `比例尺 ${commit.scaleMultiplier.toFixed(2)}×` }; }
      }
    }
    liveAreas.current = areas;
    setLiveSnapshot(evaluateFastCalc(c, areas));
    setSync('syncing'); setError(''); setNotice('');
    setDraft({ ...d, measurements: ms });
  }, []);

  const onResetGeometry = useCallback(() => {
    if (!saved || !draft) return;
    setPointsByZone({}); setScaleMultiplier(1);
    setRoomSplices(p => Object.fromEntries(Object.entries(p).map(([k, v]) => [k, { ...v, enabled: false }])));
    setLiveSnapshot(null); setSync('idle');
    setDraft({ ...draft, measurements: structuredClone(saved.study.changes.measurements) });
    setNotice('几何已复位到原始图纸');
  }, [saved, draft]);

  function change(next: Changes) {
    if (pricingKey(next) !== draftKey) { seq.current++; setPreview(null); setPending(true); setSync('syncing'); }
    setError(''); setNotice(''); setDraft(next);
  }

  function updateSplice(patch: Partial<RoomSpliceConfig>) {
    if (!selectedId || !draft || !zone?.points?.length) return;
    const fallbackSec = floorCandidates.find(c => c.id !== draft.assignments[selectedId])?.id ?? floorCandidates[0]?.id ?? '';
    const nextCfg: RoomSpliceConfig = { ...(roomSplices[selectedId] ?? defaultSplice(fallbackSec)), ...patch };
    setRoomSplices(prev => ({ ...prev, [selectedId]: nextCfg }));
    const wallPoly = zone.points as Point2D[];
    const nextMeasurements = { ...draft.measurements };
    if (nextCfg.enabled) {
      const split = clipPolygonByAxis(wallPoly, nextCfg.axis, nextCfg.ratio);
      const formatted = formatAreaForBackend(polygonAreaM2(split.primary, activeScale));
      nextMeasurements[selectedId] = { quantity: formatted, confirmed: true, note: `拼接主材区 ${Math.round(nextCfg.ratio * 100)}%` };
      if (lockedRef.current) setLiveSnapshot(evaluateFastCalc(lockedRef.current, { ...liveAreas.current, [selectedId]: Number(formatted) }));
      change({ ...draft, measurements: nextMeasurements });
    } else if (patch.enabled === false) {
      const savedQty = saved?.study.changes.measurements[selectedId]?.quantity;
      const restored = Math.abs(scaleMultiplier - 1) < 1e-4 && savedQty ? savedQty : formatAreaForBackend(polygonAreaM2(wallPoly, activeScale));
      nextMeasurements[selectedId] = { quantity: restored, confirmed: true, note: '恢复整室墙内地面面积' };
      change({ ...draft, measurements: nextMeasurements });
    }
  }

  async function create() {
    if (mutation.current) return;
    mutation.current = true; setBusy(true); setError('');
    try { adopt(await request<Result>('demo', 'poc', 'POST', undefined, beginOp())); }
    catch (e) { setError(errorText(e)); }
    finally { mutation.current = false; setBusy(false); }
  }

  async function save() {
    if (!saved || !draft || loading || !dirty || !current || pending || areaDirty || budgetDirty || mutation.current || uncertain) return;
    const sent = { revision: saved.study.revision, changes: structuredClone(draft) };
    mutation.current = true; setBusy(true); setError('');
    const path = target.kind === 'confirmed' ? `poc/studies/${target.studyId}` : 'poc';
    try {
      const data = await request<Result>(workspace, path, 'PATCH', { expected_revision: sent.revision, changes: sent.changes }, beginOp());
      adopt(data); setNotice(`已保存 v${data.study.revision}`); void refreshStudies();
    } catch (e) {
      if (!(e instanceof HttpError) || e.status === 409 || e.status >= 500) { setUncertain(sent); setError('保存回执未确认，请核对。'); }
      else setError(errorText(e));
    } finally { mutation.current = false; setBusy(false); }
  }

  async function verifySave() {
    if (!uncertain || mutation.current) return;
    mutation.current = true; setBusy(true);
    const path = target.kind === 'confirmed' ? `poc/studies/${target.studyId}` : 'poc';
    try {
      const data = await request<Result | { study: null }>(workspace, path, 'GET', undefined, beginOp());
      if (data.study && same(data.study.changes, uncertain.changes)) { adopt(data as Result); setNotice(`已核对 v${data.study.revision}`); }
      else { setUncertain(null); setError(''); setNotice('草稿保留，可重新保存。'); }
    } catch (e) { setError(errorText(e)); }
    finally { mutation.current = false; setBusy(false); }
  }

  function revert() { if (saved && !uncertain) { adopt(saved); setNotice('已撤销未保存修改'); } }

  function selectZone(id: string) {
    if (!draft || busy || loading || uncertain) return;
    if (areaDirty) { setFormError('请先确认或按 Esc 还原当前面积'); return; }
    setDraft({ ...draft, selected_zone: id });
  }

  function confirmArea() {
    if (!draft || !zone || uncertain) return;
    const trimmed = area.trim();
    if (!/^\d+(\.\d{1,12})?$/.test(trimmed) || Number(trimmed) <= 0 || Number(trimmed) > 1000000) { setFormError('请输入有效面积'); return; }
    setFormError('');
    if (lockedRef.current) setLiveSnapshot(evaluateFastCalc(lockedRef.current, { ...liveAreas.current, [selectedId]: Number(trimmed) }));
    change({ ...draft, measurements: { ...draft.measurements, [selectedId]: { quantity: trimmed, confirmed: true, note: measurement?.note || '手动输入净面积' } } });
  }

  function confirmBudget() {
    if (!draft || uncertain) return;
    if (budget && (!/^\d+(\.\d{1,2})?$/.test(budget) || Number(budget) > 1e9)) { setFormError('请输入有效预算'); return; }
    setFormError('');
    change({ ...draft, budget: budget || null });
  }

  async function exportCsv() {
    if (!saved || hasDraft || mutation.current || uncertain) return;
    mutation.current = true; setBusy(true);
    const url = target.kind === 'confirmed'
      ? `/api/poc/studies/${target.studyId}/export?workspace=${target.workspace}&expected_revision=${saved.study.revision}`
      : `/api/poc/export?expected_revision=${saved.study.revision}`;
    try {
      const blob = await withRequestDeadline(async signal => { const r = await fetch(url, { signal }); if (!r.ok) throw new Error('导出失败'); return r.blob(); }, beginOp());
      const a = document.createElement('a');
      const href = URL.createObjectURL(blob);
      a.href = href; a.download = `Aurora-v${saved.study.revision}.csv`; a.click();
      setTimeout(() => URL.revokeObjectURL(href), 5000);
    } catch (e) { setError(errorText(e)); }
    finally { mutation.current = false; setBusy(false); }
  }

  const ctx: Context = { state, workspace, run: async a => a(), reload: async () => {}, navigate: () => {}, edit: () => {}, importData: () => {} };
  const assignedKey = isConfirmed
    ? (scheme === 'baseline' ? saved?.study.baseline_assignments?.[selectedId] : draft?.assignments[selectedId])
    : (scheme === 'baseline' ? 'poc-tile-01' : draft?.assignments[selectedId]);
  const currentCard = allCards.find(c => c.applyToken === assignedKey || c.id === assignedKey) ?? null;
  const zoneAreaNum = measurement?.quantity != null ? Number(measurement.quantity) : null;
  const wasteRate = Number(zone?.waste_rate ?? 0);
  const scene = (current ?? saved)?.[scheme];
  const selectedWall = roomWalls[selectedId] ?? defaultWall();
  const selectedSplice = roomSplices[selectedId] ?? defaultSplice(floorCandidates[1]?.id ?? floorCandidates[0]?.id ?? '');

  const hasFast = !current && liveSnapshot !== null;
  const displayArea = current ? qty(current.replacement.computed.area) : hasFast ? formatQtyFast(liveSnapshot!.replacement.area, 2) : qty(saved?.replacement.computed.area);
  const displayBaseline = current ? money(current.baseline.computed.estimate.total) : hasFast ? formatMoneyFast(liveSnapshot!.baseline.total) : '重算中…';
  const displayReplacement = current ? money(current.replacement.computed.estimate.total) : hasFast ? formatMoneyFast(liveSnapshot!.replacement.total) : '重算中…';
  const rawDiff = current ? (current.difference != null ? Number(current.difference) : null) : hasFast ? liveSnapshot!.difference : undefined;
  const grandGap = spatial.grandBudgetGap;
  const budgetNum = draft?.budget ? Number(draft.budget) : null;
  const budgetPct = budgetNum && spatial.grandTotal != null ? Math.min(100, (spatial.grandTotal / budgetNum) * 100) : 0;
  const costMix = computeCostMix(spatial);

  const canSave = dirty && !pending && !!current && !busy && !loading && !areaDirty && !budgetDirty && !error && !uncertain;
  const canExport = !!saved && !hasDraft && !busy && !loading && !uncertain;
  const editLocked = busy || loading || !!uncertain || areaDirty || !!zone?.locked;
  const canApply = (card: NovaCard) => !!card.applyToken && !editLocked;

  const applyCard = (card: NovaCard) => {
    if (!draft || !card.applyToken || editLocked) return;
    setScheme('replacement');
    if (draft.assignments[selectedId] !== card.applyToken) change({ ...draft, assignments: { ...draft.assignments, [selectedId]: card.applyToken } });
  };
  const togglePin = (id: string) => setPinned(p => p.includes(id) ? p.filter(x => x !== id) : [...p, id].slice(-3));
  const addToPool = (card: NovaCard, pinAndCompare: boolean) => {
    setPool(p => [card, ...p.filter(c => c.id !== card.id)]);
    if (pinAndCompare) { setPinned(p => p.includes(card.id) ? p : [...p, card.id].slice(-3)); setMode('compare'); }
    else setNotice(`已加入材料坞：${card.name}`);
  };
  const addBatchToPool = (cards: NovaCard[]) => {
    if (!cards.length) return;
    setPool(prev => {
      const incomingIds = new Set(cards.map(c => c.id));
      return [...cards, ...prev.filter(c => !incomingIds.has(c.id))];
    });
    setPinned(cards.slice(0, 3).map(c => c.id));
    setMode('compare');
    setNotice(`已自动入池 ${cards.length} 项候选平替`);
  };
  const pinnedCards = pinned.map(id => allCards.find(c => c.id === id)).filter(Boolean) as NovaCard[];
  const compareCandidates = pinnedCards.length ? pinnedCards : studyCards.filter(c => c.id !== currentCard?.id && c.unitPrice != null).slice(0, 2);

  hotkeyRef.current = (e: KeyboardEvent) => {
    const typing = (e.target as HTMLElement)?.closest('input, textarea, select');
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (cmdOpen) closeCmd();
      else openCmd();
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void save();
    } else if (e.key === 'Escape') {
      if (cmdOpen) closeCmd();
      else if (iterMenuOpen) setIterMenuOpen(false);
      else if (presentation) setPresentation(false);
    } else if (!typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const m = MODES.find(x => x.key === e.key);
      if (m && saved) setMode(m.id);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => hotkeyRef.current(e);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const commands = useMemo(() => {
    const list: { id: string; group: string; label: string; run: () => void }[] = [
      ...MODES.map(m => ({ id: `mode-${m.id}`, group: '模式', label: `切换到「${m.label}」`, run: () => setMode(m.id) })),
      ...ITERATIONS.map(it => ({ id: `iter-${it.id}`, group: '迭代', label: it.title, run: () => selectIteration(it.id) })),
      { id: 'present', group: '模式', label: presentation ? '退出证据汇报模式' : '进入证据汇报模式', run: () => { setMode('compare'); setPresentation(v => !v); } },
      { id: 'save', group: '版本', label: '保存当前版本', run: () => void save() },
      { id: 'revert', group: '版本', label: '撤销未保存修改', run: revert },
      { id: 'export', group: '版本', label: '导出 CSV 清单', run: () => void exportCsv() },
      { id: 'scheme', group: '方案', label: scheme === 'baseline' ? '切到替换方案' : '查看基准方案', run: () => setScheme(s => s === 'baseline' ? 'replacement' : 'baseline') },
      { id: 'reset', group: '图纸', label: '复位几何到原始图纸', run: onResetGeometry },
      ...(source?.zones ?? []).map(z => ({ id: `z-${z.id}`, group: '空间', label: `聚焦 ${z.name.split(' · ')[0]}`, run: () => { setMode('plan'); selectZone(z.id); } })),
      ...allCards.filter(c => c.applyToken).map(c => ({ id: `m-${c.id}`, group: '材料', label: `应用「${c.name}」到当前空间`, run: () => applyCard(c) })),
      { id: 'poc', group: '经典', label: '切换到玻璃工作台 #poc', run: () => { location.hash = '#poc'; } },
      { id: 'desktop', group: '经典', label: '切换到桌面工作站 #desktop', run: () => { location.hash = '#desktop'; } },
    ];
    const q = cmdQuery.trim().toLowerCase();
    return q ? list.filter(c => `${c.group} ${c.label}`.toLowerCase().includes(q)) : list;
  }, [cmdQuery, source, allCards, scheme, presentation]);

  const visibleCommands = commands.slice(0, 14);
  useEffect(() => { setCmdIndex(0); }, [cmdQuery]);
  useEffect(() => {
    if (!cmdOpen) return;
    cmdDialogRef.current?.querySelector('.n-cmd-list .is-selected')?.scrollIntoView({ block: 'nearest' });
  }, [cmdOpen, cmdIndex, cmdQuery]);

  const switchStudy = (raw: string) => {
    if (hasDraft || uncertain) { setNotice('有未保存修改，请先保存或撤销'); return; }
    if (raw.startsWith('confirmed:')) { const [, ws, id] = raw.split(':'); if ((ws === 'local' || ws === 'demo') && id) { setTarget({ kind: 'confirmed', workspace: ws, studyId: id }); return; } }
    setTarget({ kind: 'legacy' });
  };
  const targetValue = target.kind === 'legacy' ? 'legacy' : `confirmed:${target.workspace}:${target.studyId}`;
  const studyName = isConfirmed ? (saved?.study.name ?? '确认试算') : '四区域地面试算';

  return (
    <div className="nova" data-palette="ember" data-iter={iteration} data-mode={mode} data-presentation={presentation || undefined}>
      {/* FULL-BLEED TOP FLOATING TACTICAL HUD BAR */}
      {!presentation && (
        <header className="n-hud-top no-print">
          {/* Left: Identity & Study Module with protruding stepped tag */}
          <div className="n-hud-pod n-brand-pod">
            <span className="n-step-tag" aria-hidden="true">SYS // 04</span>
            <span className="n-mark" aria-hidden="true" />
            <div className="n-brand-title">
              <span className="n-word">AURORA</span>
              <span className="n-subword">材研 · SPATIAL</span>
            </div>
            <span className="n-vsep" aria-hidden="true" />
            <select className="n-study" aria-label="切换试算" value={targetValue} disabled={busy || loading} onChange={e => switchStudy(e.target.value)}>
              <option value="legacy">{target.kind === 'legacy' ? studyName : '四区域地面试算'}</option>
              {studies.map(s => <option key={`${s.workspace}:${s.id}`} value={`confirmed:${s.workspace}:${s.id}`}>{s.name} · v{s.revision}</option>)}
            </select>
            {saved && (
              <span className="n-rev">
                REV·0{saved.study.revision}
                {hasDraft && <><i className="n-dot-draft" title="有未保存修改" aria-hidden="true" /><span className="sr-only">有未保存修改</span></>}
              </span>
            )}
          </div>

          {/* Center: Interlocking Mechanical Buckle Mode Deck */}
          <div
            className="n-hud-pod n-mode-deck"
            role="tablist"
            aria-label="工作模式"
            onKeyDown={e => {
              const enabled = MODES.filter(x => saved || x.id === 'plan');
              const idx = enabled.findIndex(x => x.id === mode);
              if (idx < 0) return;
              let nextIdx = -1;
              if (e.key === 'ArrowRight' || e.key === 'ArrowDown') nextIdx = (idx + 1) % enabled.length;
              else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') nextIdx = (idx - 1 + enabled.length) % enabled.length;
              else if (e.key === 'Home') nextIdx = 0;
              else if (e.key === 'End') nextIdx = enabled.length - 1;
              if (nextIdx >= 0) {
                e.preventDefault();
                const nextMode = enabled[nextIdx];
                setMode(nextMode.id);
                const targetTab = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[MODES.findIndex(x => x.id === nextMode.id)];
                targetTab?.focus();
              }
            }}
          >
            {MODES.map((m, idx) => {
              const Icon = m.icon;
              const selected = mode === m.id;
              return (
                <button key={m.id} type="button" role="tab" aria-selected={selected} className={cn('n-buckle-tab', selected && 'is-on')} disabled={!saved && m.id !== 'plan'} onClick={() => setMode(m.id)}>
                  <span className="n-tab-idx" aria-hidden="true">0{idx + 1}</span>
                  <Icon size={13} strokeWidth={1.9} aria-hidden="true" />
                  <span>{m.label}</span>
                  {m.id === 'compare' && pinned.length > 0 && <sup>{pinned.length}</sup>}
                </button>
              );
            })}
          </div>

          {/* Iteration Lab Switcher: Quick Creative Strip (09–14) + Prev/Next + Full 14-Style Gallery Popover */}
          <div className="n-hud-pod n-iter-pod" role="group" aria-label="设计迭代切换">
            <button type="button" className="n-iter-step" aria-label="上一套风格" title="上一套风格" onClick={() => stepIteration(-1)}>
              <ChevronLeft size={13} aria-hidden="true" />
            </button>
            <span className="n-iter-label" aria-hidden="true">创意</span>
            {ITERATIONS.filter(i => i.group === 'creative').map(it => {
              const active = iteration === it.id;
              return (
                <button
                  key={it.id}
                  type="button"
                  className={cn('n-iter-btn', active && 'is-on')}
                  aria-pressed={active}
                  title={it.title}
                  onClick={() => selectIteration(it.id)}
                >
                  <span className="n-iter-dot" aria-hidden="true" style={{ background: `linear-gradient(135deg, ${it.c1} 50%, ${it.c2} 50%)` }} />
                  <span className="n-iter-id">{it.id}</span>
                </button>
              );
            })}
            <button
              type="button"
              className={cn('n-iter-active-tag n-iter-menu-btn', iterMenuOpen && 'is-open')}
              aria-expanded={iterMenuOpen}
              aria-haspopup="dialog"
              title="展开全部 14 套风格库（01–14）"
              onClick={() => setIterMenuOpen(v => !v)}
            >
              <span>{iteration} {ITERATIONS.find(i => i.id === iteration)?.short}</span>
              <ChevronDown size={12} aria-hidden="true" />
            </button>
            <button type="button" className="n-iter-step" aria-label="下一套风格" title="下一套风格" onClick={() => stepIteration(1)}>
              <ChevronRight size={13} aria-hidden="true" />
            </button>
          </div>

          {/* Right: Command & Split-Seam Buckle Save Actuator */}
          <div className="n-hud-pod n-act-pod">
            <button type="button" className="n-kbd-btn" aria-label="打开命令面板 (Ctrl+K)" title="命令面板 (Ctrl+K)" onClick={e => openCmd(e.currentTarget)}>
              <Command size={12} aria-hidden="true" /><span>K</span>
            </button>
            <button type="button" className="n-hud-icon" aria-label="撤销修改" title="撤销修改" disabled={!hasDraft || busy || !!uncertain} onClick={revert}>
              <Undo2 size={14} aria-hidden="true" />
            </button>
            <button type="button" className="n-hud-ghost" aria-label="导出 CSV 清单" disabled={!canExport} onClick={() => void exportCsv()}>
              <Download size={13} aria-hidden="true" />CSV
            </button>
            <button type="button" className={cn('n-buckle-btn', canSave && 'is-armed')} disabled={!canSave} onClick={() => void save()}>
              <span className="n-buckle-cap" aria-hidden="true"><Save size={12} /></span>
              <span className="n-buckle-body">保存</span>
            </button>
          </div>
        </header>
      )}

      {!saved || !draft ? (
        <main className="n-empty">
          <span className="n-empty-mark" aria-hidden="true" />
          <h1>{loading ? '正在读取本地试算' : error ? '连接失败' : '还没有试算'}</h1>
          <p>{error || '载入四区域样本，拖拽图纸即可 60fps 实时算量。'}</p>
          {!loading && !error && target.kind === 'legacy' && (
            <button type="button" className="n-buckle-btn is-armed is-lg" disabled={busy || !available} onClick={() => void create()}>
              <span className="n-buckle-cap" aria-hidden="true">▶</span>
              <span className="n-buckle-body">{busy ? '正在建立…' : '打开四区域样本'}</span>
            </button>
          )}
          {error && <button type="button" className="n-btn-ghost" onClick={() => void load()}>重试</button>}
        </main>
      ) : (
        <div className="n-viewport">
          {/* MODE 1: FULL-BLEED SPATIAL LIGHT-TABLE + FLOATING TACTICAL HUD OVERLAYS */}
          {mode === 'plan' && (
            <div className="n-spatial-stage">
              {/* Full-bleed 100vw x 100vh CAD Light-Table Background Layer */}
              <main className="n-canvas" aria-busy={loading}>
                <div className="n-hud-grid-ticks" aria-hidden="true" />
                <div className="n-drawing decision-workbench">
                  {scene && (
                    <DrawingSurface
                      ctx={ctx} board={scene.board} computed={current?.[scheme].computed} mode="material"
                      selected={[selectedId]} onSelect={selectZone} onAdoptRegion={async () => {}} adoptionDisabled fixedStudy
                      liveEditEnabled={!busy && !loading && !uncertain && !areaDirty}
                      baseScaleFactor={baseScaleFactor} scaleMultiplier={scaleMultiplier} pointsByZone={pointsByZone}
                      roomWalls={roomWalls} roomSplices={roomSplices} floorCandidates={floorCandidates} hasGeometryEdits={hasGeometryEdits}
                      onLiveGeometryFrame={onFrame} onLiveGeometryCommit={onCommit} onResetGeometry={onResetGeometry} onGeometryNotice={setNotice}
                    />
                  )}
                </div>
              </main>

              {/* Floating Left-Top: Scheme Buckle Switch + Telemetry Stamp */}
              <div className="n-float-tl no-print">
                <div className="n-scheme" role="group" aria-label="方案">
                  <button type="button" aria-pressed={scheme === 'baseline'} className={cn(scheme === 'baseline' && 'is-on')} onClick={() => setScheme('baseline')}>基准</button>
                  <button type="button" aria-pressed={scheme === 'replacement'} className={cn(scheme === 'replacement' && 'is-on')} onClick={() => setScheme('replacement')}>替换</button>
                </div>
                <div className="n-telemetry-chip">
                  <span>1U={(baseScaleFactor ?? 0.0254).toFixed(4)}m</span>
                  <b>{scaleMultiplier.toFixed(2)}×</b>
                  {hasGeometryEdits && <button type="button" onClick={onResetGeometry}><RotateCcw size={11} aria-hidden="true" />复位</button>}
                </div>
              </div>

              {/* Floating Left-Bottom: Vertical Tactical Room Targeting Matrix */}
              <aside className="n-float-zones no-print" aria-label="空间定位">
                <div className="n-pod-head">
                  <span className="n-step-tag">ZONE // {String(source!.zones.length).padStart(2, '0')}</span>
                  <span className="n-pod-stat">
                    <strong ref={totalAreaRef}>{displayArea}</strong><small>m²</small>
                  </span>
                </div>
                <ul className="n-zone-list">
                  {source!.zones.map((z, idx) => {
                    const key = draft.assignments[z.id];
                    const card = allCards.find(c => c.applyToken === key || c.id === key);
                    const m = draft.measurements[z.id];
                    const on = z.id === selectedId;
                    return (
                      <li key={z.id}>
                        <button type="button" className={cn('n-zone', on && 'is-on')} aria-pressed={on} disabled={busy || loading || !!uncertain} onClick={() => selectZone(z.id)}>
                          <span className="n-zone-idx" aria-hidden="true">0{idx + 1}</span>
                          <span className="n-zone-swatch" style={{ background: card?.color ?? '#888' }}>{card?.imageUrl && <img src={card.imageUrl} alt="" />}</span>
                          <span className="n-zone-text">
                            <b>{z.name.split(' · ')[0]}</b>
                            <small>{card?.name ?? '未指定'}</small>
                          </span>
                          <span className="n-zone-area">
                            <span ref={el => { zoneAreaRefs.current[z.id] = el; }}>{qty(m?.quantity)}</span><small>m²</small>
                            {!m?.confirmed && <><i className="n-zone-warn" title="面积待确认" aria-hidden="true" /><span className="sr-only">面积待确认</span></>}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </aside>

              {/* Floating Bottom-Center: Recessed Specimen Cartridge Dock */}
              <div className="n-float-dock no-print" aria-label="材料坞">
                <div className="n-dock-head">
                  <span className="n-step-tag">MAT // BAY</span>
                  <small>点击应用 · 钉选比选</small>
                </div>
                <div className="n-dock-track">
                  {allCards.map((card, i) => {
                    const on = card.id === currentCard?.id;
                    const isPinned = pinned.includes(card.id);
                    const external = i >= studyCards.length;
                    return (
                      <div key={card.id} className={cn('n-swatch', on && 'is-on', isPinned && 'is-pinned', external && 'is-external', !card.applyToken && 'is-ref')}>
                        <button type="button" className="n-swatch-hit" disabled={!canApply(card)} onClick={() => applyCard(card)} title={card.applyToken ? `应用到 ${zone?.name.split(' · ')[0]}` : '仅供对比'}>
                          <span className="n-swatch-face" style={{ background: card.color }}>{card.imageUrl && <img src={card.imageUrl} alt="" onError={e => { e.currentTarget.hidden = true; }} />}</span>
                          <span className="n-swatch-info">
                            <span className="n-swatch-code">M-{String(i + 1).padStart(2, '0')}</span>
                            <span className="n-swatch-name">{card.name}</span>
                            <span className="n-swatch-price">{card.unitPrice != null ? `¥${card.unitPrice}` : '待补'}</span>
                          </span>
                        </button>
                        <button type="button" className="n-swatch-pin" aria-pressed={isPinned} aria-label={isPinned ? `取消固定 ${card.name}` : `固定 ${card.name} 到对比`} title={isPinned ? '取消固定' : '固定到对比'} onClick={() => togglePin(card.id)}><Pin size={10} aria-hidden="true" /></button>
                      </div>
                    );
                  })}
                  <button type="button" className="n-swatch-add" onClick={() => setMode('discover')}><Sparkles size={13} strokeWidth={1.7} aria-hidden="true" /><span>搜更多</span></button>
                </div>
              </div>

              {/* Floating Right: Frosted Carbon Telemetry & Hardware Parameter HUD */}
              <aside ref={ledgerRef} className={cn('n-float-hud no-print', grandGap != null && grandGap < 0 && 'is-over')} aria-label="造价与空间参数">
                {/* Stepped corner reticle markers */}
                <span className="n-reticle n-ret-tl" aria-hidden="true" />
                <span className="n-reticle n-ret-tr" aria-hidden="true" />
                <span className="n-reticle n-ret-bl" aria-hidden="true" />
                <span className="n-reticle n-ret-br" aria-hidden="true" />

                <section className="n-hud-console" aria-label="实时造价控制台">
                  <div className="n-panel-head">
                    <span className="n-step-tag is-ember">TELEMETRY // CNY</span>
                    <span ref={calcRef} className={cn('n-sync', `is-${sync}`)}>{pending ? '校准中…' : sync === 'synced' ? 'Decimal 已对齐' : '60FPS 就绪'}</span>
                  </div>

                  <strong ref={grandRef} className="n-grand" data-testid="grand-total">{formatMoneyFast(spatial.grandTotal)}</strong>

                  <div className="n-budget">
                    <div className="n-budget-row">
                      <span ref={budgetStatusRef} className={cn('n-budget-status', grandGap != null && grandGap < 0 && 'is-over')} aria-live="polite">
                        {draft.budget == null ? '未设预算' : grandGap == null ? '费用不完整' : `${grandGap < 0 ? '超出' : '余量'} ${formatMoneyFast(Math.abs(grandGap))}`}
                      </span>
                      <label className="n-budget-input">
                        <span>LIMIT ¥</span>
                        <input inputMode="decimal" value={budget} placeholder="未设" disabled={busy || loading || !!uncertain}
                          onChange={e => setBudget(e.target.value)} onBlur={() => { if (budgetDirty) confirmBudget(); }}
                          onKeyDown={e => { if (e.key === 'Enter') confirmBudget(); if (e.key === 'Escape') setBudget(draft.budget ?? ''); }} />
                      </label>
                    </div>
                    <span className="n-meter"><span ref={budgetBarRef} className={cn(grandGap != null && grandGap < 0 && 'is-over')} style={{ width: `${budgetPct}%` }} /></span>
                  </div>

                  <div className="n-mix" aria-label="造价构成标尺">
                    <div className="n-mix-bar" aria-hidden="true">
                      <span ref={mixFloorBarRef} className="n-mix-seg is-floor" style={{ width: `${costMix.floorW}%` }} />
                      <span ref={mixWallBarRef} className="n-mix-seg is-wall" style={{ width: `${costMix.wallW}%` }} />
                      <span ref={mixDetailBarRef} className="n-mix-seg is-detail" style={{ width: `${costMix.detailW}%` }} />
                    </div>
                    <div className="n-mix-legend">
                      <span><i className="is-floor" aria-hidden="true" />地面 <b ref={mixFloorPctRef}>{costMix.floorPct}%</b></span>
                      <span><i className="is-wall" aria-hidden="true" />墙面 <b ref={mixWallPctRef}>{costMix.wallPct}%</b></span>
                      <span><i className="is-detail" aria-hidden="true" />节点 <b ref={mixDetailPctRef}>{costMix.detailPct}%</b></span>
                    </div>
                  </div>

                  <dl className="n-lines">
                    <div><dt>基准地面</dt><dd ref={baselineRef}>{displayBaseline}</dd></div>
                    <div><dt>替换地面 <small>整箱实买</small></dt><dd ref={replacementRef} className="is-accent">{displayReplacement}</dd></div>
                    <div><dt><span ref={diffLabelRef}>{rawDiff == null ? '差额' : rawDiff <= 0 ? '较基准节省' : '较基准增加'}</span></dt>
                      <dd ref={diffRef} data-tone={rawDiff == null ? '' : rawDiff <= 0 ? 'good' : 'bad'}>{rawDiff === undefined ? '重算中…' : rawDiff == null ? '待计价' : formatMoneyFast(Math.abs(rawDiff))}</dd></div>
                    <div><dt>墙面 · 拼接 · 节点</dt><dd ref={addonRef}>{formatMoneyFast(spatial.totalAddonCost)}</dd></div>
                  </dl>

                  <div className="n-barcode-row">
                    <span className="n-barcode" aria-hidden="true" />
                    <span className="n-boxes" ref={boxesRef}>{boxesLine(hasFast ? liveSnapshot : null, current, scheme)}</span>
                  </div>
                </section>

                <section className="n-hud-params" aria-label="空间参数">
                  <div className="n-panel-head">
                    <span className="n-param-title">{zone?.name.split(' · ')[0]} // 参数控制</span>
                    <span className="n-param-tag">WASTE {Math.round(wasteRate * 100)}%</span>
                  </div>
                  <div className="n-param-grid">
                    <label className="n-field">
                      <span>净面积 m²</span>
                      <div className="n-field-row">
                        <input ref={areaInputRef} className="n-input is-num" inputMode="decimal" value={area} disabled={busy || loading || !!uncertain || !!zone?.locked}
                          onChange={e => setArea(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') confirmArea(); if (e.key === 'Escape') setArea(formatAreaDisplay(measurement?.quantity)); }} />
                        <button type="button" className={cn('n-icon-btn is-sm', areaDirty && 'is-primary')} aria-label="确认面积" disabled={!areaDirty} onClick={confirmArea} title="确认面积"><Check size={13} aria-hidden="true" /></button>
                      </div>
                    </label>
                    <label className="n-field">
                      <span>墙面饰面</span>
                      <select className="n-input" value={selectedWall.enabled ? selectedWall.materialId : 'wall-none'}
                        onChange={e => setRoomWalls(p => ({ ...p, [selectedId]: { ...(p[selectedId] ?? defaultWall()), enabled: e.target.value !== 'wall-none', materialId: e.target.value } }))}>
                        {WALL_MATERIALS.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
                      </select>
                    </label>
                  </div>

                  <div className="n-splice-row">
                    <label className="n-toggle-line">
                      <input
                        type="checkbox"
                        checked={selectedSplice.enabled}
                        disabled={editLocked || scheme === 'baseline'}
                        onChange={e => updateSplice({ enabled: e.target.checked })}
                      />
                      <span>地面双拼切分</span>
                      <small>墙高 {selectedWall.heightM}m</small>
                    </label>
                    {selectedSplice.enabled && (
                      <>
                        <select
                          className="n-input is-compact"
                          aria-label="副材"
                          value={selectedSplice.secondaryMaterialId}
                          onChange={e => updateSplice({ secondaryMaterialId: e.target.value })}
                        >
                          {floorCandidates.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                        </select>
                        <div className="n-splice-controls">
                          <div className="n-splice-axis">
                            <span>切分方向</span>
                            <div className="n-axis-btns" role="group" aria-label="切分方向">
                              <button type="button" className={cn(selectedSplice.axis === 'x' && 'is-on')} aria-pressed={selectedSplice.axis === 'x'} disabled={editLocked || scheme === 'baseline'} onClick={() => updateSplice({ axis: 'x' })}>纵向 X</button>
                              <button type="button" className={cn(selectedSplice.axis === 'y' && 'is-on')} aria-pressed={selectedSplice.axis === 'y'} disabled={editLocked || scheme === 'baseline'} onClick={() => updateSplice({ axis: 'y' })}>横向 Y</button>
                            </div>
                          </div>
                          <label className="n-splice-ratio">
                            <span>主材占比</span>
                            <input type="range" aria-label="主材占比" min={20} max={80} step={5} value={Math.round(selectedSplice.ratio * 100)} disabled={editLocked || scheme === 'baseline'} onChange={e => updateSplice({ ratio: Number(e.target.value) / 100 })} />
                            <span>{Math.round(selectedSplice.ratio * 100)}%</span>
                          </label>
                        </div>
                      </>
                    )}
                  </div>
                  {formError && <p className="n-form-error">{formError}</p>}

                  {currentCard && (
                    <div className="n-spec-wrap">
                      <div className="n-spec-card">
                        <div className="n-spec-swatch" style={{ background: currentCard.color }}>{currentCard.imageUrl && <img src={currentCard.imageUrl} alt="" />}</div>
                        <div className="n-spec-text">
                          <div className="n-spec-head-row">
                            <b>{currentCard.name}</b>
                            <button type="button" className={cn('n-icon-btn is-xs', ledger3D && 'is-active')} aria-label="切换 3D 样板检视" aria-expanded={ledger3D} title="3D 样板检视" onClick={() => setLedger3D(v => !v)}>
                              <Box size={12} aria-hidden="true" />
                            </button>
                          </div>
                          <span>{currentCard.spec} · {currentCard.packUnit}</span>
                          <span className="n-spec-price">{currentCard.unitPrice != null ? `¥${currentCard.unitPrice}/m²` : '待补价'} · {currentCard.priceBasis}</span>
                        </div>
                      </div>
                      {ledger3D && (
                        <div className="n-ledger-3d">
                          <MaterialSwatch3D imageUrl={ensureSwatchUrl(currentCard.imageUrl, currentCard.color)} name={currentCard.name} color={currentCard.color} />
                        </div>
                      )}
                      <button type="button" className="n-buckle-btn is-ice is-block" onClick={() => setMode('compare')}>
                        <span className="n-buckle-cap" aria-hidden="true"><ScanSearch size={12} /></span>
                        <span className="n-buckle-body">横向对比 {zone?.name.split(' · ')[0]} 选材</span>
                      </button>
                    </div>
                  )}
                </section>
              </aside>
            </div>
          )}

          {/* MODE 2: FULL-WIDTH GRAPHIC-REALISM COMPARE & EVIDENCE PRESENTATION */}
          {mode === 'compare' && (
            <div className="n-full-stage">
              {!presentation && (
                <div className="n-compare-zonebar no-print" role="region" aria-label="空间切换">
                  <ul className="n-zone-inline">
                    {source!.zones.map((z, idx) => {
                      const m = draft.measurements[z.id];
                      const on = z.id === selectedId;
                      return (
                        <li key={z.id}>
                          <button type="button" className={cn('n-zone-pill', on && 'is-on')} aria-pressed={on} disabled={busy || loading || !!uncertain} onClick={() => selectZone(z.id)}>
                            <span>0{idx + 1}</span>
                            <b>{z.name.split(' · ')[0]}</b>
                            <em>{qty(m?.quantity)} m²</em>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                  <div className="n-zone-inline-total">TOTAL <strong>{displayArea}</strong> m²</div>
                </div>
              )}
              <main className="n-full-main" aria-busy={loading}>
                <NovaCompare
                  studyName={studyName}
                  zoneName={zone?.name.split(' · ')[0] ?? '当前空间'} areaM2={zoneAreaNum} wasteRate={wasteRate}
                  costBoundary={source?.cost_boundary === 'landed' ? '含税运' : '仅材料含税'}
                  current={currentCard} candidates={compareCandidates} autoFilled={!pinnedCards.length}
                  presentation={presentation} onTogglePresentation={() => setPresentation(v => !v)}
                  canAdopt={canApply} onAdopt={applyCard} onUnpin={id => setPinned(p => p.filter(x => x !== id))} onOpenDiscover={() => setMode('discover')}
                />
              </main>
              {!presentation && (
                <div className="n-compare-dock no-print" aria-label="材料坞">
                  <div className="n-dock-head">
                    <span className="n-step-tag">MAT // BAY</span>
                    <small>点击应用 · 钉选比选</small>
                  </div>
                  <div className="n-dock-track">
                    {allCards.map((card, i) => {
                      const on = card.id === currentCard?.id;
                      const isPinned = pinned.includes(card.id);
                      const external = i >= studyCards.length;
                      return (
                        <div key={card.id} className={cn('n-swatch', on && 'is-on', isPinned && 'is-pinned', external && 'is-external', !card.applyToken && 'is-ref')}>
                          <button type="button" className="n-swatch-hit" disabled={!canApply(card)} onClick={() => applyCard(card)} title={card.applyToken ? `应用到 ${zone?.name.split(' · ')[0]}` : '仅供对比'}>
                            <span className="n-swatch-face" style={{ background: card.color }}>{card.imageUrl && <img src={card.imageUrl} alt="" onError={e => { e.currentTarget.hidden = true; }} />}</span>
                            <span className="n-swatch-info">
                              <span className="n-swatch-code">M-{String(i + 1).padStart(2, '0')}</span>
                              <span className="n-swatch-name">{card.name}</span>
                              <span className="n-swatch-price">{card.unitPrice != null ? `¥${card.unitPrice}` : '待补'}</span>
                            </span>
                          </button>
                          <button type="button" className="n-swatch-pin" aria-pressed={isPinned} aria-label={isPinned ? `取消固定 ${card.name}` : `固定 ${card.name} 到对比`} title={isPinned ? '取消固定' : '固定到对比'} onClick={() => togglePin(card.id)}><Pin size={10} aria-hidden="true" /></button>
                        </div>
                      );
                    })}
                    <button type="button" className="n-swatch-add" onClick={() => setMode('discover')}><Sparkles size={13} strokeWidth={1.7} aria-hidden="true" /><span>搜更多</span></button>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* MODE 3: FULL-WIDTH MATERIAL SCANNER & MULTIMODAL INTAKE */}
          {mode === 'discover' && (
            <div className="n-full-stage">
              <main className="n-full-main" aria-busy={loading}>
                <NovaDiscover
                  zoneName={zone?.name.split(' · ')[0] ?? '当前空间'} baselineName={currentCard?.name ?? '—'} baselinePrice={currentCard?.unitPrice ?? null}
                  poolIds={new Set(pool.map(p => p.id))} onAdd={addToPool} onAddBatch={addBatchToPool}
                />
              </main>
            </div>
          )}
        </div>
      )}

      {/* 14-STYLE ITERATION LAB GALLERY POPOVER */}
      {iterMenuOpen && !presentation && (
        <div className="n-iter-veil no-print" onClick={() => setIterMenuOpen(false)}>
          <div className="n-iter-drawer" role="dialog" aria-label="14 套设计迭代风格库" onClick={e => e.stopPropagation()}>
            <div className="n-iter-drawer-head">
              <b>AURORA STYLE LAB // 14 TEST ITERATIONS</b>
              <button type="button" onClick={() => setIterMenuOpen(false)}>关闭 Esc</button>
            </div>
            {([
              ['color', 'A · 高对比色系（01–04）'],
              ['craft', 'B · 异构组件架构（05–08）'],
              ['creative', 'C · 实验创意风格（09–14）'],
            ] as const).map(([grp, heading]) => (
              <div key={grp} className="n-iter-group">
                <span className="n-iter-group-title">{heading}</span>
                <div className="n-iter-grid">
                  {ITERATIONS.filter(i => i.group === grp).map(it => {
                    const active = iteration === it.id;
                    return (
                      <button
                        key={it.id}
                        type="button"
                        className={cn('n-iter-card', active && 'is-on')}
                        aria-pressed={active}
                        onClick={() => selectIteration(it.id)}
                      >
                        <span className="n-iter-card-bar" aria-hidden="true" style={{ background: `linear-gradient(90deg, ${it.c1} 0 58%, ${it.c2} 58% 100%)` }} />
                        <span className="n-iter-card-top"><b>{it.id}</b><span>{it.short}</span></span>
                        <small>{it.note}</small>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* TOAST (top-right, never covers dock) */}
      {(error || notice) && (
        <div className={cn('n-toast no-print', error && 'is-error')} role={error ? 'alert' : 'status'}>
          {error && <AlertCircle size={14} aria-hidden="true" />}
          <span>{error || notice}</span>
          {uncertain && <button type="button" onClick={() => void verifySave()}>核对</button>}
          {error && !uncertain && <button type="button" onClick={() => (saved ? setAttempt(a => a + 1) : void load())}>重试</button>}
          {!error && <button type="button" onClick={() => setNotice('')} aria-label="关闭">×</button>}
        </div>
      )}

      {/* COMMAND PALETTE */}
      {cmdOpen && (
        <div className="n-cmd-veil" onClick={closeCmd}>
          <div
            ref={cmdDialogRef}
            className="n-cmd"
            role="dialog"
            aria-modal="true"
            aria-label="命令面板"
            onClick={e => e.stopPropagation()}
            onKeyDown={e => {
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closeCmd();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setCmdIndex(i => visibleCommands.length ? (i + 1) % visibleCommands.length : 0);
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setCmdIndex(i => visibleCommands.length ? (i - 1 + visibleCommands.length) % visibleCommands.length : 0);
              } else if (e.key === 'Home') {
                e.preventDefault();
                setCmdIndex(0);
              } else if (e.key === 'End') {
                e.preventDefault();
                setCmdIndex(Math.max(0, visibleCommands.length - 1));
              } else if (e.key === 'Tab') {
                const focusables = cmdDialogRef.current?.querySelectorAll<HTMLElement>('input:not([disabled]), button:not([disabled])');
                if (!focusables || !focusables.length) return;
                const first = focusables[0];
                const last = focusables[focusables.length - 1];
                if (e.shiftKey && document.activeElement === first) {
                  e.preventDefault();
                  last.focus();
                } else if (!e.shiftKey && document.activeElement === last) {
                  e.preventDefault();
                  first.focus();
                }
              }
            }}
          >
            <input
              autoFocus
              className="n-cmd-input"
              aria-label="搜索命令、空间或材料"
              aria-controls="n-cmd-listbox"
              aria-activedescendant={visibleCommands[cmdIndex] ? `n-cmd-opt-${visibleCommands[cmdIndex].id}` : undefined}
              placeholder="输入命令、空间或材料…"
              value={cmdQuery}
              onChange={e => setCmdQuery(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && visibleCommands[cmdIndex]) {
                  e.preventDefault();
                  visibleCommands[cmdIndex].run();
                  closeCmd();
                }
              }}
            />
            <ul id="n-cmd-listbox" className="n-cmd-list" role="listbox" aria-label="可用命令">
              {visibleCommands.map((c, idx) => {
                const selected = idx === cmdIndex;
                return (
                  <li key={c.id} role="presentation">
                    <button
                      id={`n-cmd-opt-${c.id}`}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={cn(selected && 'is-selected')}
                      onMouseEnter={() => setCmdIndex(idx)}
                      onClick={() => { c.run(); closeCmd(); }}
                    >
                      <small>{c.group}</small>{c.label}
                    </button>
                  </li>
                );
              })}
              {!visibleCommands.length && <li className="n-empty-line">没有匹配的命令</li>}
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}
