import {
  Box,
  Check,
  ChevronDown,
  Download,
  FileCode2,
  FileUp,
  Layers,
  PanelLeft,
  PanelRight,
  Pencil,
  RotateCcw,
  Save,
  Sparkles,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import DetailDiagram from '@/DetailDiagram';
const MaterialSwatch3D = lazy(() => import('@/MaterialSwatch3D'));
const TectonicWorkspace = lazy(() => import('@/tectonic/TectonicWorkspace'));
import { auditAuroraStudy } from '@/tectonic/auroraTectonicBridge';
import { PRICE_TIER_LABEL, type DetailCategory, type ModuleSize } from '@/detailLibrary';
import { SURFACE_NAMES, type Surface } from '@/spatialCost';
import { formatAreaDisplay, ensureSwatchUrl } from '@/nova/novaShared';
import { formatMoneyFast, polygonAreaM2 } from '@/fastCalc';
import {
  LiveArchiveView,
  LiveCanvasStage,
  LiveCompareView,
  LiveDiscoverView,
  LiveScheduleView,
} from './EditionSharedViews';
import {
  boxesLine,
  qtyFmt,
  spatialCrates,
  spatialMoney,
  spatialSummary,
  type AuroraEngine,
  type StudioTab,
} from './useAuroraEngine';
import { crateShare, type CadPreviewResult } from './studyCanvas';
import { fmtArea, fmtMoney, fmtUnitPrice } from './fmt';
import AuroraCursor from './AuroraCursor';
import {
  AURORA_LAYER_CHANNELS,
  RaunoBarcodeGauge,
  RaunoFlashlightTabs,
  TeLayerEncoders,
  type FlashlightTabItem,
  type LayerChannelId,
} from './RaunoInstruments';
import {
  EDITION_A_CJK_FONTS,
  EDITION_A_SKINS,
  ensureEditionACjkFontLoaded,
  getEditionACjkFont,
  getEditionASkin,
  preloadAllEditionACjkFonts,
  readEditionACjkFont,
  readEditionASkin,
  saveEditionACjkFont,
  saveEditionASkin,
  type EditionACjkFontId,
  type EditionASkinId,
} from './editionATheme';

function CadFloorplanPreview({ contours, yUp, checked, names, hovered, onHover, onToggle }: {
  contours: CadPreviewResult['contours'];
  yUp: boolean;
  checked: Set<string>;
  names: Record<string, string>;
  hovered: string | null;
  onHover: (id: string | null) => void;
  onToggle: (id: string) => void;
}) {
  const plan = useMemo(() => {
    const points = contours.flatMap((c) => c.points);
    const xs = points.map(([x]) => x);
    const ys = points.map(([, y]) => y);
    const left = Math.min(...xs);
    const top = yUp ? Math.max(...ys) : Math.min(...ys);
    const width = Math.max(...xs) - left;
    const height = Math.max(...ys) - Math.min(...ys);
    const pad = Math.max(width, height) * 0.035;
    const yPos = (y: number) => yUp ? top - y : y - top;
    return {
      viewBox: [-pad, -pad, width + 2 * pad, height + 2 * pad].join(' '),
      fontSize: Math.max(width / 44, height / 14),
      rooms: [...contours].sort((a, b) => b.areaRaw - a.areaRaw).map((c) => ({
        id: c.id, name: c.name,
        points: c.points.map(([x, y]) => `${x - left},${yPos(y)}`).join(' '),
        x: c.centroid[0] - left, y: yPos(c.centroid[1]),
      })),
    };
  }, [contours, yUp]);

  return (
    <svg className="rn-cad-plan" viewBox={plan.viewBox} role="group" aria-label="房间轮廓预览">
      {plan.rooms.map((room) => {
        const name = names[room.id] || room.name;
        return (
          <g key={room.id} role="checkbox" tabIndex={0} aria-label={name}
            aria-checked={checked.has(room.id)} className={hovered === room.id ? 'is-hovered' : ''}
            onPointerEnter={() => onHover(room.id)} onPointerLeave={() => onHover(null)}
            onFocus={() => onHover(room.id)} onBlur={() => onHover(null)}
            onClick={() => onToggle(room.id)}
            onKeyDown={(event) => {
              if (event.key === ' ' || event.key === 'Enter') {
                event.preventDefault();
                if (!event.repeat) onToggle(room.id);
              }
            }}>
            <title>{name}</title>
            <polygon points={room.points} vectorEffect="non-scaling-stroke" />
            <text x={room.x} y={room.y} fontSize={plan.fontSize} textAnchor="middle" dominantBaseline="central">{name}</text>
          </g>
        );
      })}
    </svg>
  );
}

function NumericField({
  value,
  min,
  max,
  step,
  disabled,
  ariaLabel,
  onCommit,
}: {
  value: number | string;
  min: number;
  max: number;
  step: number | string;
  disabled?: boolean;
  ariaLabel?: string;
  onCommit: (next: number, raw: string) => void;
}) {
  const [text, setText] = useState(() => String(value));
  const focusedRef = useRef(false);
  useEffect(() => {
    if (!focusedRef.current) setText(String(value));
  }, [value]);
  return (
    <input
      type="number"
      min={min}
      max={max}
      step={step}
      aria-label={ariaLabel}
      disabled={disabled}
      value={text}
      onFocus={() => {
        focusedRef.current = true;
      }}
      onChange={(e) => {
        const raw = e.target.value;
        setText(raw);
        if (raw.trim() === '') return;
        const n = Number(raw);
        if (Number.isFinite(n) && n >= min && n <= max) {
          onCommit(n, raw);
        }
      }}
      onBlur={() => {
        focusedRef.current = false;
        const raw = text.trim();
        const n = Number(raw);
        if (!raw || !Number.isFinite(n)) {
          setText(String(value));
          return;
        }
        const clamped = Math.min(max, Math.max(min, n));
        setText(String(clamped));
        if (String(clamped) !== String(value)) onCommit(clamped, String(clamped));
      }}
    />
  );
}

export default function AuroraEditionA({ engine, onSwitch }: { engine: AuroraEngine; onSwitch: () => void }) {
  const [skinId, setSkinId] = useState<EditionASkinId>(readEditionASkin);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [appearanceTab, setAppearanceTab] = useState<'skins' | 'fonts'>('skins');
  const [cjkFontId, setCjkFontId] = useState<EditionACjkFontId>(readEditionACjkFont);

  // Full-canvas floating tray state (collapsible so canvas can breathe 100%)
  const [leftPodExpanded, setLeftPodExpanded] = useState<boolean>(() =>
    typeof window === 'undefined' ? true : window.innerWidth >= 1120,
  );
  const [rightTrayOpen, setRightTrayOpen] = useState<boolean>(() =>
    typeof window === 'undefined' ? true : window.innerWidth >= 1120,
  );
  const [detailFocus, setDetailFocus] = useState(false);

  const skinSpec = getEditionASkin(skinId);
  const cjkFontSpec = getEditionACjkFont(cjkFontId);
  const theme = skinSpec.mode;
  const editionRef = useRef<HTMLDivElement>(null);
  const skinPickerRef = useRef<HTMLDivElement>(null);
  const swatchRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const shell = editionRef.current?.closest<HTMLElement>('.aurora-editions');
    if (!shell) return;
    shell.dataset.theme = theme;
    shell.dataset.skin = skinId;
    return () => {
      delete shell.dataset.theme;
      delete shell.dataset.skin;
    };
  }, [theme, skinId]);

  useLayoutEffect(() => {
    ensureEditionACjkFontLoaded(cjkFontId);
    const shell = editionRef.current?.closest<HTMLElement>('.aurora-editions');
    if (!shell) return;
    shell.dataset.cjkFont = cjkFontSpec.id;
    shell.style.setProperty('--ed-cjk-body', cjkFontSpec.bodyFamily);
    shell.style.setProperty('--ed-cjk-display', cjkFontSpec.displayFamily);
    shell.style.setProperty('--ed-cjk-tracking', cjkFontSpec.letterSpacing);
    return () => {
      delete shell.dataset.cjkFont;
      shell.style.removeProperty('--ed-cjk-body');
      shell.style.removeProperty('--ed-cjk-display');
      shell.style.removeProperty('--ed-cjk-tracking');
    };
  }, [cjkFontId, cjkFontSpec]);

  useEffect(() => {
    if (!appearanceOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (skinPickerRef.current && !skinPickerRef.current.contains(target)) {
        setAppearanceOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setAppearanceOpen(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [appearanceOpen]);

  // Global keyboard accelerators: 1-4 workflow tabs, [/] floating pods, Ctrl/Cmd+S save, Ctrl/Cmd+Z undo
  useEffect(() => {
    const isEditable = (el: EventTarget | null) => {
      if (!(el instanceof HTMLElement)) return false;
      const tag = el.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const k = e.key.toLowerCase();
        if (k === 's') {
          e.preventDefault();
          if (engine.hasDraft && !engine.busy && !engine.uncertain) void engine.save();
          return;
        }
        if (k === 'z' && !e.shiftKey && !isEditable(e.target)) {
          if (engine.hasDraft && !engine.busy && !engine.uncertain) {
            e.preventDefault();
            engine.revert();
          }
          return;
        }
      }
      if (e.ctrlKey || e.metaKey || e.altKey || isEditable(e.target)) return;
      const tabMap: Record<string, StudioTab> = {
        '1': 'plan',
        '2': 'compare',
        '3': 'discover',
        '4': 'schedule',
        '5': 'tectonic',
      };
      if (e.key in tabMap) {
        const nextTab = tabMap[e.key];
        if (nextTab === 'plan' || nextTab === 'tectonic' || engine.saved) {
          e.preventDefault();
          engine.setRealm('studio');
          engine.setTab(nextTab);
        }
        return;
      }
      if (e.key === '[' && engine.realm === 'studio' && engine.tab === 'plan') {
        e.preventDefault();
        setLeftPodExpanded((v) => !v);
      } else if (e.key === ']' && engine.realm === 'studio' && engine.tab === 'plan') {
        e.preventDefault();
        setRightTrayOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [engine]);

  function selectSkin(next: EditionASkinId) {
    setSkinId(next);
    saveEditionASkin(next);
    setAppearanceOpen(false);
  }

  function openFontsTab() {
    setAppearanceTab('fonts');
    preloadAllEditionACjkFonts();
  }

  function selectCjkFont(next: EditionACjkFontId) {
    ensureEditionACjkFontLoaded(next);
    setCjkFontId(next);
    saveEditionACjkFont(next);
    setAppearanceOpen(false);
  }

  const [ratesOpen, setRatesOpen] = useState(false);
  const [budgetEditing, setBudgetEditing] = useState(false);
  const [roomName, setRoomName] = useState<string | null>(null);
  const [cadModalOpen, setCadModalOpen] = useState(false);
  const [cadPreview, setCadPreview] = useState<CadPreviewResult | null>(null);
  const [cadPreviewBusy, setCadPreviewBusy] = useState(false);
  const [cadSelectedLayers, setCadSelectedLayers] = useState<string[] | null>(null);
  const [cadBridgeOpenings, setCadBridgeOpenings] = useState(true);
  const [cadIncludeBlocks, setCadIncludeBlocks] = useState(true);
  const [cadCheckedIds, setCadCheckedIds] = useState<Set<string>>(() => new Set());
  const [cadHoveredId, setCadHoveredId] = useState<string | null>(null);
  const [cadNameMap, setCadNameMap] = useState<Record<string, string>>({});
  const [cadPreviewError, setCadPreviewError] = useState('');
  const cadPreviewSeqRef = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const importFloorplan = () => {
    if (engine.canImportFloorplan()) fileInput.current?.click();
  };

  useEffect(() => {
    if (!cadModalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setCadModalOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cadModalOpen]);

  const loadCadPreview = useCallback(async (opts: {
    layers?: string[] | null;
    bridge?: boolean;
    blocks?: boolean;
    resetSelections?: boolean;
  } = {}) => {
    const reqSeq = ++cadPreviewSeqRef.current;
    setCadPreviewBusy(true);
    setCadPreviewError('');
    const outcome = await engine.previewContours({
      include_layers: opts.layers === undefined ? cadSelectedLayers : opts.layers,
      bridge_openings: opts.bridge ?? cadBridgeOpenings,
      include_blocks: opts.blocks ?? cadIncludeBlocks,
    });
    if (reqSeq !== cadPreviewSeqRef.current) return;
    setCadPreviewBusy(false);
    if (outcome.data) {
      const res = outcome.data;
      setCadPreview(res);
      const validIds = new Set(res.contours.map((c) => c.id));
      if (opts.resetSelections) {
        setCadCheckedIds(validIds);
        setCadNameMap(Object.fromEntries(res.contours.map((c) => [c.id, c.name])));
      } else {
        // Preserve intentional empty selection; only add newly discovered IDs when refreshing options
        setCadCheckedIds((prev) => {
          const next = new Set<string>();
          for (const id of prev) {
            if (validIds.has(id)) next.add(id);
          }
          return next;
        });
        setCadNameMap((prev) => {
          const next: Record<string, string> = {};
          for (const c of res.contours) next[c.id] = prev[c.id] ?? c.name;
          return next;
        });
      }
    } else {
      setCadPreview(null);
      setCadCheckedIds(new Set());
      if (outcome.error) setCadPreviewError(outcome.error);
    }
  }, [engine, cadSelectedLayers, cadBridgeOpenings, cadIncludeBlocks]);

  function toggleCadRoom(id: string) {
    setCadCheckedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function selectCadLayers(layers: string[] | null) {
    setCadSelectedLayers(layers);
    void loadCadPreview({ layers });
  }

  const openCadPreviewModal = () => {
    setCadHoveredId(null);
    setCadModalOpen(true);
    setCadSelectedLayers(null);
    setCadBridgeOpenings(true);
    setCadIncludeBlocks(true);
    void loadCadPreview({ layers: null, bridge: true, blocks: true, resetSelections: true });
  };
  useEffect(() => {
    setRoomName(null);
  }, [engine.selectedId, engine.floorplan?.id]);

  function saveRoomName() {
    if (roomName?.trim()) engine.renameRoom(roomName);
    setRoomName(null);
  }

  const zones = engine.source?.zones ?? [];
  const surface = engine.rightTab === 'wall' || engine.rightTab === 'ceiling' ? engine.rightTab : 'floor';
  const activeChannel: LayerChannelId = detailFocus ? 'detail' : surface;
  const activeChannelSpec = AURORA_LAYER_CHANNELS.find((c) => c.id === activeChannel) ?? AURORA_LAYER_CHANNELS[0];
  const view = engine.realm === 'archive' ? 'archive' : engine.tab;
  const isPlanCanvas = engine.realm === 'studio' && engine.tab === 'plan';

  const handleSelectChannel = useCallback(
    (ch: LayerChannelId) => {
      if (ch === 'detail') {
        setDetailFocus(true);
      } else {
        setDetailFocus(false);
        engine.setRightTab(ch);
      }
      setRightTrayOpen(true);
    },
    [engine],
  );

  useLayoutEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const settle = swatchRef.current?.animate(
      [
        { opacity: 0.78, transform: 'translate3d(0, 3px, 0)' },
        { opacity: 1, transform: 'translate3d(0, 0, 0)' },
      ],
      { duration: 180, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' },
    );
    return () => settle?.cancel();
  }, [engine.selectedId, surface, detailFocus, view]);

  const tectonicAudit = useMemo(() => auditAuroraStudy(engine), [engine]);

  const studioTabItems = useMemo<readonly FlashlightTabItem<StudioTab>[]>(
    () => [
      { id: 'plan', stepNo: '01', label: '空间画布', disabled: false },
      {
        id: 'compare',
        stepNo: '02',
        label: '横向比选',
        disabled: !engine.saved,
        badge:
          engine.pinned.length > 0 ? (
            <sup className="rn-tab-count code-mono">{engine.pinned.length}</sup>
          ) : undefined,
      },
      { id: 'discover', stepNo: '03', label: '材料库', disabled: !engine.saved },
      { id: 'schedule', stepNo: '04', label: '采购清单', disabled: !engine.saved },
      {
        id: 'tectonic',
        stepNo: '05',
        label: '建构排雷',
        disabled: false,
        badge:
          tectonicAudit.ready && tectonicAudit.blockingCount + tectonicAudit.warningCount > 0 ? (
            <sup className="rn-tab-count code-mono">
              {tectonicAudit.blockingCount || tectonicAudit.warningCount}
            </sup>
          ) : undefined,
      },
    ],
    [engine.pinned.length, engine.saved, tectonicAudit.ready, tectonicAudit.blockingCount, tectonicAudit.warningCount],
  );

  const wall = engine.selectedWall;
  const ceiling = engine.selectedCeiling;
  const room = engine.spatial.rooms[engine.selectedId];
  const { wall: walls, ceiling: ceilings, details, modules } = engine.spatialCatalog;
  const wallSpec = walls.find((w) => w.id === wall.materialId);
  const ceilingSpec = ceilings.find((c) => c.id === ceiling.materialId);
  const surfaceSpec = surface === 'wall' ? wallSpec : ceilingSpec;
  const surfaceCard = engine.pool.find((c) => c.id === surfaceSpec?.id);
  const detailCategory: DetailCategory =
    surface === 'ceiling' ? 'ceiling_cove' : surface === 'wall' ? 'wall_floor' : 'floor_splice';
  const detailId =
    surface === 'ceiling'
      ? ceiling.enabled
        ? ceiling.coveDetailId
        : null
      : surface === 'wall'
        ? wall.enabled
          ? wall.detailId
          : null
        : engine.selectedSplice.enabled
          ? engine.selectedSplice.detailId
          : null;
  const activeDet = details.find((d) => d.id === detailId);
  const detailRow = engine.spatial.rows.find(
    (r) => r.layer === 'linear' && r.id === detailId && r.zoneIds.includes(engine.selectedId),
  );
  const length = surface === 'ceiling' ? room?.cove : surface === 'wall' ? room?.skirting : room?.seam;
  const editDisabled = !engine.zone || engine.editLocked;
  const floorRule = engine.currentFloorRule;
  const rateSurfaces = Object.keys(SURFACE_NAMES) as Surface[];

  const groups = (engine.current?.[engine.scheme].computed.estimate.groups ?? []) as Array<{
    pack_count?: string | null;
  }>;
  const packs = spatialCrates(engine.spatial, engine.selectedId, surface);
  const totalCrates =
    engine.scheme === 'replacement'
      ? packs.total
      : engine.liveSnapshot?.baseline.totalBoxes ??
        groups.reduce((sum, group) => sum + Number(group.pack_count ?? 0), 0);
  const share =
    engine.scheme === 'replacement'
      ? packs
      : crateShare(totalCrates, engine.zoneAreaNum, engine.currentCard?.packSizeM2, engine.wasteRate);
  const crateDots = Array.from({ length: 24 }, (_, idx) => {
    if (totalCrates <= 0) return '';
    if (idx < share.dots) return 'is-blue';
    return 'is-ink';
  });

  const detailOptions = details.filter((d) => d.category === detailCategory);
  const activeZoneShort = engine.zone?.name.split(' · ')[0] ?? '未选分区';
  const activeMaterialTitle =
    surface === 'floor' ? engine.currentCard?.name ?? '待选材' : surfaceSpec?.name ?? '未启用';
  const activeSwatchColor =
    surface === 'floor' ? engine.currentCard?.color ?? '#8E929B' : surfaceSpec?.color ?? '#8E929B';

  const detailDisabled =
    editDisabled ||
    (surface === 'floor' && !engine.selectedSplice.enabled) ||
    (surface === 'wall' && !wall.enabled) ||
    (surface === 'ceiling' && !ceiling.enabled);

  const detailNodeSection = (
    <section className={`rn-detail-block ${detailFocus ? 'is-focused' : ''} ${!activeDet && !detailFocus ? 'is-compact-empty' : ''}`}>
      <div className="rn-section-head">
        <span className="rn-eyebrow code-mono">
          <span className={`rn-ch-dot ${detailFocus ? 'is-active' : ''}`} aria-hidden="true" />
          L4 构造节点 · {activeDet?.code ?? SURFACE_NAMES[surface]}
        </span>
        <span className="code-mono rn-muted-tag">
          {activeDet
            ? activeDet.unitPrice == null
              ? '待补价'
              : `${PRICE_TIER_LABEL[activeDet.priceTier ?? 'trial']} · ${fmtUnitPrice(activeDet.unitPrice, 'm')}`
            : detailDisabled
              ? '未启用'
              : '未指定'}
        </span>
      </div>

      {(activeDet || detailFocus) && (
        <div className="rn-cad-aperture">
          {activeDet ? (
            <DetailDiagram svgKey={activeDet.svgKey} />
          ) : (
            <span className="code-mono rn-muted-tag">请选择收口型材查看剖面节点</span>
          )}
        </div>
      )}

      <div className="rn-detail-foot">
        {detailDisabled ? (
          <span className="rn-muted-tag code-mono">
            {surface === 'floor'
              ? '未启用双拼 · 开启后可选收口节点'
              : `未启用${SURFACE_NAMES[surface]} · 开启后可选收口节点`}
          </span>
        ) : (
          <>
            <select
              aria-label="选择施工节点剖面"
              className="rn-select"
              value={detailId ?? ''}
              onChange={(e) => {
                const value = e.target.value || null;
                if (surface === 'ceiling') engine.updateCeiling({ coveDetailId: value });
                else if (surface === 'wall') engine.updateWall({ detailId: value });
                else engine.updateSplice({ detailId: value });
              }}
            >
              <option value="">本区不计节点</option>
              {detailOptions.map((d) => (
                <option key={d.id} value={d.id} title={`${d.code} · ${d.name}`}>
                  {d.name}
                </option>
              ))}
            </select>
            {(detailRow || activeDet) && (
              <span className="code-mono rn-detail-qty">
                {detailRow ? (
                  <>
                    {qtyFmt(length)} m · {detailRow.packCount ?? '待核'} {detailRow.packUnit?.split(' ')[0]}
                  </>
                ) : (
                  `${activeDet?.packLengthM} m/根`
                )}
              </span>
            )}
          </>
        )}
      </div>
    </section>
  );

  return (
    <div
      ref={editionRef}
      className="edition-a rn-craft-edition"
      data-theme={theme}
      data-skin={skinId}
      data-presentation={engine.presentation || undefined}
    >
      <AuroraCursor rootRef={editionRef} />

      {/* TOP CALIPER BAR — Rauno Barcode Gauge + Flashlight Specular-Rim Tabs */}
      {!engine.presentation && (
        <header className="ea-header rn-caliper-header no-print">
          <div className="ea-brand-cell">
            <div className="rn-brand-lockup">
              <RaunoBarcodeGauge activeTab={engine.tab} isArchive={engine.realm === 'archive'} />
              <h1 className="ea-logo">MATERIA 材研</h1>
            </div>
            <div className="ea-realm-pair" role="group" aria-label="工作空间切换">
              <button
                type="button"
                aria-pressed={engine.realm === 'studio'}
                className={`ea-realm-btn ${engine.realm === 'studio' ? 'is-on' : ''}`}
                onClick={() => engine.setRealm('studio')}
              >
                工作台
              </button>
              <button
                type="button"
                aria-pressed={engine.realm === 'archive'}
                className={`ea-realm-btn ${engine.realm === 'archive' ? 'is-on' : ''}`}
                onClick={() => engine.setRealm('archive')}
              >
                方案库
              </button>
            </div>
          </div>

          <nav className="ea-tabs-cell" aria-label="主工作流程切换">
            {engine.realm === 'studio' ? (
              <RaunoFlashlightTabs
                items={studioTabItems}
                activeId={engine.tab}
                onSelect={(id) => engine.setTab(id)}
              />
            ) : (
              <span className="rn-archive-pill code-mono">ARCHIVE · 方案档案与版本演化</span>
            )}
          </nav>

          <div className="ea-action-cell">
            <span className="code-mono ea-sync-label" ref={engine.refs.calcRef}>
              {engine.pending
                ? '校准中…'
                : engine.sync === 'synced'
                  ? 'SYNCED'
                  : `60FPS · v${engine.saved?.study.revision ?? 1}`}
            </span>
            <div className="ea-header-actions">
              <button
                type="button"
                className={`ea-theme-btn rn-header-anchor-btn code-mono ${engine.anchorFillEnabled ? 'is-on' : ''}`}
                aria-pressed={engine.anchorFillEnabled}
                title="全局开关：开启后暂无精确报价的材料自动按基准锚点汇入 60fps 空间总价"
                onClick={() => engine.setAnchorFillEnabled((v) => !v)}
              >
                <span className="rn-anchor-dot" aria-hidden="true" />
                <span>{engine.anchorFillEnabled ? '锚点补齐 ON' : '锚点补齐'}</span>
                {engine.anchorFillEnabled && engine.anchorFilledCount > 0 && (
                  <em className="rn-anchor-badge">+{engine.anchorFilledCount}</em>
                )}
                {!engine.anchorFillEnabled && engine.unpricedCount > 0 && (
                  <em className="rn-anchor-badge is-muted">{engine.unpricedCount}待补</em>
                )}
              </button>
              <button type="button" className="ea-theme-btn" onClick={onSwitch}>体验 MATERIA 新版</button>
              <div ref={skinPickerRef} className="ea-skin-picker">
                <button
                  type="button"
                  className={`ea-theme-btn ${appearanceOpen ? 'is-open' : ''}`}
                  aria-label="外观设置：切换配色方案与中文字体"
                  aria-expanded={appearanceOpen}
                  aria-haspopup="dialog"
                  title="外观设置（10 套建筑配色 + 中文字体）"
                  onClick={() => setAppearanceOpen((v) => !v)}
                >
                  <span
                    className="ea-skin-dot"
                    aria-hidden="true"
                    style={{
                      background: `linear-gradient(135deg, ${skinSpec.swatchBg} 52%, ${skinSpec.swatchAccent} 52%)`,
                    }}
                  />
                  <span>{skinSpec.shortLabel}</span>
                  <ChevronDown size={11} className="ea-skin-caret" aria-hidden="true" />
                </button>
                {appearanceOpen && (
                  <div className="ea-skin-popover rn-skin-popover-grouped" role="dialog" aria-label="工作台外观设置">
                    <div className="rn-appearance-head">
                      <div className="ea-skin-pop-head code-mono">APPEARANCE · 工作台外观</div>
                      <div className="rn-appearance-tabs" role="tablist" aria-label="外观分类">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={appearanceTab === 'skins'}
                          className={`rn-appearance-tab ${appearanceTab === 'skins' ? 'is-on' : ''}`}
                          onClick={() => setAppearanceTab('skins')}
                        >
                          配色 (10)
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={appearanceTab === 'fonts'}
                          className={`rn-appearance-tab ${appearanceTab === 'fonts' ? 'is-on' : ''}`}
                          onClick={openFontsTab}
                        >
                          字体 ({cjkFontSpec.shortLabel})
                        </button>
                      </div>
                    </div>

                    {appearanceTab === 'skins' ? (
                      <>
                        {([
                          ['light', '日光看样台 · Daylight (5)'],
                          ['dark', '精密暗房 · Dark (5)'],
                        ] as const).map(([groupMode, groupLabel]) => (
                          <div key={groupMode} className="rn-skin-group">
                            <div className="rn-skin-group-label code-mono">{groupLabel}</div>
                            <div className="rn-skin-grid" role="listbox" aria-label={groupLabel}>
                              {EDITION_A_SKINS.filter((s) => s.mode === groupMode).map((item) => {
                                const active = item.id === skinId;
                                return (
                                  <button
                                    key={item.id}
                                    type="button"
                                    role="option"
                                    aria-selected={active}
                                    className={`ea-skin-option ${active ? 'is-active' : ''}`}
                                    onClick={() => selectSkin(item.id)}
                                  >
                                    <span className="rn-skin-tri" aria-hidden="true">
                                      <i style={{ background: item.swatchBg }} />
                                      <i style={{ background: item.swatchSurface }} />
                                      <i style={{ background: item.swatchAccent }} />
                                    </span>
                                    <span className="ea-skin-meta">
                                      <strong>{item.label}</strong>
                                      <small>{item.subtitle}</small>
                                    </span>
                                    {active && <Check size={12} className="ea-skin-check" aria-hidden="true" />}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        ))}
                      </>
                    ) : (
                      <div className="rn-font-list" role="listbox" aria-label="中文字体方案">
                        {EDITION_A_CJK_FONTS.map((item) => {
                          const active = item.id === cjkFontId;
                          return (
                            <button
                              key={item.id}
                              type="button"
                              role="option"
                              aria-selected={active}
                              className={`ea-skin-option ea-font-option ${active ? 'is-active' : ''}`}
                              onClick={() => selectCjkFont(item.id)}
                            >
                              <span
                                className="ea-font-specimen"
                                aria-hidden="true"
                                style={{ fontFamily: `${item.displayFamily}, 'NSCAuroraVar', sans-serif` }}
                              >
                                {item.specimen}
                              </span>
                              <span className="ea-skin-meta">
                                <strong style={{ fontFamily: `${item.displayFamily}, 'NSCAuroraVar', sans-serif` }}>
                                  {item.label}
                                </strong>
                                <small>{item.subtitle}</small>
                              </span>
                              {active && <Check size={12} className="ea-skin-check" aria-hidden="true" />}
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <button
                type="button"
                className="ea-icon-act"
                title="撤销修改"
                aria-label="撤销未保存修改"
                disabled={!engine.hasDraft || engine.busy || !!engine.uncertain}
                onClick={engine.revert}
              >
                <Undo2 size={13} />
              </button>
              {!(engine.realm === 'studio' && engine.tab === 'schedule') && (
                <button
                  type="button"
                  className="ea-icon-act"
                  title="导出 CSV 清单"
                  aria-label="导出 CSV 采购清单"
                  disabled={!engine.canExport}
                  onClick={() => void engine.exportCsv()}
                >
                  <Download size={13} />
                </button>
              )}
              <button
                type="button"
                className={`ea-save-btn ${engine.canSave ? 'is-armed' : ''}`}
                disabled={engine.uncertain ? engine.busy : !engine.canSave}
                onClick={() => void (engine.uncertain ? engine.verifySave() : engine.save())}
              >
                {engine.canSave ? <Save size={12} /> : <Check size={12} />}
                {engine.canSave
                  ? `保存 v${(engine.saved?.study.revision ?? 1) + 1}`
                  : engine.uncertain
                    ? '核对保存'
                    : engine.pending || engine.busy
                      ? '同步中…'
                      : engine.hasDraft
                        ? '未保存'
                        : `已同步 v${engine.saved?.study.revision ?? 1}`}
              </button>
            </div>
          </div>
        </header>
      )}

      {/* MAIN VIEWPORT: FULL-CANVAS STAGE (plan) OR CLEAN FULL-WIDTH WORKVIEWS */}
      {!engine.saved || !engine.draft ? (
        <main className="ea-empty">
          <div className="ea-empty-box">
            <span className="code-mono" style={{ fontSize: 11, color: 'var(--ed-accent-text)' }}>
              MATERIA WORKBENCH // CRAFT EDITION
            </span>
            <h2>{engine.loading ? '正在连接本地算量引擎…' : engine.error ? '读取失败' : '尚未打开试算研究'}</h2>
            <p>{engine.error || '载入四区域建筑研究样本，体验全画布 60fps 算量与仪器级材料比选。'}</p>
            {!engine.loading && !engine.error && (
              <button
                type="button"
                className="ea-save-btn is-armed"
                disabled={engine.busy || !engine.available}
                onClick={() => void engine.create()}
              >
                打开四区域样本
              </button>
            )}
            {engine.error && (
              <button type="button" className="ea-save-btn is-armed" onClick={() => void engine.load()}>
                重试连接
              </button>
            )}
          </div>
        </main>
      ) : (
        <div
          className={`rn-canvas-universe ${isPlanCanvas ? 'is-plan-canvas' : 'is-subview'}`}
          data-presentation={engine.presentation || undefined}
        >
          {/* FULL-BLEED BACKGROUND STAGE (100% viewport for plan, full-width scroll for subviews) */}
          <main
            key={view}
            className={`rn-stage-main ea-view-enter ${isPlanCanvas ? 'is-fullbleed' : 'is-panel-view'}`}
            onDragOver={(e) => {
              if (engine.tab === 'plan' && e.dataTransfer.types.includes('Files')) {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
              }
            }}
            onDrop={(e) => {
              if (engine.tab !== 'plan' || !e.dataTransfer.files.length) return;
              e.preventDefault();
              void engine.moveFloorplan(e.dataTransfer.files[0]);
            }}
          >
            {isPlanCanvas && (
              <div className="ea-stage-host rn-fullbleed-host">
                <input
                  ref={fileInput}
                  type="file"
                  accept=".dxf,.pdf,.png,.jpg,.jpeg,.webp"
                  hidden
                  aria-label="选择底图文件"
                  onChange={(e) => {
                    const file = e.currentTarget.files?.[0];
                    e.currentTarget.value = '';
                    if (file) void engine.moveFloorplan(file);
                  }}
                />
                {(engine.error || engine.notice || (engine.floorplan && !engine.baseScaleFactor)) && (
                  <div className="ea-canvas-status rn-float-toast code-mono" role={engine.error ? 'alert' : 'status'}>
                    <span>{engine.error || engine.notice || '底图待校准'}</span>
                    {engine.uncertain && (
                      <button
                        type="button"
                        className="ea-mini-link"
                        disabled={engine.busy}
                        onClick={() => void engine.load()}
                      >
                        打开已保存版本
                      </button>
                    )}
                    {engine.error && !engine.uncertain && engine.hasDraft && (
                      <button
                        type="button"
                        className="ea-mini-link"
                        onClick={() => engine.setAttempt((n) => n + 1)}
                      >
                        重试同步
                      </button>
                    )}
                  </div>
                )}
                <LiveCanvasStage engine={engine} variant="a" theme={theme} onImportFloorplan={importFloorplan} />
              </div>
            )}

            {engine.realm === 'studio' && engine.tab === 'compare' && <LiveCompareView engine={engine} variant="a" />}
            {engine.realm === 'studio' && engine.tab === 'discover' && <LiveDiscoverView engine={engine} variant="a" />}
            {engine.realm === 'studio' && engine.tab === 'schedule' && <LiveScheduleView engine={engine} variant="a" />}
            {engine.realm === 'studio' && engine.tab === 'tectonic' && (
              <Suspense fallback={<div className="grid h-full place-items-center text-xs text-muted-foreground">正在加载 TectonicLoop 建构排雷引擎…</div>}>
                <TectonicWorkspace engine={engine} />
              </Suspense>
            )}
            {engine.realm === 'archive' && <LiveArchiveView engine={engine} variant="a" />}
          </main>

          {/* FLOATING OVERLAY LAYER (ONLY ON PLAN CANVAS) */}
          {!engine.presentation && isPlanCanvas && (
            <>
              {/* TOP-LEFT FLOATING TELEMETRY POD (TP-7 Flush OLED + Zones + 24-Dot Crate Matrix) */}
              <aside
                className={`rn-float-pod rn-float-left no-print ${leftPodExpanded ? 'is-open' : 'is-collapsed'}`}
                aria-label="造价遥测与空间分区"
              >
                {/* TP-7 Flush Black-Glass OLED Window (Always mounted & live at 60fps) */}
                <div className="te-oled-window">
                  <div className="te-oled-top">
                    <span className="code-mono te-oled-label">
                      <span className="te-led-dot" aria-hidden="true" />
                      <span ref={engine.refs.spatialLabelRef}>{spatialSummary(engine.spatial)}</span>
                    </span>
                    <div className="te-oled-top-right">
                      <span className="code-mono te-oled-area">
                        <span ref={engine.refs.totalAreaRef}>{engine.displayArea}</span> m²
                      </span>
                      <button
                        type="button"
                        className="te-oled-toggle"
                        aria-expanded={leftPodExpanded}
                        aria-label={leftPodExpanded ? '收起分区与整箱面板' : '展开分区与整箱面板'}
                        title={leftPodExpanded ? '收起详情释放画布' : '展开分区与整箱详情'}
                        onClick={() => setLeftPodExpanded((v) => !v)}
                      >
                        <ChevronDown size={13} className={leftPodExpanded ? 'is-rot' : ''} />
                      </button>
                    </div>
                  </div>

                  <div className="te-oled-main">
                    <strong className="te-oled-num display-light" ref={engine.refs.grandRef}>
                      {spatialMoney(engine.spatial, true)}
                    </strong>
                    <div className="te-oled-pack code-mono">
                      <span ref={engine.refs.boxesRef}>
                        {(engine.scheme === 'replacement'
                          ? packs.line
                          : boxesLine(engine.hasFast ? engine.liveSnapshot : null, engine.current, engine.scheme)) ||
                          'CALC'}
                      </span>
                    </div>
                  </div>

                  <div className="te-oled-foot">
                    <span className="code-mono te-oled-diff">
                      <span ref={engine.refs.diffLabelRef}>
                        {engine.rawDiff == null ? '整铺差额' : engine.rawDiff <= 0 ? '较基准省' : '较基准增'}
                      </span>{' '}
                      <strong
                        ref={engine.refs.diffRef}
                        data-tone={engine.rawDiff == null ? '' : engine.rawDiff <= 0 ? 'good' : 'bad'}
                      >
                        {engine.rawDiff == null ? '待计价' : formatMoneyFast(Math.abs(engine.rawDiff))}
                      </strong>
                    </span>

                    {budgetEditing ? (
                      <div className="te-budget-inline">
                        <input
                          autoFocus
                          aria-label="输入目标预算"
                          className="ea-budget-edit code-mono"
                          placeholder="元"
                          value={engine.budget}
                          onChange={(e) => engine.setBudget(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              engine.confirmBudget();
                              setBudgetEditing(false);
                            }
                            if (e.key === 'Escape') {
                              engine.setBudget(engine.draft?.budget ?? '');
                              setBudgetEditing(false);
                            }
                          }}
                        />
                        <button
                          type="button"
                          className="ea-budget-ok"
                          title="确认预算"
                          aria-label="确认目标预算"
                          onClick={() => {
                            engine.confirmBudget();
                            setBudgetEditing(false);
                          }}
                        >
                          <Check size={10} />
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className={`te-budget-chip code-mono ${engine.grandGap != null && engine.grandGap < 0 ? 'is-over-chip' : ''}`}
                        title="点击设定或修改预算目标"
                        onClick={() => setBudgetEditing(true)}
                      >
                        <span
                          ref={engine.refs.budgetStatusRef}
                          className={engine.grandGap != null && engine.grandGap < 0 ? 'is-over' : undefined}
                        >
                          {engine.draft.budget == null
                            ? '设预算'
                            : engine.grandGap == null
                              ? `预算 ${fmtMoney(engine.draft.budget, 0)}`
                              : `${engine.grandGap < 0 ? '超 ' : '余 '}${formatMoneyFast(Math.abs(engine.grandGap))}`}
                        </span>
                        <Pencil size={9} />
                      </button>
                    )}
                  </div>
                </div>

                {/* Collapsible Body (stays mounted in DOM for 60fps direct-DOM refs!) */}
                <div className="rn-pod-body" aria-hidden={!leftPodExpanded}>
                  {/* 1px Hairline 4-Channel Cost Strip */}
                  <div className="rn-hairline-costs code-mono">
                    {(['floor', 'wall', 'ceiling', 'detail'] as const).map((key, idx) => {
                      const ch = AURORA_LAYER_CHANNELS[idx];
                      const active = activeChannel === key;
                      return (
                        <button
                          key={key}
                          type="button"
                          className={`rn-cost-cell ${active ? 'is-active' : ''}`}
                          onClick={() => handleSelectChannel(key)}
                        >
                          <span className="rn-cost-head">
                            <i className={`rn-ch-dot ${active ? 'is-active' : ''}`} aria-hidden="true" />
                            <span>{ch.channel}</span>
                            {SURFACE_NAMES[key]}
                          </span>
                          <b
                            ref={(el) => {
                              engine.refs.spatialBreakdownRefs.current[key] = el;
                            }}
                          >
                            {spatialMoney(engine.spatial.surfaces[key])}
                          </b>
                        </button>
                      );
                    })}
                  </div>

                  {/* Labor toggle hairline row */}
                  <div className="rn-labor-row code-mono">
                    <button
                      type="button"
                      className={`rn-chip-btn ${engine.spatialConfig.labor.enabled ? 'is-on' : ''}`}
                      aria-pressed={engine.spatialConfig.labor.enabled}
                      disabled={engine.busy || !!engine.uncertain}
                      onClick={() => engine.updateLabor({ enabled: !engine.spatialConfig.labor.enabled })}
                    >
                      含人工辅料
                    </button>
                    <button
                      type="button"
                      className="rn-link-btn"
                      aria-expanded={ratesOpen}
                      onClick={() => setRatesOpen((v) => !v)}
                    >
                      费率 {ratesOpen ? '▴' : '▾'}
                    </button>
                    {engine.spatialConfig.labor.enabled && (
                      <span
                        className="rn-labor-val"
                        ref={(el) => {
                          engine.refs.spatialBreakdownRefs.current.labor = el;
                        }}
                      >
                        {spatialMoney(engine.spatial.layers.labor)}
                      </span>
                    )}
                  </div>

                  {/* Global Anchor Fill + City Factor + Scope Lens Hairline Row */}
                  <div className="rn-labor-row rn-pod-anchor-row code-mono">
                    <button
                      type="button"
                      className={`rn-chip-btn ${engine.anchorFillEnabled ? 'is-on' : ''}`}
                      aria-pressed={engine.anchorFillEnabled}
                      title="开启后，未填精确单价的房间自动采用基准价格锚点补齐 60fps 总价"
                      onClick={() => engine.setAnchorFillEnabled((v) => !v)}
                    >
                      锚点补齐预估{engine.anchorFillEnabled && engine.anchorFilledCount > 0 ? ` (+${engine.anchorFilledCount})` : ''}
                    </button>
                    <select
                      className="rn-pod-mini-sel code-mono"
                      aria-label="城市系数"
                      value={engine.regionId}
                      onChange={(e) => engine.setRegionId(e.target.value)}
                    >
                      {engine.regionOptions.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.label}
                        </option>
                      ))}
                    </select>
                    <select
                      className="rn-pod-mini-sel code-mono"
                      aria-label="费用口径"
                      value={engine.costLens}
                      onChange={(e) => engine.setCostLens(e.target.value as 'material_only' | 'installed_ref')}
                    >
                      <option value="material_only">主材</option>
                      <option value="installed_ref">含辅工</option>
                    </select>
                  </div>

                  {ratesOpen && (
                    <div className="rn-labor-rates">
                      {rateSurfaces.map((key) => (
                        <label key={key} className="rn-rate-item">
                          <span>
                            {SURFACE_NAMES[key]} <small>¥/{key === 'detail' ? 'm' : 'm²'}</small>
                          </span>
                          <NumericField
                            min={0}
                            max={1000000}
                            step={0.01}
                            ariaLabel={`${SURFACE_NAMES[key]}人工辅料费率`}
                            disabled={engine.busy || !!engine.uncertain}
                            value={engine.spatialConfig.labor.rates[key]}
                            onCommit={(_, raw) => {
                              engine.updateLabor({
                                rates: { ...engine.spatialConfig.labor.rates, [key]: raw },
                              });
                            }}
                          />
                        </label>
                      ))}
                    </div>
                  )}

                  {/* Spatial Zones Hairline List */}
                  <div className="rn-section-divider" />
                  <div className="rn-section-head">
                    <span className="rn-eyebrow code-mono">ZONES · 空间分区</span>
                    <span className="code-mono rn-muted-tag">{zones.length} 区</span>
                  </div>
                  <div className="rn-zone-list">
                    {zones.map((z) => {
                      const on = z.id === engine.selectedId;
                      const key = engine.draft?.assignments[z.id];
                      const c = engine.allCards.find((item) => item.applyToken === key || item.id === key);
                      const m = engine.draft?.measurements[z.id];
                      return (
                        <button
                          key={z.id}
                          type="button"
                          aria-current={on ? 'true' : undefined}
                          className={`rn-zone-row ${on ? 'is-on' : ''}`}
                          onClick={() => engine.selectZone(z.id)}
                        >
                          <span
                            className="rn-zone-chip"
                            style={{ background: c?.color ?? '#8E929B' }}
                            aria-hidden="true"
                          />
                          <span className="rn-zone-meta">
                            <strong>{z.name.split(' · ')[0]}</strong>
                            <small className="code-mono">{c?.name ?? '待选材'}</small>
                          </span>
                          <span className="rn-zone-qty code-mono">
                            <span
                              ref={(el) => {
                                engine.refs.zoneAreaRefs.current[z.id] = el;
                              }}
                            >
                              {qtyFmt(m?.quantity)}
                            </span>
                            {'\u202Fm²'}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {/* Study switcher */}
                  <div className="rn-study-row">
                    <span className="rn-eyebrow code-mono">STUDY</span>
                    <select
                      className="rn-select"
                      aria-label="切换比选研究"
                      value={engine.targetValue}
                      disabled={engine.busy || engine.loading}
                      onChange={(e) => engine.switchStudy(e.target.value)}
                    >
                      <option value="legacy">四区域室内试算 (Demo)</option>
                      {engine.studies.map((s) => (
                        <option key={`${s.workspace}:${s.id}`} value={`confirmed:${s.workspace}:${s.id}`}>
                          {s.name} · v{s.revision}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* 24-Dot Precision Crate Matrix */}
                  <div className="rn-section-divider" />
                  <div className="rn-crate-section">
                    <div className="rn-section-head">
                      <span className="rn-eyebrow code-mono">
                        {surface === 'floor' ? 'CRATE · 整箱分布' : `${SURFACE_NAMES[surface]}包装`}
                      </span>
                      <span className="code-mono rn-accent-tag" ref={engine.refs.crateShareRef}>
                        {engine.scheme === 'replacement' ? packs.roomLabel : `本区 ${share.boxes} 箱`}
                      </span>
                    </div>
                    <p
                      className="rn-muted-tag rn-crate-empty code-mono"
                      hidden={totalCrates > 0}
                      ref={engine.refs.crateEmptyRef}
                    >
                      包装规格待核 · 暂无法折算箱数
                    </p>
                    <div
                      className="ea-dots-grid rn-dots-grid"
                      aria-hidden="true"
                      hidden={totalCrates <= 0}
                      ref={engine.refs.crateDotsRef}
                    >
                      {crateDots.map((cls, i) => (
                        <span key={i} className={`ea-dot-unit ${cls}`} />
                      ))}
                    </div>
                    <div
                      className="rn-crate-legend code-mono"
                      hidden={totalCrates <= 0}
                      ref={engine.refs.crateLegendRef}
                    >
                      {`■ 本区 ${share.boxes} 箱　▪ 其余 ${Math.max(0, totalCrates - share.boxes)} 箱 · 共 ${totalCrates}`}
                    </div>
                    <div className="rn-scheme-totals code-mono">
                      <span>
                        基准 <b ref={engine.refs.baselineRef}>{engine.displayBaseline}</b>
                      </span>
                      <span>
                        替换 <b ref={engine.refs.replacementRef}>{engine.displayReplacement}</b>
                      </span>
                    </div>
                  </div>
                </div>
              </aside>

              {/* TOP-RIGHT FLOATING SPECIMEN TRAY (OP-1 4-Color Encoders + Swatch + 1px Spec Table + Detail CAD) */}
              <aside
                className={`rn-float-pod rn-float-right no-print ${rightTrayOpen ? 'is-open' : 'is-collapsed'}`}
                aria-label="材质标本与构造参数"
              >
                {/* Compact Header Bar (Always visible; acts as sleek floating pill when collapsed) */}
                <div className="rn-tray-head">
                  <div className="rn-tray-title">
                    <span
                      className="rn-tray-swatch-dot"
                      style={{ background: activeSwatchColor }}
                      aria-hidden="true"
                    />
                    {rightTrayOpen ? (
                      <span className="rn-tray-expanded-title code-mono" title={`${activeZoneShort} · ${activeChannelSpec.channel} ${activeChannelSpec.label}`}>
                        {activeZoneShort} · {activeChannelSpec.channel} {activeChannelSpec.label}
                      </span>
                    ) : (
                      <>
                        <span className="rn-ch-badge code-mono">
                          <i className="rn-ch-dot is-active" aria-hidden="true" />
                          {activeChannelSpec.channel} {activeChannelSpec.label}
                        </span>
                        <span className="rn-tray-collapsed-name">{activeMaterialTitle}</span>
                      </>
                    )}
                  </div>
                  <button
                    type="button"
                    className="rn-collapse-btn"
                    aria-expanded={rightTrayOpen}
                    aria-label={rightTrayOpen ? '收起标本托盘' : '展开标本托盘'}
                    title={rightTrayOpen ? '收起托盘释放画布' : '展开标本托盘'}
                    onClick={() => setRightTrayOpen((v) => !v)}
                  >
                    <ChevronDown size={13} className={rightTrayOpen ? 'is-rot' : ''} />
                  </button>
                </div>

                {/* OP-1 4-Color 1:1 Layer Encoders Strip */}
                <div className="rn-encoders-bar">
                  <TeLayerEncoders activeChannel={activeChannel} onSelect={handleSelectChannel} />
                </div>

                {/* Tray Body (stays mounted so activeZoneAreaRef & areaInputRef stay live at 60fps!) */}
                <div ref={swatchRef} className="rn-pod-body rn-tray-body" aria-hidden={!rightTrayOpen}>
                  {detailFocus && detailNodeSection}

                  {/* Specimen Plate & Material Switcher */}
                  <section className="rn-specimen-block">
                    <div className="rn-section-head">
                      <span className="rn-eyebrow code-mono">
                        {surface === 'floor' ? (engine.currentCard?.brand || '当前标本') : (surfaceSpec?.code || '当前标本')}
                      </span>
                      {(surface === 'floor' || surfaceCard?.imageUrl) && (
                        <div className="rn-head-links">
                          <button
                            type="button"
                            className={`rn-link-btn code-mono ${engine.ledger3D ? 'is-on' : ''}`}
                            onClick={() => engine.setLedger3D((v) => !v)}
                          >
                            <Box size={11} /> {engine.ledger3D ? '2D' : '3D'}
                          </button>
                          <button
                            type="button"
                            className="rn-link-btn code-mono"
                            onClick={() => engine.setTab('compare')}
                          >
                            比选 ↗
                          </button>
                        </div>
                      )}
                    </div>

                    {surface !== 'floor' ? (
                      <>
                        {engine.ledger3D && surfaceCard?.imageUrl ? (
                          <div className="rn-swatch-3d-frame">
                            <MaterialSwatch3D
                              imageUrl={surfaceCard.imageUrl}
                              name={surfaceCard.name}
                              color={surfaceCard.color}
                            />
                          </div>
                        ) : (
                          <div
                            className="rn-spec-plate"
                            data-surface={surface}
                            style={{
                              backgroundColor: surfaceSpec?.color,
                              backgroundSize:
                                surface === 'ceiling' && ceiling.moduleSize !== '按覆盖面积'
                                  ? `${modules[ceiling.moduleSize].lengthMm / 18}px ${modules[ceiling.moduleSize].widthMm / 18}px`
                                  : undefined,
                            }}
                          >
                            {surfaceCard?.imageUrl && <img src={surfaceCard.imageUrl} alt={surfaceCard.name} />}
                            <span className="rn-plate-tag code-mono">
                              {surface === 'ceiling' ? ceiling.moduleSize : wallSpec?.spec}
                            </span>
                          </div>
                        )}

                        <div className="rn-mat-headline">
                          <strong title={surfaceSpec?.name}>{surfaceSpec?.name}</strong>
                          <span className="display-light rn-mat-price">
                            {surfaceSpec?.unitPrice == null
                              ? wall.materialId === 'wall-none' && surface === 'wall'
                                ? '未启用'
                                : '待补价'
                              : fmtUnitPrice(surfaceSpec.unitPrice, 'm²')}
                          </span>
                        </div>

                        {/* 1px Hairline Ruled Technical Spec Strip (TE style, zero card boxes) */}
                        <div className="rn-hairline-specs code-mono">
                          <div>
                            <small>THICKNESS</small>
                            <span>{surfaceSpec?.thickness ?? '—'}</span>
                          </div>
                          <div>
                            <small>{surface === 'ceiling' ? 'NRC' : 'FIRE'}</small>
                            <span>
                              {surface === 'ceiling'
                                ? ceiling.nrc == null
                                  ? '待核'
                                  : Number(ceiling.nrc).toFixed(2)
                                : surfaceSpec?.fireRating ?? '待核'}
                            </span>
                          </div>
                          <div>
                            <small>PACK</small>
                            <span>
                              {surface === 'ceiling'
                                ? ceiling.moduleSize === '按覆盖面积'
                                  ? ceilingSpec?.packSizeM2
                                    ? `${fmtArea(ceilingSpec.packSizeM2)}/包`
                                    : '待核'
                                  : ceilingSpec?.panelsPerPack === 1
                                    ? '整张'
                                    : `${ceilingSpec?.panelsPerPack}张/箱`
                                : wallSpec?.packUnit ?? '待核'}
                            </span>
                          </div>
                        </div>
                        {surface === 'ceiling' && ceilingSpec?.sourceUrl && (
                          <div className="rn-source-row code-mono">
                            <span>{ceilingSpec.fireRating ?? '防火待核'}</span>
                            <a href={ceilingSpec.sourceUrl} target="_blank" rel="noreferrer">
                              公开规格 ↗
                            </a>
                          </div>
                        )}
                      </>
                    ) : engine.ledger3D && engine.currentCard ? (
                      <div className="rn-swatch-3d-frame">
                        <Suspense fallback={<div className="code-mono rn-muted-tag" style={{ padding: 12 }}>加载 3D 样板…</div>}>
                          <MaterialSwatch3D
                            imageUrl={ensureSwatchUrl(engine.currentCard.imageUrl, engine.currentCard.color)}
                            name={engine.currentCard.name}
                            color={engine.currentCard.color}
                          />
                        </Suspense>
                      </div>
                    ) : (
                      <>
                        <div
                          className="rn-spec-plate"
                          style={{ backgroundColor: engine.currentCard?.color ?? '#8E929B' }}
                        >
                          <img
                            src={ensureSwatchUrl(
                              engine.currentCard?.imageUrl,
                              engine.currentCard?.color ?? '#8E929B',
                            )}
                            alt={engine.currentCard?.name ?? '选材小样'}
                            onError={(e) => {
                              e.currentTarget.hidden = true;
                            }}
                          />
                          <span className="rn-plate-tag code-mono">
                            {engine.currentCard?.spec ?? '规格待核'}
                            {engine.currentCard?.thickness && engine.currentCard.thickness !== '待补充'
                              ? ` · ${engine.currentCard.thickness}`
                              : ''}
                          </span>
                        </div>

                        <div className="rn-mat-headline">
                          <strong title={engine.currentCard?.name}>{engine.currentCard?.name ?? '待选材'}</strong>
                          <span className="display-light rn-mat-price">
                            {floorRule?.unitPrice != null
                              ? fmtUnitPrice(floorRule.unitPrice, floorRule.priceUnit === 'pack' ? '包' : 'm²')
                              : '待补价'}
                          </span>
                        </div>

                        {/* 1px Hairline Ruled Technical Spec Strip */}
                        {(() => {
                          const fireVal = engine.currentCard?.fireRating;
                          const slipVal = engine.currentCard?.slipRating;
                          const packVal = engine.currentCard?.packSizeM2;
                          const isPendingSpec = (v?: string | null) =>
                            !v || v === '待核' || v === '待补充' || v === '—';
                          if (isPendingSpec(fireVal) && isPendingSpec(slipVal) && !packVal) {
                            return (
                              <div className="rn-hairline-specs is-all-pending code-mono">
                                <button
                                  type="button"
                                  className="rn-link-btn rn-pending-cta code-mono"
                                  onClick={() => engine.setTab('discover')}
                                >
                                  参数待补 3 项 · 去材料库 →
                                </button>
                              </div>
                            );
                          }
                          return (
                            <div className="rn-hairline-specs code-mono">
                              <div>
                                <small>FIRE</small>
                                <span>{fireVal ?? '待核'}</span>
                              </div>
                              <div>
                                <small>SLIP</small>
                                <span>{slipVal ?? '待核'}</span>
                              </div>
                              <div>
                                <small>PACK</small>
                                <span>{packVal ? `${fmtArea(packVal)}/箱` : '待核'}</span>
                              </div>
                            </div>
                          );
                        })()}
                      </>
                    )}

                    {/* Material Selector */}
                    {surface === 'floor' ? (
                      <div className="rn-mat-select-row">
                        <select
                          className="rn-select"
                          aria-label="选择地面材料"
                          value={engine.currentCard?.id ?? ''}
                          disabled={editDisabled || engine.scheme === 'baseline'}
                          onChange={(e) => {
                            const card = engine.allCards.find((c) => c.id === e.target.value);
                            if (card) engine.applyCard(card);
                          }}
                        >
                          {!engine.currentCard && <option value="">待选材</option>}
                          {engine.allCards
                            .filter((card) => card.applyToken && card.domain === 'floor')
                            .map((card) => (
                              <option key={card.id} value={card.id}>
                                {card.name}
                              </option>
                            ))}
                        </select>
                        {floorRule?.priceTier && (
                          <span className="code-mono rn-tier-tag">{PRICE_TIER_LABEL[floorRule.priceTier]}</span>
                        )}
                      </div>
                    ) : surface === 'wall' ? (
                      <select
                        className="rn-select"
                        aria-label="选择墙面饰面"
                        disabled={editDisabled}
                        value={wall.enabled ? wall.materialId : 'wall-none'}
                        onChange={(e) => {
                          const card = engine.pool.find((c) => c.id === e.target.value);
                          if (card) engine.applyCard(card);
                          else
                            engine.updateWall(
                              e.target.value === 'wall-none'
                                ? { enabled: false }
                                : { enabled: true, materialId: e.target.value },
                            );
                        }}
                      >
                        {walls.map((w) => (
                          <option key={w.id} value={w.id}>
                            {w.code} · {w.name}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <select
                        className="rn-select"
                        aria-label="选择吊顶材料"
                        disabled={editDisabled}
                        value={ceiling.enabled ? ceiling.materialId : ''}
                        onChange={(e) => {
                          const card = engine.pool.find((c) => c.id === e.target.value);
                          if (card) {
                            engine.applyCard(card);
                            return;
                          }
                          const spec = ceilings.find((c) => c.id === e.target.value);
                          engine.updateCeiling(
                            spec
                              ? { enabled: true, materialId: spec.id, moduleSize: spec.moduleSizes[0], nrc: spec.nrc }
                              : { enabled: false },
                          );
                        }}
                      >
                        <option value="">暂不计吊顶</option>
                        {ceilings.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.code} · {c.name}
                          </option>
                        ))}
                      </select>
                    )}
                  </section>

                  {/* Net Area & Surface Geometry Controls */}
                  <div className="rn-section-divider" />
                  <section className="rn-area-block">
                    <div className="rn-area-row">
                      <div className="rn-area-metric">
                        <span className="rn-eyebrow code-mono">计价净量 · {SURFACE_NAMES[surface]}</span>
                        <div className="rn-area-giant display-light">
                          <span ref={surface === 'floor' ? engine.refs.activeZoneAreaRef : undefined}>
                            {surface === 'floor'
                              ? qtyFmt(engine.measurement?.quantity)
                              : (surface === 'wall' ? wall.enabled : ceiling.enabled)
                                ? qtyFmt(room?.[surface])
                                : '—'}
                          </span>
                          <small>m²</small>
                        </div>
                      </div>

                      {surface === 'floor' && (
                        <div className="rn-area-input-grp">
                          <input
                            ref={engine.refs.areaInputRef}
                            readOnly={!!engine.draft?.canvas}
                            aria-label="编辑计价净面积"
                            className="rn-inline-num code-mono"
                            value={engine.area}
                            disabled={engine.busy || engine.loading || !!engine.uncertain || !!engine.zone?.locked}
                            onChange={(e) => engine.setArea(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') engine.confirmArea();
                              if (e.key === 'Escape') engine.setArea(formatAreaDisplay(engine.measurement?.quantity));
                            }}
                          />
                          <button
                            type="button"
                            className={`ea-icon-act ${engine.areaDirty ? 'is-armed' : ''}`}
                            disabled={!engine.areaDirty}
                            title="确认计价净量"
                            aria-label="确认修改计价净量"
                            onClick={engine.confirmArea}
                          >
                            <Check size={12} />
                          </button>
                        </div>
                      )}
                    </div>
                    {surface === 'floor' && (() => {
                      const geoArea = engine.zone?.points && engine.baseScaleFactor
                        ? polygonAreaM2(engine.zone.points, engine.baseScaleFactor)
                        : null;
                      const billQty = Number(engine.measurement?.quantity ?? NaN);
                      if (geoArea == null || !Number.isFinite(billQty)) return null;
                      const isOverridden = Math.abs(geoArea - billQty) > 0.05;
                      return (
                        <div className={`rn-area-basis ${isOverridden ? 'is-override' : ''}`}>
                          {isOverridden
                            ? `图形测算 ${fmtArea(geoArea)} · 当前按${engine.draft?.canvas ? '已绑定' : '手动'}计价净量核算${!engine.draft?.canvas && !engine.zone?.locked ? '（可改）' : ''}`
                            : `与图纸图形测算一致（${fmtArea(geoArea)}）`}
                        </div>
                      );
                    })()}

                    {surface === 'floor' ? (
                      <div className="rn-subctrl">
                        <div className="rn-splice-head">
                          <label className="rn-check-label">
                            <input
                              type="checkbox"
                              checked={engine.selectedSplice.enabled}
                              disabled={editDisabled || !engine.zone?.points || engine.scheme === 'baseline'}
                              onChange={(e) => engine.updateSplice({ enabled: e.target.checked })}
                            />
                            <span>
                              地面双拼 ({engine.selectedSplice.axis.toUpperCase()}轴{' '}
                              {Math.round(engine.selectedSplice.ratio * 100)}%)
                            </span>
                          </label>
                          {engine.selectedSplice.enabled && (
                            <button
                              type="button"
                              className="rn-link-btn code-mono"
                              onClick={() =>
                                engine.updateSplice({ axis: engine.selectedSplice.axis === 'x' ? 'y' : 'x' })
                              }
                            >
                              {engine.selectedSplice.axis === 'x' ? 'X轴切' : 'Y轴切'}
                            </button>
                          )}
                        </div>
                        {engine.selectedSplice.enabled ? (
                          <div className="rn-splice-controls">
                            <input
                              aria-label="双拼主材比例"
                              type="range"
                              min={12}
                              max={88}
                              step={1}
                              value={Math.round(engine.selectedSplice.ratio * 100)}
                              onChange={(e) => engine.updateSplice({ ratio: Number(e.target.value) / 100 })}
                              className="rn-simple-range"
                            />
                            <select
                              aria-label="选择双拼副材"
                              className="rn-select"
                              value={engine.selectedSplice.secondaryMaterialId}
                              onChange={(e) => engine.updateSplice({ secondaryMaterialId: e.target.value })}
                            >
                              {engine.floorCandidates.map((fc) => (
                                <option key={fc.id} value={fc.id}>
                                  副材 · {fc.name}
                                  {fc.unitPrice == null ? ' · 待补价' : ''}
                                </option>
                              ))}
                            </select>
                          </div>
                        ) : (
                          <p className="rn-hint code-mono">勾选启用同室双材分区裁切与独立算量</p>
                        )}
                      </div>
                    ) : surface === 'wall' ? (
                      <div className="rn-two-col-inputs">
                        <label>
                          <span className="code-mono">层高 (m)</span>
                          <NumericField
                            min={2}
                            max={6}
                            step={0.1}
                            ariaLabel="墙面层高（米）"
                            disabled={!wall.enabled || editDisabled}
                            value={engine.selectedWall.heightM}
                            onCommit={(v) => engine.updateWall({ heightM: v })}
                          />
                        </label>
                        <label>
                          <span className="code-mono">门窗扣减 (m²)</span>
                          <NumericField
                            min={0}
                            max={20}
                            step={0.5}
                            ariaLabel="门窗扣减面积（平方米）"
                            disabled={!wall.enabled || editDisabled}
                            value={engine.selectedWall.openingDeductionM2}
                            onCommit={(v) => engine.updateWall({ openingDeductionM2: v })}
                          />
                        </label>
                      </div>
                    ) : (
                      <div className="rn-ceiling-ctrl">
                        <label className="rn-field-row">
                          <span className="code-mono">模数</span>
                          <select
                            className="rn-select"
                            aria-label="吊顶模数"
                            disabled={editDisabled || !ceiling.enabled}
                            value={ceiling.moduleSize}
                            onChange={(e) => engine.updateCeiling({ moduleSize: e.target.value as ModuleSize })}
                          >
                            {ceilingSpec?.moduleSizes.map((size) => (
                              <option key={size}>{size}</option>
                            ))}
                          </select>
                        </label>
                        <div className="rn-two-col-inputs">
                          <label>
                            <span className="code-mono">NRC</span>
                            <input
                              type="number"
                              min="0"
                              max="1"
                              step="0.01"
                              value={ceiling.nrc ?? ''}
                              placeholder="待核"
                              disabled={editDisabled || !ceiling.enabled}
                              onChange={(e) => {
                                const val = e.target.value;
                                if (val === '' || (Number(val) >= 0 && Number(val) <= 1))
                                  engine.updateCeiling({ nrc: val || null });
                              }}
                            />
                          </label>
                          <label>
                            <span className="code-mono">灯槽 (m)</span>
                            <input
                              type="number"
                              min="0"
                              max="1000000"
                              step="0.01"
                              value={ceiling.coveLengthM ?? ''}
                              placeholder="按周长"
                              disabled={editDisabled || !ceiling.enabled}
                              onChange={(e) => {
                                const val = e.target.value;
                                if (val === '' || (Number(val) >= 0 && Number(val) <= 1e6))
                                  engine.updateCeiling({ coveLengthM: val || null });
                              }}
                            />
                          </label>
                        </div>
                      </div>
                    )}
                  </section>

                  {!detailFocus && (
                    <>
                      <div className="rn-section-divider" />
                      {detailNodeSection}
                    </>
                  )}
                </div>
              </aside>

              {/* BOTTOM FLOATING MAGNETIC DOCK — Rauno Moving-Ruler Scrubber + Spatial Controls */}
              <div className="rn-bottom-dock no-print" role="toolbar" aria-label="画布底部磁吸主控台">
                {/* Left cluster: Tray toggles + Scheme + View */}
                <div className="rn-dock-group">
                  <button
                    type="button"
                    className={`rn-dock-btn ${leftPodExpanded ? 'is-on' : ''}`}
                    aria-pressed={leftPodExpanded}
                    title={leftPodExpanded ? '收起左侧遥测与分区' : '展开左侧遥测与分区'}
                    onClick={() => setLeftPodExpanded((v) => !v)}
                  >
                    <PanelLeft size={13} />
                    <span>总览</span>
                  </button>
                  <button
                    type="button"
                    className={`rn-dock-btn ${rightTrayOpen ? 'is-on' : ''}`}
                    aria-pressed={rightTrayOpen}
                    title={rightTrayOpen ? '收起右侧标本托盘' : '展开右侧标本托盘'}
                    onClick={() => setRightTrayOpen((v) => !v)}
                  >
                    <PanelRight size={13} />
                    <span>标本</span>
                  </button>
                </div>

                <span className="rn-dock-sep" aria-hidden="true" />

                <div className="rn-dock-seg" role="group" aria-label="方案切换">
                  <button
                    type="button"
                    aria-pressed={engine.scheme === 'baseline'}
                    className={`rn-seg-btn ${engine.scheme === 'baseline' ? 'is-on' : ''}`}
                    onClick={() => engine.setScheme('baseline')}
                  >
                    基准
                  </button>
                  <button
                    type="button"
                    aria-pressed={engine.scheme === 'replacement'}
                    className={`rn-seg-btn ${engine.scheme === 'replacement' ? 'is-on' : ''}`}
                    onClick={() => engine.setScheme('replacement')}
                  >
                    替换
                  </button>
                </div>

                <div className="rn-dock-seg" role="group" aria-label="画布视图切换">
                  {(
                    [
                      ['2d', '2D'],
                      ['3d', '2.5D'],
                      ['split', '分屏'],
                    ] as const
                  ).map(([v, lbl]) => (
                    <button
                      key={v}
                      type="button"
                      aria-pressed={engine.canvasView === v}
                      className={`rn-seg-btn ${engine.canvasView === v ? 'is-on' : ''}`}
                      onClick={() => engine.setCanvasView(v)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>

                <span className="rn-dock-sep" aria-hidden="true" />

                {/* Right cluster: Plan file / Room edit / Reset geometry */}
                <div className="rn-dock-group">
                  <button
                    type="button"
                    className="rn-dock-btn"
                    aria-disabled={engine.canvasLocked || engine.hasDraft || !engine.capabilities.floorplanImport}
                    title={engine.floorplan ? engine.floorplan.filename : '导入 DXF / PDF / PNG / JPG / WebP 底图'}
                    onClick={importFloorplan}
                  >
                    <FileUp size={13} />
                    <span>底图</span>
                  </button>
                  {engine.floorplan && (engine.floorplan.format === 'dxf' || engine.floorplan.format === 'pdf') && (
                    <button
                      type="button"
                      className="rn-dock-btn is-on"
                      disabled={engine.canvasLocked}
                      title="预览、按图层筛选并采纳 DXF/PDF 闭合房间轮廓（支持门洞自动桥接与房名修订）"
                      onClick={openCadPreviewModal}
                    >
                      <Sparkles size={12} />
                      <span>
                        提取轮廓
                        {engine.floorplan.extracted_contour_count ? ` (${engine.floorplan.extracted_contour_count})` : ''}
                      </span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="rn-dock-btn"
                    disabled={!engine.canExport}
                    title={
                      engine.floorplan?.format === 'dxf'
                        ? '导出叠加原图层的 AutoCAD R2010 DXF（含房间填充、居中标注与材料图例）'
                        : '导出标准 AutoCAD R2010 分图层 DXF（含轮廓、填充、房名标注与材料表）'
                    }
                    onClick={() => void engine.exportCadDxf(engine.floorplan?.format === 'dxf' ? 'source_copy' : 'overlay')}
                  >
                    <FileCode2 size={12} />
                    <span>导出 CAD</span>
                  </button>
                  {engine.floorplan && (
                    <button
                      type="button"
                      className="rn-dock-btn"
                      disabled={engine.canvasLocked}
                      aria-label="恢复默认底图"
                      title="恢复默认底图"
                      onClick={() => void engine.moveFloorplan()}
                    >
                      <RotateCcw size={12} />
                    </button>
                  )}

                  {roomName !== null ? (
                    <form
                      className="rn-dock-rename"
                      onSubmit={(e) => {
                        e.preventDefault();
                        saveRoomName();
                      }}
                    >
                      <input
                        autoFocus
                        aria-label="分区名称"
                        maxLength={200}
                        value={roomName}
                        onChange={(e) => setRoomName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') setRoomName(null);
                        }}
                      />
                      <button
                        type="submit"
                        className="rn-dock-btn"
                        aria-label="确认分区名称"
                        disabled={!roomName.trim() || engine.canvasLocked}
                      >
                        <Check size={12} />
                      </button>
                    </form>
                  ) : engine.zone ? (
                    <div className="rn-dock-room-pill">
                      <button
                        type="button"
                        className="rn-dock-btn"
                        disabled={engine.canvasLocked}
                        aria-label="重命名分区"
                        title={`重命名 ${engine.zone.name}`}
                        onClick={() => setRoomName(engine.zone?.name ?? '')}
                      >
                        <Layers size={12} />
                        <span className="rn-dock-room-name">{activeZoneShort}</span>
                        <Pencil size={10} />
                      </button>
                      <button
                        type="button"
                        className="rn-dock-icon"
                        aria-label="删除分区"
                        title={`删除 ${engine.zone.name}`}
                        disabled={engine.canvasLocked}
                        onClick={() => {
                          if (window.confirm(`确认删除分区「${engine.zone?.name ?? ''}」及其区域面积绑定？`)) {
                            engine.deleteRoom();
                          }
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ) : null}

                  {engine.hasGeometryEdits && (
                    <button
                      type="button"
                      className="rn-dock-btn is-warn code-mono"
                      title="复位几何修改"
                      onClick={engine.onResetGeometry}
                    >
                      <RotateCcw size={12} />
                      <span>复位</span>
                    </button>
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {cadModalOpen && engine.floorplan && (
        <div
          className="ed-mat-editor-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="CAD 轮廓提取与清洗预览"
          onClick={(e) => {
            if (e.target === e.currentTarget) setCadModalOpen(false);
          }}
        >
          <div className="ed-mat-editor-dialog rn-cad-modal">
            <div className="ed-mat-editor-head">
              <div>
                <span className="mono ed-mat-editor-kicker">CAD CONTOUR INSPECTOR · 图层过滤与房间采纳</span>
                <h3>{engine.floorplan.filename}</h3>
              </div>
              <button type="button" className="ed-mini-icon" aria-label="关闭 CAD 预览弹窗" onClick={() => setCadModalOpen(false)}>
                <X size={14} />
              </button>
            </div>

            {cadPreview && !cadPreviewBusy && cadPreview.contours.length > 0 && (
              <CadFloorplanPreview contours={cadPreview.contours} yUp={engine.floorplan.format === 'dxf'}
                checked={cadCheckedIds} names={cadNameMap} hovered={cadHoveredId}
                onHover={setCadHoveredId} onToggle={toggleCadRoom} />
            )}

            <div className="rn-cad-options code-mono">
              <label className="rn-cad-check">
                <input
                  type="checkbox"
                  checked={cadBridgeOpenings}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setCadBridgeOpenings(next);
                    void loadCadPreview({ bridge: next });
                  }}
                />
                <span>自动桥接门洞缺口 (≤1.5m)</span>
              </label>
              {engine.floorplan.format === 'dxf' && (
                <label className="rn-cad-check">
                  <input
                    type="checkbox"
                    checked={cadIncludeBlocks}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setCadIncludeBlocks(next);
                      void loadCadPreview({ blocks: next });
                    }}
                  />
                  <span>展开非家具建筑图块 (INSERT)</span>
                </label>
              )}
              {cadPreview && (
                <span className="rn-muted-tag" style={{ marginLeft: 'auto' }}>
                  单位 {cadPreview.report.unit}
                  {cadPreview.report.bridgedOpenings ? ` · 桥接 ${cadPreview.report.bridgedOpenings} 门洞` : ''}
                  {cadPreview.report.skippedNoiseBlocks ? ` · 略过 ${cadPreview.report.skippedNoiseBlocks} 噪声块` : ''}
                </span>
              )}
            </div>

            {cadPreview && cadPreview.layers.length > 0 && (
              <div className="rn-cad-layers">
                <div className="rn-section-head">
                  <span className="code-mono rn-eyebrow">DXF 图层筛选 ({cadPreview.layers.length})</span>
                  <div className="rn-cad-layer-actions">
                    <button type="button" className="ea-mini-link code-mono"
                      onClick={() => selectCadLayers(cadPreview.layers.filter((l) => l.recommended).map((l) => l.name))}>
                      仅推荐图层
                    </button>
                    <button type="button" className="ea-mini-link code-mono" disabled={cadSelectedLayers === null}
                      onClick={() => selectCadLayers(null)}>重置全选</button>
                  </div>
                </div>
                <div className="rn-cad-layer-chips">
                  {cadPreview.layers.map((l) => {
                    const active = cadSelectedLayers === null || cadSelectedLayers.includes(l.name);
                    return (
                      <button
                        key={l.name}
                        type="button"
                        aria-pressed={active}
                        className={`ed-chip code-mono ${active ? 'is-on' : ''}`}
                        onClick={() => {
                          const base = cadSelectedLayers ?? cadPreview.layers.map((x) => x.name);
                          const next = base.includes(l.name)
                            ? base.filter((n) => n !== l.name)
                            : [...base, l.name];
                          selectCadLayers(next);
                        }}
                      >
                        {l.name} ({l.entityCount})
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="rn-cad-room-list">
              {cadPreviewError ? (
                <p role="alert" className="code-mono" style={{ padding: 12, textAlign: 'center', color: 'var(--ed-bad)' }}>
                  {cadPreviewError}
                </p>
              ) : cadPreviewBusy ? (
                <p className="code-mono rn-muted-tag" style={{ padding: 16, textAlign: 'center' }}>正在解析矢量轮廓与房名…</p>
              ) : !cadPreview || cadPreview.contours.length === 0 ? (
                <p className="code-mono rn-muted-tag" style={{ padding: 16, textAlign: 'center' }}>
                  未提取到闭合房间轮廓，可尝试勾选「自动桥接门洞缺口」或切换上方图层。
                </p>
              ) : (
                cadPreview.contours.map((c) => {
                  const checked = cadCheckedIds.has(c.id);
                  return (
                    <div key={c.id} className={`rn-cad-room-row ${checked ? 'is-checked' : ''} ${cadHoveredId === c.id ? 'is-hovered' : ''}`}
                      onPointerEnter={() => setCadHoveredId(c.id)} onPointerLeave={() => setCadHoveredId(null)}
                      onFocus={() => setCadHoveredId(c.id)} onBlur={() => setCadHoveredId(null)}>
                      <input
                        type="checkbox"
                        checked={checked}
                        aria-label={`选择房间 ${c.name}`}
                        onChange={() => toggleCadRoom(c.id)}
                      />
                      <input
                        className="ed-in"
                        value={cadNameMap[c.id] ?? c.name}
                        aria-label={`编辑房间名称 ${c.name}`}
                        onChange={(e) => setCadNameMap((prev) => ({ ...prev, [c.id]: e.target.value }))}
                      />
                      <span className="code-mono rn-muted-tag">{c.layer || c.sourceKind}</span>
                      <span className="code-mono rn-cad-area">
                        {c.areaM2 != null ? `${c.areaM2.toFixed(2)} m²` : `${c.vertexCount} 顶点`}
                      </span>
                    </div>
                  );
                })
              )}
            </div>

            <div className="ed-mat-editor-foot">
              <button type="button" className="ed-act-btn" onClick={() => setCadModalOpen(false)}>
                取消
              </button>
              <button
                type="button"
                className="ed-act-btn is-primary is-on"
                disabled={cadPreviewBusy || engine.busy || cadCheckedIds.size === 0}
                onClick={async () => {
                  const ok = await engine.extractContours({
                    include_layers: cadSelectedLayers,
                    selected_ids: [...cadCheckedIds],
                    name_overrides: cadNameMap,
                    bridge_openings: cadBridgeOpenings,
                    include_blocks: cadIncludeBlocks,
                  });
                  if (ok) setCadModalOpen(false);
                }}
              >
                <Check size={13} /> 采纳所选 {cadCheckedIds.size} 个房间
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
