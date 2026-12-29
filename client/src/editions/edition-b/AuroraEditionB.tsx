import { hasOpenOverlay } from '../overlayGuard';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  Activity,
  ArrowLeft,
  Check,
  ChevronDown,
  Columns2,
  Layers3,
  Maximize2,
  PanelRightClose,
  PanelRightOpen,
  SlidersHorizontal,
  Undo2,
  X,
} from 'lucide-react';
import { CreateStudyModal } from '../CreateStudyModal';
import AuroraCursor from '../AuroraCursor';
import { LiveArchiveView, LiveScheduleView, MaterialEditModal } from '../EditionSharedViews';
import { InspectabilityDrawer } from './InspectabilityDrawer';
import { detectViewportClass, trackFunnelEvent } from '../telemetry';
import { guestUnavailable } from '../providerCapabilities';
import { activateGuestMode } from '../guestProvider';
import { getInspectabilitySnapshot, subscribeInspectability } from '../inspectabilityStore';
import {
  DEFAULT_RELEASE_CJK_FONT_ID,
  EDITION_B_ACCENTS,
  ensureEditionACjkFontLoaded,
  getEditionACjkFont,
  getEditionBAccent,
  readEditionBAccent,
  readEditionBMode,
  saveEditionBAccent,
  saveEditionBMode,
  type EditionATheme,
  type EditionBAccentId,
} from '../editionATheme';
import {
  spatialMoney,
  type AuroraEngine,
  type CostLensId,
  type NovaCard,
} from '../useAuroraEngine';
import { fmtMoney } from '../fmt';
import { procurementStats, SURFACE_NAMES } from '@/spatialCost';
import { DatumLibrary } from './DatumLibrary';
import { DatumCompare } from './DatumCompare';
import { DatumPlan } from './DatumPlan';
import { HudSpatialBackdrop, type HudVisualMode } from './HudSpatialBackdrop';
import { transitionDatumView } from './datumMotion';
import { auditAuroraStudy } from '@/tectonic/auroraTectonicBridge';
import './datum.css';
import './auroraPolish.css';

const TectonicWorkspace = lazy(() => import('@/tectonic/TectonicWorkspace'));

const views = [
  { id: 'plan', label: '空间画布', short: '画布' },
  { id: 'compare', label: '横向比选', short: '比选' },
  { id: 'discover', label: '材料库', short: '材库' },
  { id: 'schedule', label: '采购清单', short: '清单' },
  { id: 'tectonic', label: '建构排雷', short: '排雷' },
] as const;
const archive = { id: 'archive', label: '方案库', short: '方案' };

type StagePosture = 'tracing-sheet' | 'infinite-horizon';
type SheetWidthPreset = 'peek' | 'work' | 'expand';
type CornerCraftMode = 'scoop' | 'dog-ear' | 'pins';

const CORNER_MODES: readonly { id: CornerCraftMode; label: string }[] = [
  { id: 'scoop', label: '内凹弧' },
  { id: 'dog-ear', label: '折页角' },
  { id: 'pins', label: '微销钉' },
];

const CORNER_MODE_SET = new Set<string>(CORNER_MODES.map((m) => m.id));

function isCornerMode(v: string | null): v is CornerCraftMode {
  return Boolean(v && CORNER_MODE_SET.has(v));
}

function readCornerMode(): CornerCraftMode {
  try {
    const q = new URLSearchParams(window.location.search).get('corner');
    if (isCornerMode(q)) return q;
    const saved = window.localStorage.getItem('aurora_corner_mode');
    if (isCornerMode(saved)) return saved;
    return 'scoop';
  } catch {
    return 'scoop';
  }
}

const SHEET_PRESET_VW: Record<SheetWidthPreset, number> = {
  peek: 30,
  work: 74,
  expand: 90,
};

const RELEASE_CJK_FONT = getEditionACjkFont(DEFAULT_RELEASE_CJK_FONT_ID);

export default function AuroraEditionB({
  engine: e,
  onSwitch: _onSwitch,
}: {
  engine: AuroraEngine;
  onSwitch?: () => void;
}) {
  const [creating, setCreating] = useState(false);
  const shellRef = useRef<HTMLDivElement>(null);
  const skinPickerRef = useRef<HTMLDivElement>(null);
  const pricingPickerRef = useRef<HTMLDivElement>(null);

  const [themeMode, setThemeMode] = useState<EditionATheme>(readEditionBMode);
  const [accentId, setAccentId] = useState<EditionBAccentId>(readEditionBAccent);
  const [hudMode, setHudMode] = useState<HudVisualMode>(() => {
    try {
      const q = new URLSearchParams(window.location.search).get('hud');
      if (q === 'grid' || q === 'dots' || q === 'solid') return q;
      const saved = window.localStorage.getItem('aurora_hud_mode');
      if (saved === 'grid' || saved === 'dots' || saved === 'solid') return saved;
      return 'grid';
    } catch {
      return 'grid';
    }
  });
  const [cornerMode, setCornerMode] = useState<CornerCraftMode>(readCornerMode);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [editing, setEditing] = useState<NovaCard | null>(null);
  const [inspectOpen, setInspectOpen] = useState(false);
  const inspectSnap = useSyncExternalStore(subscribeInspectability, getInspectabilitySnapshot);
  const creationLocked = e.hasDraft || !!e.uncertain || e.busy || e.loading || inspectSnap.mode === 'guest';
  const [budgetOpen, setBudgetOpen] = useState(false);
  const [pricingOpen, setPricingOpen] = useState(false);
  const [laborDrafts, setLaborDrafts] = useState<Partial<Record<'floor' | 'wall' | 'ceiling' | 'detail', string>>>({});

  /* ── Spatial Glass Table 2.0 Dual-Posture State ── */
  const [sheetPreset, setSheetPreset] = useState<SheetWidthPreset>('work');
  const [customSheetVw, setCustomSheetVw] = useState<number | null>(null);
  const [sheetCollapsed, setSheetCollapsed] = useState(false);
  const [planInspectorOpen, setPlanInspectorOpen] = useState(true);
  const [comparePosture, setComparePosture] = useState<StagePosture>('infinite-horizon');
  const [tectonicSubMode, setTectonicSubMode] = useState<'study' | 'facade'>('study');
  const [resizingSheet, setResizingSheet] = useState(false);

  const accentSpec = getEditionBAccent(accentId);
  const activeAccentHex = themeMode === 'dark' ? accentSpec.darkHex : accentSpec.lightHex;
  const baseBackdropHex = themeMode === 'dark' ? '#131416' : '#F4F5F6';
  const view = e.realm === 'archive' ? archive : views.find((v) => v.id === e.tab)!;
  const zones = e.source?.zones ?? [];
  const firstPending = e.spatial.rows.find((r) => r.status === 'unpriced' && r.zoneIds.length);
  const stats = procurementStats(e.spatial);
  const pendingZone = zones.find((z) => z.id === firstPending?.zoneIds[0]);

  const syncLabel =
    e.busy || e.pending
      ? '同步中…'
      : e.uncertain
        ? '核对保存'
        : e.hasDraft
          ? `保存 v${(e.saved?.study.revision ?? 1) + 1}`
          : e.saved
            ? '已同步 · v' + e.saved.study.revision
            : '等待研究';
  const ready = !!(e.saved && e.draft);
  const presentation = ready && view.id === 'compare' && e.presentation;
  const tectonicAudit = useMemo(() => auditAuroraStudy(e), [e]);

  // Posture resolution:
  // - Option 2 (tracing-sheet): Default base for Plan, Library, Schedule, Tectonic Study, Archive (and optional Compare)
  // - Option 1 (infinite-horizon): Default full-bleed viewport for Compare, Presentation, Tectonic 3D Facade, and future infinite canvases
  const stagePosture: StagePosture =
    presentation
      ? 'infinite-horizon'
      : view.id === 'compare'
        ? comparePosture
        : view.id === 'tectonic' && tectonicSubMode === 'facade'
          ? 'infinite-horizon'
          : 'tracing-sheet';

  const sheetOpen = stagePosture === 'tracing-sheet' && view.id !== 'plan';
  const sheetVisible = sheetOpen && !sheetCollapsed;
  const effectiveSheetVw = customSheetVw ?? SHEET_PRESET_VW[sheetPreset];
  const sheetNarrow = sheetVisible && effectiveSheetVw < 58;
  const activeZoneShort = e.zone?.name.split(' · ')[0] ?? '全屋';

  const handleTectonicSubModeChange = useCallback((next: 'study' | 'facade') => {
    setTectonicSubMode(next);
  }, []);

  useLayoutEffect(() => {
    const root = document.documentElement;
    const body = document.body;
    const editionsShell = document.querySelector<HTMLElement>('.aurora-editions');
    root.dataset.auroraEdition = 'b';
    root.dataset.theme = themeMode;
    root.dataset.accent = accentId;
    root.style.colorScheme = themeMode;
    body.style.backgroundColor = baseBackdropHex;
    if (editionsShell) {
      editionsShell.dataset.theme = themeMode;
      editionsShell.dataset.accent = accentId;
    }
    return () => {
      delete root.dataset.auroraEdition;
      delete root.dataset.theme;
      delete root.dataset.accent;
      root.style.colorScheme = '';
      body.style.backgroundColor = '';
      if (editionsShell) {
        delete editionsShell.dataset.theme;
        delete editionsShell.dataset.accent;
      }
    };
  }, [themeMode, accentId, baseBackdropHex]);

  useLayoutEffect(() => {
    ensureEditionACjkFontLoaded(DEFAULT_RELEASE_CJK_FONT_ID);
    const el = shellRef.current;
    if (el) {
      el.style.setProperty('--ed-cjk-body', RELEASE_CJK_FONT.bodyFamily);
      el.style.setProperty('--ed-cjk-display', RELEASE_CJK_FONT.displayFamily);
      el.style.setProperty('--ed-cjk-tracking', RELEASE_CJK_FONT.letterSpacing);
    }
    const root = document.documentElement;
    root.style.setProperty('--ed-cjk-body', RELEASE_CJK_FONT.bodyFamily);
    root.style.setProperty('--ed-cjk-display', RELEASE_CJK_FONT.displayFamily);
    root.style.setProperty('--ed-cjk-tracking', RELEASE_CJK_FONT.letterSpacing);
  }, []);

  const wasInspectOpenRef = useRef(false);

  useEffect(() => {
    if (e.loading) return;
    const mode = inspectSnap.mode === 'guest' ? 'guest_static' : 'local_api';
    trackFunnelEvent('demo_opened', {
      edition: 'b',
      mode,
      viewportClass: detectViewportClass(),
    });
  }, [e.loading, inspectSnap.mode]);

  useEffect(() => {
    if (!ready) return;
    const mode = inspectSnap.mode === 'guest' ? 'guest_static' : 'local_api';
    trackFunnelEvent('study_ready', {
      mode,
      zoneCount: zones.length,
      poolCount: e.pool.length,
      realSkuCount: inspectSnap.realSkuCount,
    });
  }, [ready, zones.length, e.pool.length, inspectSnap.mode, inspectSnap.realSkuCount]);

  useEffect(() => {
    if (!ready || view.id !== 'compare' || e.compareCandidates.length < 2) return;
    const mode = inspectSnap.mode === 'guest' ? 'guest_static' : 'local_api';
    trackFunnelEvent('comparison_completed', {
      mode,
      surface: e.rightTab === 'prov' ? 'floor' : e.rightTab,
      pickCount: e.compareCandidates.length,
      channel: 'compare_board',
    });
  }, [ready, view.id, e.compareCandidates.length, e.rightTab, inspectSnap.mode]);

  useEffect(() => {
    const justOpened = inspectOpen && !wasInspectOpenRef.current;
    wasInspectOpenRef.current = inspectOpen;
    if (!justOpened) return;
    const mode = inspectSnap.mode === 'guest' ? 'guest_static' : 'local_api';
    trackFunnelEvent('evidence_opened', {
      mode,
      tab: view.id,
      hasFrozenReport: inspectSnap.events.some((ev) => ev.op.includes('reports')),
    });
  }, [inspectOpen, view.id, inspectSnap.mode, inspectSnap.events]);

  useEffect(() => {
    if (!appearanceOpen && !pricingOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (appearanceOpen && skinPickerRef.current && !skinPickerRef.current.contains(ev.target as Node)) {
        setAppearanceOpen(false);
      }
      if (pricingOpen && pricingPickerRef.current && !pricingPickerRef.current.contains(ev.target as Node)) {
        setPricingOpen(false);
      }
    };
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setAppearanceOpen(false);
        setPricingOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [appearanceOpen, pricingOpen]);

  useEffect(() => {
    if (!ready || presentation) return;
    const onKey = (ev: KeyboardEvent) => {
      const inField = Boolean(
        (ev.target as HTMLElement)?.closest('input, textarea, select, [contenteditable="true"]'),
      );
      if (hasOpenOverlay()) return;
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
        const k = ev.key.toLowerCase();
        if (k === 's') {
          ev.preventDefault();
          if (e.hasDraft && !e.busy && !e.uncertain) void e.save();
          return;
        }
        if (k === 'z' && !ev.shiftKey && !inField) {
          if (e.hasDraft && !e.busy && !e.uncertain) {
            ev.preventDefault();
            e.revert();
          }
          return;
        }
      }
      if (ev.metaKey || ev.ctrlKey || ev.altKey || inField) return;
      if (ev.key === '\\') {
        ev.preventDefault();
        if (view.id === 'plan') {
          setPlanInspectorOpen((v) => !v);
        } else if (stagePosture === 'tracing-sheet') {
          setSheetCollapsed((v) => !v);
        }
        return;
      }
      if (zones.length && (ev.key === '[' || ev.key === ']')) {
        ev.preventDefault();
        const cur = zones.findIndex((z) => z.id === e.selectedId);
        const step = ev.key === ']' ? 1 : -1;
        const next = zones[((cur < 0 ? 0 : cur) + step + zones.length) % zones.length];
        if (next) e.selectZone(next.id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [ready, zones, e, presentation, view.id, stagePosture]);

  const startSheetResize = (ev: ReactPointerEvent<HTMLDivElement>) => {
    ev.preventDefault();
    const target = ev.currentTarget;
    target.setPointerCapture(ev.pointerId);
    setResizingSheet(true);
    const onMove = (moveEv: PointerEvent) => {
      const vw = Math.max(26, Math.min(92, ((window.innerWidth - moveEv.clientX) / Math.max(1, window.innerWidth)) * 100));
      setCustomSheetVw(Math.round(vw * 10) / 10);
    };
    const onUp = () => {
      setResizingSheet(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  const selectThemeMode = (next: EditionATheme) => {
    setThemeMode(next);
    saveEditionBMode(next);
  };

  const selectAccent = (next: EditionBAccentId) => {
    setAccentId(next);
    saveEditionBAccent(next);
  };

  const selectHudMode = (next: HudVisualMode) => {
    setHudMode(next);
    try {
      window.localStorage.setItem('aurora_hud_mode', next);
    } catch {
      // ignore storage failure
    }
  };

  const selectCornerMode = (next: CornerCraftMode) => {
    setCornerMode(next);
    try {
      window.localStorage.setItem('aurora_corner_mode', next);
    } catch {
      // ignore storage failure
    }
  };

  const navigateChannel = (nextTab: (typeof views)[number]['id']) => {
    if (view.id === nextTab && e.realm === 'studio') {
      if (nextTab !== 'plan' && sheetCollapsed) setSheetCollapsed(false);
      return;
    }
    if (nextTab !== 'tectonic') setTectonicSubMode('study');
    setSheetCollapsed(false);
    transitionDatumView(() => {
      e.setRealm('studio');
      e.setTab(nextTab);
    }, e.compareCurrent?.id);
  };

  const resolvePrice = (zoneId: string, rowId?: string) => {
    const row = e.spatial.rows.find(
      (r) => r.status === 'unpriced' && r.zoneIds.includes(zoneId) && (!rowId || r.id === rowId),
    );
    if (!row) {
      e.setNotice('当前条目已更新，请在清单中核对最新计价状态。');
      return;
    }
    if (e.areaDirty || e.budgetDirty) {
      e.setNotice('请先确认或撤销当前计价净量或预算输入，再补价。');
      return;
    }
    if (e.busy || e.loading || e.uncertain) return;
    e.selectZone(zoneId, row.surface === 'detail' ? undefined : row.surface);
    const card = e.allCards.find((c) => c.id === row.id || c.applyToken === row.id);
    if (card && !e.hasDraft && !zones.find((zone) => zone.id === zoneId)?.locked) setEditing(card);
    else {
      transitionDatumView(() => {
        e.setCompareScope('micro');
        e.setTab(row.surface === 'detail' ? 'plan' : 'compare');
      }, card?.id);
      if (e.hasDraft) e.setNotice('请先保存草稿，再编辑材料价格。');
      else if (card) e.setNotice('当前分区已锁定，请在空间画布检查分区状态。');
    }
  };

  const jumpToPending = () => {
    if (!firstPending || !pendingZone) return;
    e.setRealm('studio');
    resolvePrice(pendingZone.id, firstPending.id);
  };

  const knownNum = Number(e.spatial.total ?? e.spatial.knownSubtotal ?? 0);
  const budgetVal = e.budgetNum ?? 0;
  const budgetPct = budgetVal > 0 ? Math.min(100, (knownNum / budgetVal) * 100) : 0;
  const isOverBudget = e.grandGap != null && e.grandGap < 0;

  const renderStudySelector = (idSuffix: string) => {
    const selectId = `dt-study-select-${idSuffix}`;
    return (
    <div className="dt-study-cluster">
      <label className="dt-study" htmlFor={selectId}>
        <select
          id={selectId}
          name="study"
          aria-label="切换试算研究"
          value={e.targetValue}
          onChange={(ev) => e.switchStudy(ev.target.value)}
        >
          <option value="legacy">四区域室内试算 (Demo)</option>
          {e.studies.map((s) => (
            <option key={s.workspace + s.id} value={'confirmed:' + s.workspace + ':' + s.id}>
              {s.name} · v{e.targetValue === 'confirmed:' + s.workspace + ':' + s.id ? e.saved?.study.revision ?? s.revision : s.revision}
            </option>
          ))}
        </select>
      </label>
      {inspectSnap.mode !== 'guest' && (
        <button
          type="button"
          className="dt-ghost-trigger"
          disabled={creationLocked}
          title={creationLocked ? '请先保存或撤销修改并等待同步完成' : '新建正式试算项目'}
          onClick={() => setCreating(true)}
        >
          新建
        </button>
      )}
    </div>
    );
  };

  const showSaveControl = e.hasDraft || e.busy || e.pending || !!e.uncertain;

  const renderSystemControls = () => (
    <div className="dt-header-actions">
      {view.id === 'compare' && (
        <button
          type="button"
          className="dt-posture-toggle"
          title={
            comparePosture === 'infinite-horizon'
              ? '切入双层空间玻璃桌叠图比选'
              : '切入 100% 全幅无限视窗比选'
          }
          onClick={() =>
            setComparePosture((prev) =>
              prev === 'infinite-horizon' ? 'tracing-sheet' : 'infinite-horizon',
            )
          }
        >
          {comparePosture === 'infinite-horizon' ? <Columns2 size={13} /> : <Maximize2 size={13} />}
          <span>{comparePosture === 'infinite-horizon' ? '叠图玻璃桌' : '全幅视窗'}</span>
        </button>
      )}

      <div ref={skinPickerRef} className="dt-appearance-wrap">
        <button
          type="button"
          className="dt-appearance-btn is-swatch-only"
          aria-label="切换配色与画布背景"
          title="配色与背景"
          aria-expanded={appearanceOpen}
          aria-haspopup="dialog"
          onClick={() => setAppearanceOpen((v) => !v)}
        >
          <span
            className="dt-skin-chip"
            aria-hidden="true"
            style={{
              background: `linear-gradient(135deg, ${baseBackdropHex} 48%, ${activeAccentHex} 48%)`,
            }}
          />
        </button>

        {appearanceOpen && (
          <div className="dt-appearance-pop is-compact-swatches" role="dialog" aria-label="配色与背景">
            <div className="dt-mode-switch" role="radiogroup" aria-label="明暗底色">
              <button
                type="button"
                role="radio"
                aria-checked={themeMode === 'light'}
                aria-label="浅色底"
                title="浅色"
                className={`dt-mode-swatch ${themeMode === 'light' ? 'is-on' : ''}`}
                style={{ background: '#F7F8F9' }}
                onClick={() => selectThemeMode('light')}
              />
              <button
                type="button"
                role="radio"
                aria-checked={themeMode === 'dark'}
                aria-label="深色底"
                title="深色"
                className={`dt-mode-swatch ${themeMode === 'dark' ? 'is-on' : ''}`}
                style={{ background: '#18191B' }}
                onClick={() => selectThemeMode('dark')}
              />
            </div>

            <div className="dt-accent-swatches" role="listbox" aria-label="强调色">
              {EDITION_B_ACCENTS.map((item) => {
                const on = item.id === accentId;
                const swatch = themeMode === 'dark' ? item.darkHex : item.lightHex;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="option"
                    aria-selected={on}
                    aria-label={item.label}
                    title={item.label}
                    className={`dt-swatch-sq ${on ? 'is-on' : ''}`}
                    style={{ background: swatch }}
                    onClick={() => selectAccent(item.id)}
                  />
                );
              })}
            </div>

            <div className="dt-pop-backdrop-row">
              <div className="dt-hud-mode-switch" role="tablist" aria-label="画布底纹">
                <button
                  type="button"
                  role="tab"
                  aria-selected={hudMode === 'grid'}
                  className={hudMode === 'grid' ? 'is-on' : ''}
                  onClick={() => selectHudMode('grid')}
                >
                  网格
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={hudMode === 'dots'}
                  className={hudMode === 'dots' ? 'is-on' : ''}
                  onClick={() => selectHudMode('dots')}
                >
                  点阵
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={hudMode === 'solid'}
                  className={hudMode === 'solid' ? 'is-on' : ''}
                  onClick={() => selectHudMode('solid')}
                >
                  纯色
                </button>
              </div>
            </div>

            <div className="dt-pop-backdrop-row">
              <div className="dt-hud-mode-switch dt-corner-switch" role="tablist" aria-label="角部工艺对比">
                {CORNER_MODES.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    role="tab"
                    aria-selected={cornerMode === m.id}
                    className={cornerMode === m.id ? 'is-on' : ''}
                    onClick={() => selectCornerMode(m.id)}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {ready && (stagePosture === 'infinite-horizon' || showSaveControl || inspectSnap.mode !== 'guest') && (
        <div className="dt-sync-cluster">
          {stagePosture === 'infinite-horizon' && (
            <button
              type="button"
              className="dt-icon-action"
              aria-label="打开可观测追踪台"
              aria-expanded={inspectOpen}
              title="可观测追踪台"
              onClick={() => setInspectOpen((v) => !v)}
            >
              <Activity size={14} />
            </button>
          )}
          {e.hasDraft && !e.uncertain && (
            <button
              type="button"
              className="dt-icon-action"
              title="撤销未保存修改 (Ctrl+Z)"
              aria-label="撤销未保存修改"
              disabled={e.busy}
              onClick={e.revert}
            >
              <Undo2 size={14} />
            </button>
          )}
          {showSaveControl ? (
            <button
              type="button"
              className={`dt-save-trigger ${e.canSave ? 'dt-save-armed' : ''}`}
              disabled={e.uncertain ? e.busy : !e.canSave}
              onClick={() => void (e.uncertain ? e.verifySave() : e.save())}
            >
              <Check size={13} />
              <span>{syncLabel}</span>
            </button>
          ) : inspectSnap.mode !== 'guest' && e.saved ? (
            <span className="dt-save-quiet" title={`已同步至版本 v${e.saved.study.revision}`}>
              v{e.saved.study.revision}
            </span>
          ) : null}
        </div>
      )}
    </div>
  );

  const notice = (e.formError || (ready && ['plan', 'schedule', 'tectonic'].includes(view.id) && (e.notice || e.error))) && (
    <div className="dt-notice" role={e.formError || e.error ? 'alert' : 'status'}
      data-tone={e.formError || e.error ? 'error' : undefined}>
      <span>{e.formError || e.error || e.notice}</span>
      {e.error && e.hasDraft && !e.uncertain && (
        <button onClick={() => e.setAttempt((n) => n + 1)}>重试同步</button>
      )}
      {e.connectionFailed && !e.hasDraft && !e.uncertain && (
        <button onClick={() => void e.load()}>重试连接</button>
      )}
      {(e.formError || e.error) && <button aria-label="关闭提示" onClick={e.dismissError}>×</button>}
    </div>
  );

  const renderChannelContent = () => {
    if (view.id === 'archive') {
      return <LiveArchiveView engine={e} variant="b" />;
    }
    if (view.id === 'tectonic') {
      return (
        <Suspense fallback={<div className="dt-empty">正在加载 TectonicLoop 建构排雷引擎…</div>}>
          <TectonicWorkspace
            engine={e}
            resolvePrice={resolvePrice}
            onSubModeChange={handleTectonicSubModeChange}
          />
        </Suspense>
      );
    }
    if (!ready) {
      return (
        <section className="dt-empty">
          <h2>{e.loading ? '正在连接算量引擎…' : e.error ? '研究读取失败' : '打开试算研究'}</h2>
          <p role={e.error ? 'alert' : undefined}>
            {e.error ||
              (e.available
                ? '选择已有研究，或打开四区域室内试算样本。'
                : '当前本地数据目录尚未初始化四区域样本底图，可直接新建正式项目，或体验预载 42 款真实材料的离线静态样本。')}
          </p>
          {!e.loading && (
            <div className="dt-empty-actions">
              <button className="is-primary" disabled={creationLocked} onClick={() => setCreating(true)}>
                新建正式项目
              </button>
              {e.error || e.available ? (
                <button
                  disabled={e.busy || (!e.error && !e.available)}
                  onClick={() => void (e.error ? e.load() : e.create())}
                >
                  {e.error ? '重试连接' : '打开四区域样本'}
                </button>
              ) : (
                <button
                  disabled={e.busy}
                  onClick={() => {
                    activateGuestMode('当前本地库未初始化样本，已切换至 42 实材离线样本试算');
                    void e.load();
                  }}
                >
                  体验 42 SKU 离线样本
                </button>
              )}
            </div>
          )}
        </section>
      );
    }
    if (view.id === 'compare') {
      return <DatumCompare engine={e} resolvePrice={resolvePrice} edit={setEditing} />;
    }
    if (view.id === 'discover') {
      return <DatumLibrary engine={e} />;
    }
    return <LiveScheduleView engine={e} variant="b" resolvePrice={resolvePrice} />;
  };

  return (
    <div
      ref={shellRef}
      data-edition="b"
      data-theme={themeMode}
      data-accent={accentId}
      data-skin-mode={themeMode}
      data-hud-mode={hudMode}
      data-corner={cornerMode}
      data-stage-posture={stagePosture}
      data-sheet-open={sheetVisible ? 'true' : 'false'}
      data-sheet-collapsed={sheetOpen && sheetCollapsed ? 'true' : 'false'}
      data-sheet-narrow={sheetNarrow ? 'true' : undefined}
      data-sheet-size={sheetPreset}
      data-resizing-sheet={resizingSheet ? 'true' : undefined}
      data-presentation={presentation || undefined}
      className="dt-workstation dt-spatial-v2"
      style={{ '--dt-sheet-w': `${effectiveSheetVw}vw` } as CSSProperties}
    >
      {/* Hidden 60fps total area ref — permanently mounted */}
      <span hidden ref={e.refs.totalAreaRef}>
        {e.displayArea}
      </span>

      {/* LAYER 0: Spatial Optical Backdrop (Clean 2D Grid default / Mode A Wireframe / Mode C Fluted) */}
      <HudSpatialBackdrop
        mode={hudMode}
        theme={themeMode}
        skinId={accentId}
        skinBg={baseBackdropHex}
        activeChannel={view.id}
        channelIndex={e.realm === 'archive' ? 5 : Math.max(0, views.findIndex((v) => v.id === view.id))}
        zones={zones}
        selectedZoneId={e.selectedId}
      />
      {creating && <CreateStudyModal onClose={() => setCreating(false)} onCreated={e.openCreatedStudy} />}
      <InspectabilityDrawer open={inspectOpen} onClose={() => setInspectOpen(false)} engine={e} />
      <AuroraCursor rootRef={shellRef} />

      {/* LAYER 1: Persistent Always-On Live Spatial Floorplan World (Posture A: Option 2 Base) */}
      {ready && stagePosture === 'tracing-sheet' && (
        <div
          className={`dt-underlay-world ${sheetVisible ? 'is-underlay' : 'is-primary'}`}
          aria-label="常驻空间平面画布"
        >
          <DatumPlan
            notice={notice}
            engine={e}
            edit={setEditing}
            theme={themeMode}
            underlayMode={sheetVisible}
            inspectorOpen={view.id === 'plan' && planInspectorOpen}
            onToggleInspector={() => setPlanInspectorOpen((v) => !v)}
          />
        </div>
      )}

      {/* LAYER 3A (Posture A · tracing-sheet): Bare Frameless Far-Left Edge Index */}
      {stagePosture === 'tracing-sheet' && !presentation && (
        <aside className="dt-edge-index" aria-label="空间玻璃桌主导航">
          <div className="dt-edge-head">
            <button
              type="button"
              className="dt-edge-wordmark"
              title="返回空间画布全图"
              onClick={() => navigateChannel('plan')}
            >
              <strong>MATERIA</strong>
              <small>材研</small>
            </button>
            {inspectSnap.mode === 'guest' && (
              <button
                type="button"
                className="dt-guest-rail-tag"
                title="当前为零后端静态访客试用模式（已预载 42 条实材），点击查看可观测追踪台"
                onClick={() => setInspectOpen(true)}
              >
                GUEST · {inspectSnap.realSkuCount}
              </button>
            )}
          </div>

          <nav className="dt-edge-nav" aria-label="主工作流程">
            {views.map((v, i) => {
              const active = view.id === v.id;
              const hasDot = !!firstPending && (v.id === 'compare' || v.id === 'schedule');
              const tecBlocking = v.id === 'tectonic' && ready && tectonicAudit.blockingCount > 0;
              const tecWarn = v.id === 'tectonic' && ready && !tecBlocking && tectonicAudit.warningCount > 0;
              return (
                <button
                  key={v.id}
                  type="button"
                  className={`dt-edge-item ${active ? 'is-active' : ''}`}
                  disabled={!ready && i > 0 && v.id !== 'tectonic'}
                  aria-current={active ? 'page' : undefined}
                  title={v.label}
                  onClick={() => navigateChannel(v.id)}
                >
                  <i className="dt-edge-tick" aria-hidden="true" />
                  <span>{v.short}</span>
                  {tecBlocking ? (
                    <i
                      className="dt-led is-danger"
                      title={`检出 ${tectonicAudit.blockingCount} 项建构阻断隐患`}
                      aria-hidden="true"
                    />
                  ) : hasDot || tecWarn ? (
                    <i
                      className="dt-led is-warn"
                      title={tecWarn ? `检出 ${tectonicAudit.warningCount} 项建构预警` : '含待补价项'}
                      aria-hidden="true"
                    />
                  ) : null}
                </button>
              );
            })}
          </nav>

          <button
            type="button"
            className={`dt-edge-item ${inspectOpen ? 'is-active' : ''}`}
            aria-pressed={inspectOpen}
            title="打开 Inspectability 可观测追踪台（规则阈值 / 算式 / 原文引文 / 成本）"
            onClick={() => setInspectOpen((v) => !v)}
          >
            <Activity size={13} aria-hidden="true" />
            <span>观测</span>
          </button>

          <button
            type="button"
            className={`dt-edge-item dt-edge-archive ${e.realm === 'archive' ? 'is-active' : ''}`}
            aria-pressed={e.realm === 'archive'}
            title="方案库"
            onClick={() => {
              setSheetCollapsed(false);
              transitionDatumView(() => e.setRealm('archive'));
            }}
          >
            <Layers3 size={13} aria-hidden="true" />
            <span>{archive.short}</span>
          </button>
        </aside>
      )}

      {/* LAYER 3A-Right: Collapsible Right-Edge Expand Tab (Visible when right sidebar is collapsed!) */}
      {stagePosture === 'tracing-sheet' &&
        !presentation &&
        ((view.id === 'plan' && ready && !planInspectorOpen) || (sheetOpen && sheetCollapsed)) && (
          <button
            type="button"
            className="dt-right-expand-tab"
            aria-label={view.id === 'plan' ? '展开右侧分区属性边栏' : `展开右侧${view.label}边栏`}
            title="展开右侧边栏 (快捷键 \\)"
            onClick={() => {
              if (view.id === 'plan') setPlanInspectorOpen(true);
              else setSheetCollapsed(false);
            }}
          >
            <PanelRightOpen size={14} aria-hidden="true" />
            <span>{view.id === 'plan' ? `属性 · ${activeZoneShort}` : view.label}</span>
          </button>
        )}

      {/* LAYER 3A-Top (Posture A when right sheet is closed or collapsed): Frameless Floating Top Strip */}
      {stagePosture === 'tracing-sheet' && !sheetVisible && !presentation && (
        <header className="dt-horizon-bar is-plan-float" aria-label="空间画布顶栏">
          <div className="dt-horizon-left">
            {renderStudySelector('float')}
            {sheetOpen && sheetCollapsed && (
              <button
                type="button"
                className="dt-ghost-trigger"
                aria-expanded={false}
                title={`展开右侧${view.label}边栏 (快捷键 \\)`}
                onClick={() => setSheetCollapsed(false)}
              >
                <PanelRightOpen size={14} />
                <span>展开 {view.label}</span>
              </button>
            )}
          </div>
          {renderSystemControls()}
        </header>
      )}

      {/* LAYER 3B (Posture B · infinite-horizon): Full-Bleed Option 1 Frameless Top Horizon Bar */}
      {stagePosture === 'infinite-horizon' && !presentation && (
        <header className="dt-horizon-bar is-infinite" aria-label="全幅视窗导航光带">
          <div className="dt-horizon-left">
            <button
              type="button"
              className="dt-horizon-brand"
              title="返回双层空间玻璃桌"
              onClick={() => navigateChannel('plan')}
            >
              <ArrowLeft size={14} aria-hidden="true" />
              <strong>MATERIA</strong>
              <small>空间桌</small>
            </button>
            {renderStudySelector('infinite')}
          </div>

          <nav className="dt-horizon-nav" aria-label="全幅视窗主频道">
            {views.map((v, i) => {
              const active = view.id === v.id;
              return (
                <button
                  key={v.id}
                  type="button"
                  className={`dt-horizon-tab ${active ? 'is-on' : ''}`}
                  disabled={!ready && i > 0 && v.id !== 'tectonic'}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => navigateChannel(v.id)}
                >
                  <span>{v.label}</span>
                </button>
              );
            })}
            <button
              type="button"
              className={`dt-horizon-tab ${e.realm === 'archive' ? 'is-on' : ''}`}
              aria-current={e.realm === 'archive' ? 'page' : undefined}
              onClick={() => {
                setSheetCollapsed(false);
                transitionDatumView(() => e.setRealm('archive'));
              }}
            >
              <span>{archive.label}</span>
            </button>
          </nav>

          {renderSystemControls()}
        </header>
      )}

      {/* LAYER 2: Single-Edge Translucent Tracing-Glass Sheet (Posture A) OR Full-Bleed Infinite Stage (Posture B) */}
      {(sheetOpen || stagePosture === 'infinite-horizon' || !ready) && (
        <main
          key={view.id}
          className={
            !ready && !sheetOpen
              ? 'dt-work dt-empty-stage rn-craft-edition dt-stage-enter'
              : stagePosture === 'tracing-sheet'
                ? 'dt-work dt-tracing-sheet rn-craft-edition dt-stage-enter'
                : 'dt-work dt-infinite-stage rn-craft-edition dt-stage-enter'
          }
          data-stage={!ready && !sheetOpen ? 'empty' : stagePosture}
        >
          {stagePosture === 'tracing-sheet' && sheetOpen && (
            <>
              <div
                className="dt-sheet-resize-edge"
                role="separator"
                aria-orientation="vertical"
                aria-label="拖拽调节透明硫酸纸工作帘宽度"
                title="拖拽调宽 · 快捷键 \\ 切换预览"
                onPointerDown={startSheetResize}
              />

              <header className="dt-sheet-topbar">
                <div className="dt-sheet-head-left">
                  <h1 className="dt-sheet-title">{view.label}</h1>
                  {ready && e.zone && (
                    <span className="dt-sheet-zone-sync" title="点击左侧露出平面图房间可实时切换联动对象">
                      联动 · {activeZoneShort}
                    </span>
                  )}

                  <div className="dt-sheet-width-switch" role="group" aria-label="透明工作帘宽度档位">
                    {([
                      ['peek', '28%'],
                      ['work', '74%'],
                      ['expand', '90%'],
                    ] as const).map(([key, lbl]) => {
                      const active = customSheetVw == null && sheetPreset === key;
                      return (
                        <button
                          key={key}
                          type="button"
                          aria-pressed={active}
                          className={active ? 'is-on' : ''}
                          onClick={() => {
                            setCustomSheetVw(null);
                            setSheetPreset(key);
                          }}
                        >
                          {lbl}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="dt-sheet-head-right">
                  {renderStudySelector('sheet')}
                  {renderSystemControls()}
                  <button
                    type="button"
                    className="dt-icon-action dt-sheet-collapse"
                    title="收起右侧边栏看完整平面图 (快捷键 \\)"
                    aria-label="收起右侧边栏"
                    onClick={() => setSheetCollapsed(true)}
                  >
                    <PanelRightClose size={15} />
                  </button>
                  <button
                    type="button"
                    className="dt-icon-action dt-sheet-close"
                    title="关闭并返回空间画布"
                    aria-label="关闭并返回空间画布"
                    onClick={() => navigateChannel('plan')}
                  >
                    <X size={15} />
                  </button>
                </div>
              </header>
            </>
          )}

          {ready && view.id !== 'plan' && notice}
          <div className="dt-stage-scroll">{renderChannelContent()}</div>
        </main>
      )}

      {!ready && notice}

      {/* LAYER 3-BOTTOM: Single Permanently-Mounted Floating Translucent 60fps Telemetry Strip */}
      <footer className="dt-telemetry" ref={e.refs.ledgerRef} aria-label="实时造价遥测" hidden={!ready}>
        <div className="dt-tele-primary">
          <span className="dt-tele-caption">
            {ready
              ? e.spatial.total == null
                ? '已知小计'
                : e.anchorFillEnabled && e.anchorFilledCount > 0
                  ? '采购总计 · 含预估'
                  : '采购总计'
              : '采购总计'}
          </span>
          <strong ref={e.refs.grandRef}>{ready ? spatialMoney(e.spatial, true) : '—'}</strong>
        </div>

        <div className="dt-tele-summary">
          {budgetOpen ? (
            <form
              className="dt-budget-form"
              onSubmit={(ev) => {
                ev.preventDefault();
                e.confirmBudget();
                if (!e.budget || (/^\d+(\.\d{1,2})?$/.test(e.budget) && Number(e.budget) <= 1e9))
                  setBudgetOpen(false);
              }}
            >
              <input
                autoFocus
                aria-label="项目预算"
                value={e.budget}
                onChange={(ev) => e.setBudget(ev.target.value)}
                onKeyDown={(ev) => {
                  if (ev.key === 'Escape') {
                    e.setBudget(e.draft?.budget ?? '');
                    setBudgetOpen(false);
                  }
                }}
              />
              <button>确认</button>
            </form>
          ) : (
            <button
              className={`dt-tele-chip dt-budget-datum ${isOverBudget ? 'is-over' : ''}`}
              disabled={!ready || e.busy}
              onClick={() => setBudgetOpen(true)}
            >
              <span>预算 {fmtMoney(e.budgetNum, 0)}</span>
              {budgetVal > 0 && (
                <span className="dt-datum-bar" aria-hidden="true">
                  <i
                    ref={e.refs.budgetBarRef}
                    className={isOverBudget ? 'is-over' : ''}
                    style={{ width: `${budgetPct.toFixed(1)}%` }}
                  />
                </span>
              )}
            </button>
          )}

          {ready && (
            <div ref={pricingPickerRef} className="dt-pricing-pop-wrap">
              <button
                type="button"
                className="dt-pricing-trigger"
                aria-expanded={pricingOpen}
                aria-haspopup="dialog"
                onClick={() => setPricingOpen((v) => !v)}
              >
                <SlidersHorizontal size={13} />
                <span>
                  {e.regionOptions.find((r) => r.id === e.regionId)?.label ?? '全国基准'}
                  {' · '}
                  {e.costLens === 'installed_ref' ? '含辅工' : '主材裸价'}
                  {e.anchorFillEnabled ? ' · 锚点补齐' : ''}
                  {e.spatialConfig.labor.enabled ? ' · 含人工' : ''}
                </span>
                <ChevronDown size={12} className={pricingOpen ? 'dt-rot-180' : ''} />
              </button>

              {pricingOpen && (
                <div className="dt-pricing-pop" role="dialog" aria-label="全屋计价口径与费率设置">
                  <div className="dt-pricing-pop-head">
                    <span>计价口径与参考费率</span>
                    <button
                      type="button"
                      className={`dt-tele-anchor-btn ${e.anchorFillEnabled ? 'is-on' : ''}`}
                      aria-pressed={e.anchorFillEnabled}
                      onClick={() => e.setAnchorFillEnabled((v) => !v)}
                    >
                      <i className="dt-anchor-dot" aria-hidden="true" />
                      <span>{e.anchorFillEnabled ? '锚点补齐 ON' : '开启锚点补齐'}</span>
                    </button>
                  </div>

                  <label className="dt-pricing-pop-row">
                    <span>地区价格系数</span>
                    <select
                      id="dt-hud-region"
                      name="hud_region"
                      aria-label="算量栏城市价格系数"
                      value={e.regionId}
                      onChange={(ev) => e.setRegionId(ev.target.value)}
                    >
                      {e.regionOptions.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.label} ({r.factor.toFixed(2)}×)
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="dt-pricing-pop-row">
                    <span>主材 / 辅工口径</span>
                    <select
                      aria-label="算量栏主材与含辅工口径"
                      value={e.costLens}
                      onChange={(ev) => e.setCostLens(ev.target.value as CostLensId)}
                    >
                      <option value="material_only">主材裸价</option>
                      <option value="installed_ref">含辅工参考</option>
                    </select>
                  </label>

                  <div className="dt-pricing-pop-row">
                    <label className="dt-labor-toggle-row">
                      <input
                        type="checkbox"
                        disabled={e.editLocked || e.budgetDirty}
                        checked={e.spatialConfig.labor.enabled}
                        onChange={(ev) => e.updateLabor({ enabled: ev.target.checked })}
                      />
                      <strong>全屋计入人工与辅料</strong>
                    </label>
                    {e.spatialConfig.labor.enabled && (
                      <div className="dt-labor-grid">
                        {(['floor', 'wall', 'ceiling', 'detail'] as const).map((s) => {
                          const rawVal = laborDrafts[s] ?? e.spatialConfig.labor.rates[s];
                          return (
                            <label key={s}>
                              <span>
                                {SURFACE_NAMES[s]} (¥/{s === 'detail' ? 'm' : 'm²'})
                              </span>
                              <input
                                type="number"
                                min={0}
                                step={0.5}
                                disabled={e.editLocked || e.budgetDirty}
                                value={rawVal}
                                onChange={(ev) => {
                                  const next = ev.target.value;
                                  setLaborDrafts((prev) => ({ ...prev, [s]: next }));
                                  if (next !== '' && Number.isFinite(Number(next)) && Number(next) >= 0) {
                                    e.updateLabor({
                                      rates: { ...e.spatialConfig.labor.rates, [s]: next },
                                    });
                                  }
                                }}
                                onBlur={() => {
                                  setLaborDrafts((prev) => {
                                    const copy = { ...prev };
                                    delete copy[s];
                                    return copy;
                                  });
                                }}
                              />
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          <span className="dt-tele-meta-item dt-odometer-cell">
            富余{' '}
            <b ref={e.refs.overageRef}>
              {stats.overagePct == null ? '待核' : '+' + stats.overagePct.toFixed(1) + '%'}
            </b>
            <span className="dt-tele-packs">
              （<span ref={e.refs.packUnitsRef}>{stats.packUnitBreakdown || '包装待核'}</span>）
            </span>
            <span ref={e.refs.crateDeltaRef} className="dt-crate-jump-pill" hidden />
          </span>

          <span className="dt-tele-meta-item">
            <span ref={e.refs.diffLabelRef}>
              {e.rawDiff == null ? '较基准' : e.rawDiff <= 0 ? '较基准省' : '较基准增'}
            </span>{' '}
            <span ref={e.refs.diffRef}>{e.rawDiff == null ? '待补齐单价' : fmtMoney(Math.abs(e.rawDiff))}</span>
          </span>
        </div>

        <div className="dt-tele-action">
          <small className="dt-status">
            <span className="dt-live-label" ref={e.refs.calcRef} />
          </small>
          {firstPending && pendingZone ? (
            <button
              className="dt-alert-btn"
              disabled={e.areaDirty || e.busy || !!e.uncertain}
              title={e.areaDirty || e.budgetDirty ? '请先完成面积或预算输入' :
                `补齐 ${pendingZone.name} ${SURFACE_NAMES[firstPending.surface]}单价`}
              onClick={jumpToPending}
            >
              补齐 {pendingZone.name.split(' · ')[0]} {SURFACE_NAMES[firstPending.surface]}单价 →
            </button>
          ) : (
            <button
              className="dt-export-cta"
              disabled={!e.canExport}
              title={
                !e.capabilities.serverFileExports ? guestUnavailable.serverFileExports :
                e.hasDraft ? '请先保存当前修改' :
                e.anchorFillEnabled && e.anchorFilledCount > 0
                  ? '正式采购 CSV 仅导出已保存的权威实价（前端锚点预估不写入招标采购表）'
                  : '导出正式工程采购清单 CSV'
              }
              onClick={() => void e.exportCsv()}
            >
              {e.anchorFillEnabled && e.anchorFilledCount > 0 ? '导出实价清单 →' : '导出清单 →'}
            </button>
          )}
        </div>
      </footer>

      {editing && (
        <MaterialEditModal
          card={editing}
          busy={e.busy}
          datumFocus="price"
          saveError={e.error}
          onClose={() => setEditing(null)}
          onSave={async (patch) => {
            const updated = await e.updateMaterial(editing.id, patch);
            if (updated) setEditing(null);
            return !!updated;
          }}
        />
      )}
    </div>
  );
}
