import type { DraftTool } from '@/DrawingSurface';
import { useDiscoveryJob, DiscoveryJobBar } from './useDiscoveryJob';
import { guestUnavailable } from './providerCapabilities';
import type { DiscoveryJob } from './discoveryJobs';
import { PdfCatalogReview, PdfCropDialog } from './PdfCatalogReview';
import type { PdfLlmTelemetry } from './pdfCatalog';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import {
  ArrowDownRight,
  ArrowDownWideNarrow,
  ArrowRight,
  ArrowUpRight,
  Box,
  Check,
  ChevronDown,
  Coins,
  Columns3,
  Download,
  ExternalLink,
  FileDown,
  FileSpreadsheet,
  FileText,
  GalleryHorizontalEnd,
  Globe,
  Image as ImageIcon,
  Layers,
  LayoutList,
  Leaf,
  Maximize2,
  Minimize2,
  Plus,
  Printer,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  MaterialCarousel3D,
  MaterialLargeGallery,
  MaterialMinimalOverview,
  PriceSpectrumBar,
  formatPriceBadge,
  type LibraryViewMode,
} from './MaterialLibraryViews';
import { polygonAreaM2 } from '@/fastCalc';
import DrawingSurface, { type LiveGeometryFrame } from '@/DrawingSurface';
import { request, url as apiUrl } from '@/api';

const ArchitecturalAxon3D = lazy(() => import('@/ArchitecturalAxon3D'));
const MultiRoomSpatial3D = lazy(() => import('@/MultiRoomSpatial3D').then((m) => ({ default: m.MultiRoomSpatial3D })));
const MaterialSwatch3D = lazy(() => import('@/MaterialSwatch3D'));
import type { MultiRoomSpatial3DHandle, Spatial3DRoomInput } from '@/MultiRoomSpatial3D';
import { SPATIAL_SPECIMEN_PACK } from '@/spatial3d/materialSpecimens';
import { SpatialRenderPanel } from './SpatialRenderPanel';
import type { MagicRoomCandidate } from '@/spatial3d/types';
import type { Point2D } from '@/fastCalc';
import { normalizePoly, axonSplice, type AxonSplice } from '@/lib/axonGeometry';
import { PRICE_TIER_LABEL, getWallMaterial } from '@/detailLibrary';
import { allocateSpatialRow, procurementStats, LAYER_NAMES, SPATIAL_STATUS, SURFACE_NAMES } from '@/spatialCost';
import {
  BRIEF_PRESETS_BY_SURFACE,
  ensureSwatchUrl,
  yuan,
} from '@/nova/novaShared';
import {
  fallbackAnchorFor,
  moneyFmt,
  qtyFmt,
  resolveCalibratedAnchor,
  spatialMoney,
  spatialSummary,
  type AuroraEngine,
  type CostLensId,
  type DesignerIntentChip,
  type MaterialEditPatch,
  type MaterialSurface,
  type NovaCard,
  type SchemeSummary,
} from './useAuroraEngine';
import { buildEvidenceBoard, cents, compareSpecs, formatCny, verdictSpecs } from './evidenceBoard';
import { fmtArea, fmtMoney, fmtMoneyRange, fmtPackUnit, fmtUnitPrice } from './fmt';

type Variant = 'a' | 'b' | 'c';

function cardDelay(index: number): CSSProperties {
  return { '--ed-card-delay': `${Math.min(index, 6) * 24}ms` } as CSSProperties;
}

function grainOf(card: NovaCard | null): 'matte' | 'speckle' | 'ribbed' | 'gloss' | 'wood' {
  const hay = `${card?.name ?? ''} ${card?.materialType ?? ''}`;
  if (/格栅|护墙|条形|长城板|slat|fluted|baffle|rib/i.test(hay)) return 'ribbed';
  if (/木|oak|walnut|wood/i.test(hay)) return 'wood';
  if (/微水泥|水磨石|矿棉|石英|麻|颗粒|microcement|terrazzo|granite/i.test(hay)) return 'speckle';
  if (/亮|釉|抛光|gloss/i.test(hay)) return 'gloss';
  return 'matte';
}

function AxonVectorFallback({
  room,
  splice,
  zoneName,
  areaLabel,
  floorColor,
  wallColor,
  wallHeightM,
  variant,
  dark,
}: {
  room: ReturnType<typeof normalizePoly>;
  splice: AxonSplice | null;
  zoneName: string;
  areaLabel: string;
  floorColor: string;
  wallColor: string;
  wallHeightM: number;
  variant: Variant;
  dark: boolean;
}) {
  const stroke = variant === 'c' ? '#00DDA8' : 'var(--ed-accent)';
  const edge = dark ? '#8994AF' : '#16171B';
  type Pt = { x: number; y: number };
  const iso = ({ x, y }: Pt, height = 0) => [(x - y) * 118, (x + y) * 60 - height].join(',');
  const project = (points: Pt[]) => points.map(p => iso(p)).join(' ');
  const height = Math.min(74, wallHeightM * 24);
  return (
    <div style={{ width: '100%', height: '100%', display: 'grid', placeItems: 'center', padding: 16 }}>
      <svg viewBox="0 0 360 250" style={{ width: '100%', maxWidth: 380, height: 'auto' }} aria-label={`${zoneName} 2.5D 轴测示意`}>
        <g transform="translate(180, 146)">
          {room.pts.map((a, index) => {
            const b = room.pts[(index + 1) % room.pts.length];
            if ((b.y - a.y - (b.x - a.x)) * room.signedArea >= 0) return null;
            return <polygon key={index} points={[iso(a), iso(a, height), iso(b, height), iso(b)].join(' ')}
              fill={wallColor} fillOpacity=".85" stroke={edge} strokeWidth="1.3" />;
          })}
          <polygon points={project(room.pts)} fill={floorColor} fillOpacity=".88" stroke={edge} strokeWidth="1.4" />
          {splice && <polygon points={project(splice.secondary)} fill={splice.color} />}
          {splice?.seams.map((pair, i) => <polyline key={i} points={project(pair)} stroke={edge} />)}
          <text className="ed-axon-room-label" x="0" y="6" textAnchor="middle" fontSize="11" fontFamily="JBM, monospace" fontWeight="600">
            {zoneName} · {areaLabel} m²
          </text>
          <text x="-126" y="-82" textAnchor="end" fill={stroke} fontSize="9.5" fontFamily="JBM, monospace">
            H {wallHeightM.toFixed(1)}m
          </text>
        </g>
      </svg>
    </div>
  );
}

function detectWebGLSupport(): boolean {
  try {
    const canvas = document.createElement('canvas');
    return Boolean(
      window.WebGLRenderingContext &&
        (canvas.getContext('webgl2') || canvas.getContext('webgl') || canvas.getContext('experimental-webgl')),
    );
  } catch {
    return false;
  }
}

/* ==========================================================================
 * 1. LIVE SPATIAL CANVAS STAGE (Real DrawingSurface + ArchitecturalAxon3D)
 * ========================================================================== */
export function LiveCanvasStage({ engine, variant, theme = 'light', force2D = false, onImportFloorplan, drafting }: {
  drafting?: {
    tool: DraftTool | null;
    start: (tool: DraftTool) => void;
    consume: () => void;
    closeDrawers: () => void;
    contours?: React.ReactNode;
    magicPick?: (point: Point2D) => Promise<{ data: MagicRoomCandidate | null; error?: string }>;
    manualSeals?: [Point2D, Point2D][];
    onAddSeal?: (seal: [Point2D, Point2D]) => void;
    onClearSeals?: () => void;
  };
  engine: AuroraEngine;
  variant: Variant;
  theme?: 'dark' | 'light';
  force2D?: boolean;
  onImportFloorplan?: () => void;
}) {
  const dark = (variant === 'a' || variant === 'b') && theme === 'dark';
  const uiPalette = variant === 'c' ? 'nordic-fjord' : dark ? 'obsidian-noir' : 'studio-horizon';
  const previewRef = useRef<((frame: LiveGeometryFrame | null) => void) | null>(null);
  const settle = useCallback(() => {
    previewRef.current?.(null);
    engine.settleDatumGeometry();
  }, [engine.settleDatumGeometry]);
  const editable = !engine.canvasLocked && !force2D;
  const project = engine.scene?.board.project_id;
  const hasDrawing = engine.floorplan || (project && engine.ctx.state.drawings.some(d => d.project_id === project));
  const show2D = force2D || engine.canvasView === '2d' || engine.canvasView === 'split';
  const show3D = !force2D && (engine.canvasView === '3d' || engine.canvasView === 'split');

  return (
    <div className={`ed-stage-grid ${!force2D && engine.canvasView === 'split' ? 'is-split' : ''}`}>
      {show2D && (
        <div className="ed-drawing-wrap decision-workbench">
          {engine.scene && (
            <DrawingSurface
              key={engine.floorplan?.id ?? engine.saved?.study.id}
              ctx={engine.ctx}
              authoring={variant !== 'c' ? {
                floorplan: engine.floorplan,
                preview: engine.drawingPreview,
                defaultDrawingId: engine.defaultPlanZone?.drawing_id,
                disabled: !editable,
                editableGeometry: engine.editableGeometry,
                constraints: engine.draft?.canvas?.constraints,
                addRoom: engine.addRoom,
                calibrate: engine.calibrate,
                magicPick: drafting?.magicPick,
                manualSeals: drafting?.manualSeals,
                onAddSeal: drafting?.onAddSeal,
                onClearSeals: drafting?.onClearSeals,
                onImportFloorplan,
                primary: drafting && { empty: !engine.source?.zones.length, contours: drafting.contours },
                request: drafting?.tool ? { tool: drafting.tool, consume: drafting.consume } : undefined,
                onDraftStart: drafting?.closeDrawers,
              } : undefined}
              board={engine.scene.board}
              computed={engine.current?.[engine.scheme].computed}
              mode="material"
              selected={[engine.selectedId]}
              onSelect={(id) => engine.selectZone(id, 'floor')}
              onAdoptRegion={async () => {}}
              adoptionDisabled
              fixedStudy
              fixedScreenType={variant === 'b'}
              liveEditEnabled={editable}
              baseScaleFactor={engine.baseScaleFactor}
              scaleMultiplier={engine.scaleMultiplier}
              pointsByZone={engine.pointsByZone}
              roomWalls={engine.roomWalls}
              roomSplices={engine.roomSplices}
              floorCandidates={engine.floorCandidates}
              hasGeometryEdits={engine.hasGeometryEdits}
              onLiveGeometryFrame={frame => {
                engine.onFrame(frame, true);
                previewRef.current?.(frame);
              }}
              onLiveGeometryCommit={engine.onCommit}
              onLiveGeometryEnd={settle}
              onResetGeometry={engine.onResetGeometry}
              onGeometryNotice={engine.setNotice}
            />
          )}
        </div>
      )}

      {show3D && (
        <SelectedRoomAxon {...{ engine, variant, dark, uiPalette, previewRef }}
          start={drafting && hasDrawing ? drafting.start : undefined}
          onImportFloorplan={onImportFloorplan} />
      )}
    </div>
  );
}

// Keep pointer frames local to the axon. Re-rendering the drawing stage
// here would compete with its direct SVG writes and reset pointer capture.
function SelectedRoomAxon({ engine, variant, dark, uiPalette, previewRef, start, onImportFloorplan }: {
  start?: (tool: DraftTool) => void;
  onImportFloorplan?: () => void;
  engine: AuroraEngine; variant: Variant; dark: boolean;
  uiPalette: 'nordic-fjord' | 'obsidian-noir' | 'studio-horizon';
  previewRef: { current: ((frame: LiveGeometryFrame | null) => void) | null };
}) {
  const [webglUnsupported, setWebglUnsupported] = useState(() => !detectWebGLSupport());
  const [frame, setFrame] = useState<LiveGeometryFrame | null>(null);
  const [viewMode, setViewMode] = useState<'dollhouse' | 'interior' | 'single'>('dollhouse');
  const [renderPanelOpen, setRenderPanelOpen] = useState(false);
  const spatial3dRef = useRef<MultiRoomSpatial3DHandle | null>(null);
  useEffect(() => {
    previewRef.current = frame => setFrame(frame?.kind === 'vertex' ? { ...frame, points: frame.points.slice() } : frame);
    return () => { previewRef.current = null; };
  }, [previewRef]);
  const affected = frame?.kind === 'vertex' && frame.multiZones?.[engine.selectedId];
  const live = frame?.kind === 'vertex' && affected
    ? { ...frame, points: affected, areaM2: polygonAreaM2(affected, frame.scaleFactor) }
    : frame && frame.kind !== 'scale' && frame.zoneId === engine.selectedId ? frame : null;
  const polygon = live?.kind === 'vertex' ? live.points : engine.pointsByZone[engine.selectedId] ?? engine.zone?.points;
  const yUp = engine.floorplan ? engine.floorplan.bounds.coordinate_system === 'source_xy_y_up'
    : engine.ctx.state.drawings.find(d => d.id === engine.zone?.drawing_id)?.format?.toLowerCase() === 'dxf';
  const axonPts = useMemo(() => polygon && polygon.length >= 4 ? normalizePoly(polygon, yUp) : null, [polygon, yUp]);
  const config = engine.roomSplices[engine.selectedId];
  const ratio = live?.kind === 'splice' ? live.ratio : config?.ratio;
  const color = engine.floorCandidates.find(c => c.id === config?.secondaryMaterialId)?.color ?? '#6B859E';
  const splice = useMemo(() => axonPts && polygon && config?.enabled
    ? axonSplice(polygon, axonPts, config.axis, ratio, color) : null, [axonPts, polygon, config, ratio, color]);
  const wallSpec = engine.spatialCatalog.wall.find(w => w.id === engine.selectedWall.materialId) ?? getWallMaterial(engine.selectedWall.materialId);

  const allSpatialRooms = useMemo<Spatial3DRoomInput[]>(() => {
    const zones = engine.source?.zones ?? [];
    const activeDrawingId = engine.floorplan?.id ?? engine.zone?.drawing_id ?? zones[0]?.drawing_id;
    const out: Spatial3DRoomInput[] = [];
    for (const z of zones) {
      if (activeDrawingId && z.drawing_id && z.drawing_id !== activeDrawingId) continue;
      let pts = engine.pointsByZone[z.id] ?? z.points;
      if (frame?.kind === 'vertex') {
        if (frame.multiZones?.[z.id]) pts = frame.multiZones[z.id];
        else if (frame.zoneId === z.id) pts = frame.points;
      }
      if (!pts || pts.length < 4) continue;
      const matKey = engine.materialKey(z.id, engine.scheme);
      const card = engine.allCards.find((c) => c.applyToken === matKey || c.id === matKey) ?? null;
      const wCfg = engine.spatialConfig.walls[z.id];
      const wCard = wCfg?.enabled
        ? (engine.allCards.find((c) => c.applyToken === wCfg.materialId || c.id === wCfg.materialId) ?? null)
        : null;
      const wMat = wCfg?.enabled
        ? (engine.spatialCatalog.wall.find((w) => w.id === wCfg.materialId) ?? getWallMaterial(wCfg.materialId))
        : null;
      const cCfg = engine.spatialConfig.ceilings[z.id];
      const cCard = cCfg?.enabled
        ? (engine.allCards.find((c) => c.applyToken === cCfg.materialId || c.id === cCfg.materialId) ?? null)
        : null;
      const cMat = cCfg?.enabled
        ? engine.spatialCatalog.ceiling.find((c) => c.id === cCfg.materialId)
        : null;
      const catalogWallGrain: Spatial3DRoomInput['floorGrain'] = !wMat
        ? 'matte'
        : (/格栅|护墙|条形|长城板|slat|fluted/i.test(wMat.name)
            ? 'ribbed'
            : /木|wood|oak/i.test(wMat.name)
              ? 'wood'
              : /微水泥|水磨石|石|microcement|terrazzo/i.test(wMat.name)
                ? 'speckle'
                : /亮|釉|岩板|瓷砖|tile/i.test(wMat.name)
                  ? 'gloss'
                  : 'matte');
      const spCfg = engine.roomSplices[z.id];
      const secCard = spCfg?.enabled && spCfg.secondaryMaterialId
        ? (engine.allCards.find((c) => c.applyToken === spCfg.secondaryMaterialId || c.id === spCfg.secondaryMaterialId) ?? null)
        : null;
      const secCand = spCfg?.enabled && spCfg.secondaryMaterialId
        ? (engine.floorCandidates.find((c) => c.id === spCfg.secondaryMaterialId) ?? null)
        : null;
      const liveSpliceRatio = frame?.kind === 'splice' && frame.zoneId === z.id
        ? Number(frame.ratio)
        : Number(spCfg?.ratio ?? 0.5);
      out.push({
        id: z.id,
        name: z.name.split(' · ')[0] || z.name,
        points: pts,
        floorColor: card?.color ?? '#C6C5C0',
        floorSpec: card?.spec ?? '600×600 mm',
        floorGrain: grainOf(card),
        floorImageUrl: card?.imageUrl,
        splice: spCfg?.enabled && spCfg.secondaryMaterialId
          ? {
              axis: spCfg.axis,
              ratio: Number.isFinite(liveSpliceRatio) ? liveSpliceRatio : 0.5,
              secondaryColor: secCard?.color ?? secCand?.color ?? '#6B859E',
              secondarySpec: secCard?.spec ?? '600×600 mm',
              secondaryGrain: grainOf(secCard),
              secondaryImageUrl: secCard?.imageUrl,
            }
          : null,
        wallColor: wCard?.color ?? wMat?.color ?? '#EAECEF',
        wallSpec: wCard?.spec ?? (wMat as { spec?: string } | null)?.spec,
        wallGrain: wCard ? grainOf(wCard) : catalogWallGrain,
        wallImageUrl: wCard?.imageUrl,
        wallHeightM: wCfg?.enabled ? (Number(wCfg.heightM) || 2.8) : 2.8,
        ceilingEnabled: Boolean(cCfg?.enabled),
        ceilingColor: cCard?.color ?? cMat?.color ?? '#F4F3EE',
      });
    }
    return out;
  }, [
    engine.source?.zones,
    engine.floorplan?.id,
    engine.zone?.drawing_id,
    engine.pointsByZone,
    engine.scheme,
    engine.allCards,
    engine.roomSplices,
    engine.floorCandidates,
    engine.spatialConfig.walls,
    engine.spatialConfig.ceilings,
    engine.spatialCatalog.wall,
    engine.spatialCatalog.ceiling,
    frame,
  ]);

  const activeScaleM = frame?.kind === 'scale'
    ? frame.scaleFactor
    : (engine.activeScale > 0 ? engine.activeScale : (engine.baseScaleFactor ?? 0));
  const spatial3dData = engine.draft?.canvas?.spatial3d ?? null;
  const structuredOpeningsActive = spatial3dData?.rooms?.[engine.selectedId]?.openingMode === 'structured';
  const handleSelectSurface = useCallback((zId: string, surf: 'floor' | 'wall' | 'ceiling') => {
    engine.selectZone(zId, surf);
  }, [engine.selectZone]);
  const handleWebGLUnsupported = useCallback(() => setWebglUnsupported(true), []);

  return (
    <div className="ed-axon-wrap">
      {!axonPts || (engine.draft?.canvas && !engine.baseScaleFactor) ? (
        <div className={variant === 'b' ? 'dt-axon-empty' : 'ed-axon-badge mono'}>
          {axonPts ? '校准比例或确认图纸单位后查看三维空间' : '新增分区后查看三维空间'}
          {start ? (
            <button type="button" disabled={engine.canvasLocked}
              title={engine.canvasLocked ? '请先完成当前输入或等待同步' : undefined}
              onClick={() => start(axonPts ? 'calibrate' : 'draw')}>
              {axonPts ? '去平面校准比例' : '去平面新增分区'}
            </button>
          ) : variant === 'b' && onImportFloorplan && (
            <button type="button" onClick={onImportFloorplan}>导入底图</button>
          )}
        </div>
      ) : !webglUnsupported && viewMode !== 'single' && allSpatialRooms.length > 0 && activeScaleM > 0 ? (
        <div className="ed-axon-host">
          <Suspense fallback={<div className="code-mono rn-muted-tag" style={{ padding: 16 }}>加载整层三维空间引擎…</div>}>
            <MultiRoomSpatial3D
              ref={spatial3dRef}
              rooms={allSpatialRooms}
              selectedZoneId={engine.selectedId}
              scaleM={activeScaleM}
              yUp={yUp}
              dark={dark}
              constraints={engine.draft?.canvas?.constraints}
              spatial3d={spatial3dData}
              cameraMode={viewMode}
              onCameraModeChange={setViewMode}
              onSelectSurface={handleSelectSurface}
              onQuickAddOpening={engine.editLocked ? undefined : (kind, wallId, wallLenM, strictWall) => engine.quickAddOpening(kind, wallId, wallLenM, strictWall)}
              onUpdateOpening={engine.editLocked ? undefined : (id, patch, recordHistory) => engine.updateOpening(id, patch, recordHistory)}
              onSetOpeningStatus={engine.editLocked ? undefined : (id, st) => engine.setOpeningStatus(id, st)}
              onRemoveOpening={engine.editLocked ? undefined : (id) => engine.removeOpening(id)}
              onToggleStructuredOpenings={engine.editLocked ? undefined : () => engine.toggleStructuredOpenings()}
              structuredOpeningsActive={structuredOpeningsActive}
              onOpenRenderPanel={() => setRenderPanelOpen(true)}
              onSwitchSingleRoom={() => setViewMode('single')}
              onWebGLUnsupported={handleWebGLUnsupported}
            />
          </Suspense>
          {renderPanelOpen && (
            <SpatialRenderPanel
              engine={engine}
              onCapturePasses={async () => {
                if (!spatial3dRef.current) throw new Error('三维视图尚未就绪，请稍候重试。');
                return spatial3dRef.current.capturePasses(1024, 680);
              }}
              onClose={() => setRenderPanelOpen(false)}
            />
          )}
        </div>
      ) : <>
      <div className="ed-axon-badge mono">
        2.5D AXON // {engine.zone?.name.split(' · ')[0] ?? 'ZONE'} · H {engine.selectedWall.heightM}m · YAW {engine.axonYawDeg}°
        {!webglUnsupported && allSpatialRooms.length > 0 && (
          <button
            type="button"
            className="ed-axon-mode-btn"
            onClick={() => setViewMode('dollhouse')}
          >
            切回整层三维
          </button>
        )}
      </div>
      {!webglUnsupported ? (
        <div className="ed-axon-host">
          <Suspense fallback={<div className="code-mono rn-muted-tag" style={{ padding: 16 }}>加载 2.5D 轴测引擎…</div>}>
            <ArchitecturalAxon3D
              fitRoom
              pts={axonPts.pts}
              splice={splice}
              signedArea={axonPts.signedArea}
              yawDeg={engine.axonYawDeg}
              onChangeYawDeg={engine.setAxonYawDeg}
              wallHeightM={engine.selectedWall.enabled ? engine.selectedWall.heightM : 2.8}
              floorColor={engine.currentCard?.color ?? '#C6C5C0'}
              floorGrain={grainOf(engine.currentCard)}
              floorFormatLabel={engine.currentCard?.spec ?? '600×600'}
              floorImageUrl={engine.currentCard?.imageUrl}
              wallColor={engine.selectedWall.enabled ? wallSpec.color : '#EAECEF'}
              wallCategory={wallSpec.category}
              activeDomain={engine.rightTab === 'wall' ? 'wall' : 'floor'}
              fireVeto={false}
              uiPalette={uiPalette}
              onWebGLUnsupported={() => setWebglUnsupported(true)}
            />
          </Suspense>
        </div>
      ) : (
        <AxonVectorFallback
          zoneName={engine.zone?.name.split(' · ')[0] ?? '房间'}
          room={axonPts}
          splice={splice}
          areaLabel={live?.kind === 'vertex' ? live.areaM2.toFixed(2) : qtyFmt(engine.measurement?.quantity)}
          floorColor={engine.currentCard?.color ?? '#C6C5C0'}
          wallColor={engine.selectedWall.enabled ? wallSpec.color : '#EAECEF'}
          wallHeightM={engine.selectedWall.heightM}
          variant={variant}
          dark={dark}
        />
      )}
      </>}
    </div>
  );
}

/* ==========================================================================
 * 2. LIVE DUAL-GRANULARITY COMPARE & PRESENTATION VIEW
 * ========================================================================== */
export function provBadge(card: NovaCard): { tone: 'green' | 'blue' | 'amber'; label: string } {
  if (card.sourceKind === 'team_private') return { tone: 'green', label: '团队私有库' };
  if (card.sourceKind === 'intake') return { tone: 'green', label: '图中识别' };
  if (card.sourceKind === 'pdf_knowledge') return { tone: 'blue', label: '官方手册库' };
  if (card.sourceKind === 'open_epd') return { tone: 'blue', label: 'EPD 开放库' };
  if (card.sourceKind === 'web_manufacturer') {
    return { tone: 'blue', label: card.sources.some(s => s.kind === '官方官网') ? '官方官网' : '官网联网' };
  }
  if (card.sourceKind === 'official_catalog') return { tone: 'blue', label: card.sources.some(s => s.kind === '联网目录') ? '联网目录' : '品牌目录' };
  if (card.sourceKind === 'study_frozen') return { tone: 'blue', label: '冻结快照' };
  if (card.sourceKind === 'wall_library') return { tone: 'blue', label: '通用构造项' };
  if (card.sourceKind === 'study_mock') return { tone: 'amber', label: '内置示例' };
  if (card.unitPrice == null) return { tone: 'amber', label: '待填单价' };
  return { tone: 'amber', label: '内置示例' };
}

const PENDING_VALUES = new Set(['待核', '待补价', '待补充', '待确认', '—']);

const macroSurfaceCosts = [
  ['floor', '地面'], ['wall', '墙面'], ['ceiling', '吊顶'],
] as const;

function summaryAmountParts(summary: SchemeSummary): { prefix?: '已知'; amount: string; note?: string } {
  if (summary.grand_total != null) return { amount: formatCny(summary.grand_total) };
  const note = summary.unpriced_count ? `含 ${summary.unpriced_count} 项待补价` : '费用待确认';
  return { prefix: '已知', amount: formatCny(summary.known_subtotal), note };
}

function summaryAmount(summary: SchemeSummary) {
  const parts = summaryAmountParts(summary);
  if (!parts.note) return parts.amount;
  return `${parts.note} · ${parts.prefix ?? '已知'} ${parts.amount}`;
}

function LiveMacroComparison({ engine, resolvePrice, readOnly = false }: { engine: AuroraEngine; resolvePrice?: (zoneId: string) => void; readOnly?: boolean }) {
  const options = [
    { id: 'baseline', label: '全屋基准方案', summary: engine.current?.baseline_spatial_summary },
    { id: 'current', label: '当前推演方案', summary: engine.current?.spatial_summary },
    ...engine.archiveSnapshots.map(snapshot => ({
      id: `snap:${snapshot.id}`, label: `快照 · ${snapshot.label}`, summary: snapshot.summary,
    })),
  ];
  const left = options.find(option => option.id === engine.macroLeftId) ?? options[0];
  const right = options.find(option => option.id === engine.macroRightId) ?? options[1];
  const a = left.summary?.grand_total;
  const b = right.summary?.grand_total;
  const delta = a != null && b != null ? cents(b) - cents(a) : null;
  const pendingSide = a == null && b == null ? 'A / B 均含待补价' : a == null ? 'A 含待补价' : 'B 含待补价';
  const deltaLabel = !left.summary || !right.summary ? '正在核算方案'
    : delta == null ? `差额待定 · ${pendingSide}`
    : delta === 0n ? '两方案同价'
    : delta < 0n ? `方案 B 较方案 A 省 ${formatCny(-delta)}`
    : `方案 B 较方案 A 增 ${formatCny(delta)}`;

  const fmtDiffCell = (va: string | null | undefined, vb: string | null | undefined) => {
    if (va == null || vb == null) return { text: '待定', cls: 'is-pending' };
    const d = cents(vb) - cents(va);
    if (d === 0n) return { text: '¥0.00', cls: 'is-neutral' };
    return d < 0n
      ? { text: `−${formatCny(-d)}`, cls: 'is-good' }
      : { text: `+${formatCny(d)}`, cls: 'is-bad' };
  };

  // Merge zones from A & B by zone.id so each room is one aligned horizontal row
  const zoneIds: string[] = [];
  for (const z of left.summary?.zones ?? []) if (!zoneIds.includes(z.id)) zoneIds.push(z.id);
  for (const z of right.summary?.zones ?? []) if (!zoneIds.includes(z.id)) zoneIds.push(z.id);

  const renderSchemeCol = (slotLabel: string, option: typeof left, change: (id: string) => void) => {
    const summary = option.summary;
    const isComplete = summary?.grand_total != null;
    const amountText = summary ? formatCny(summary.grand_total ?? summary.known_subtotal) : '正在核算';
    const eyebrow = !summary
      ? '核算中'
      : isComplete
        ? '全屋总计'
        : `已知小计 · 含 ${summary.unpriced_count || 1} 项待补价`;
    return (
      <div className="rn-macro-scheme-col">
        <div className="rn-macro-scheme-top">
          <span className="rn-macro-slot-tag">{slotLabel}</span>
          {readOnly ? <strong className="dt-scheme-name">{option.label}</strong> : (
            <select className="ed-inline-zone-sel" aria-label={`选择${slotLabel}`} value={option.id} onChange={e => change(e.target.value)}>
              {options.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          )}
        </div>
        <div className={`rn-macro-eyebrow ${!isComplete && summary ? 'is-pending' : ''}`}>{eyebrow}</div>
        <div className="display-light rn-macro-total-num">{amountText}</div>
      </div>
    );
  };

  return (
    <div className="ed-macro-scroll">
      <div className="rn-macro-sheet">
        <section className="rn-macro-head-bar" aria-label="全屋方案总价对比">
          <div className="rn-macro-head-cols">
            {renderSchemeCol('方案 A', left, engine.setMacroLeftId)}
            {renderSchemeCol('方案 B', right, engine.setMacroRightId)}
          </div>
          <div className="rn-macro-delta-strip">
            <output className={`rn-macro-delta-pill ${delta == null ? 'is-pending' : delta < 0n ? 'is-good' : delta > 0n ? 'is-bad' : ''}`}>
              {deltaLabel}
            </output>
            {(left.id === 'baseline' || right.id === 'baseline') && (
              <span className="rn-macro-basis-note">
                基准采用原地面材料及当前墙面、吊顶、节点与人工设置；地面双拼及其接缝计入推演方案。
              </span>
            )}
          </div>
        </section>

        {left.summary && right.summary ? (
          <>
            {/* Unified Table 1: Surface & Layer Cost Breakdown */}
            <section className="rn-macro-table-panel" aria-label="按部位与成本层级对比">
              <div className="rn-macro-panel-head">
                <strong>按部位与成本层级对比</strong>
                <span className="rn-muted-tag">同一行直接对照方案 A 与方案 B 的分项造价</span>
              </div>
              <div className="rn-cmp-matrix-scroll">
                <table className="rn-macro-table">
                  <colgroup>
                    <col style={{ width: '34%' }} />
                    <col style={{ width: '22%' }} />
                    <col style={{ width: '22%' }} />
                    <col style={{ width: '22%' }} />
                  </colgroup>
                  <thead>
                    <tr>
                      <th scope="col">成本维度</th>
                      <th scope="col" className="is-num">方案 A · {left.label}</th>
                      <th scope="col" className="is-num">方案 B · {right.label}</th>
                      <th scope="col" className="is-num">差额 (B − A)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {macroSurfaceCosts.map(([id, name]) => {
                      const ca = left.summary!.surface_breakdown[id];
                      const cb = right.summary!.surface_breakdown[id];
                      const diff = fmtDiffCell(ca.total, cb.total);
                      return (
                        <tr key={`surf-${id}`}>
                          <td><strong>{name}</strong><span className="rn-macro-dim-sub">按部位</span></td>
                          <td className="is-num">
                            {ca.total == null && <span className="rn-macro-known-tag">已知 </span>}
                            {formatCny(ca.total ?? ca.knownSubtotal)}
                          </td>
                          <td className="is-num">
                            {cb.total == null && <span className="rn-macro-known-tag">已知 </span>}
                            {formatCny(cb.total ?? cb.knownSubtotal)}
                          </td>
                          <td className={`is-num ${diff.cls}`}>{diff.text}</td>
                        </tr>
                      );
                    })}
                    {(Object.entries(LAYER_NAMES) as Array<[keyof SchemeSummary['layers'], string]>).map(([id, name]) => {
                      const ca = left.summary!.layers[id];
                      const cb = right.summary!.layers[id];
                      const aOff = id === 'labor' && !left.summary!.labor_enabled;
                      const bOff = id === 'labor' && !right.summary!.labor_enabled;
                      const diff = aOff && bOff ? { text: '未启用', cls: 'is-neutral' } : fmtDiffCell(aOff ? '0' : ca.total, bOff ? '0' : cb.total);
                      return (
                        <tr key={`layer-${id}`}>
                          <td><strong>{name}</strong><span className="rn-macro-dim-sub">按层级</span></td>
                          <td className="is-num">
                            {aOff ? <span className="rn-muted-tag">未启用</span> : (
                              <>
                                {ca.total == null && <span className="rn-macro-known-tag">已知 </span>}
                                {formatCny(ca.total ?? ca.knownSubtotal)}
                              </>
                            )}
                          </td>
                          <td className="is-num">
                            {bOff ? <span className="rn-muted-tag">未启用</span> : (
                              <>
                                {cb.total == null && <span className="rn-macro-known-tag">已知 </span>}
                                {formatCny(cb.total ?? cb.knownSubtotal)}
                              </>
                            )}
                          </td>
                          <td className={`is-num ${diff.cls}`}>{diff.text}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>

            {/* Unified Table 2: Per-Room Aligned A / B / Delta Comparison */}
            <section className="rn-macro-table-panel" aria-label="按空间分区对比">
              <div className="rn-macro-panel-head">
                <strong>按空间分区采购费用分摊</strong>
                <span className="rn-muted-tag">共 {zoneIds.length} 个分区 · 同行比对 A / B 造价与地面换材差异</span>
              </div>
              <div className="rn-cmp-matrix-scroll">
                <table className="rn-macro-table">
                  <colgroup>
                    <col style={{ width: '40%' }} />
                    <col style={{ width: '20%' }} />
                    <col style={{ width: '22%' }} />
                    <col style={{ width: '18%' }} />
                  </colgroup>
                  <thead>
                    <tr>
                      <th scope="col">空间分区与用材差异</th>
                      <th scope="col" className="is-num">方案 A</th>
                      <th scope="col" className="is-num">方案 B</th>
                      <th scope="col" className="is-num">差额 (B − A)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {zoneIds.map(zid => {
                      const za = left.summary!.zones.find(z => z.id === zid);
                      const zb = right.summary!.zones.find(z => z.id === zid);
                      const ref = zb ?? za!;
                      const diff = fmtDiffCell(za?.total, zb?.total);
                      const floorChanged = za?.floor_material !== zb?.floor_material;
                      return (
                        <tr key={zid} className={zb?.total == null ? 'is-has-pending' : ''}>
                          <td>
                            <div className="rn-macro-room-head">
                              <strong>{ref.name}</strong>
                              <span className="rn-macro-room-area">{ref.area_m2 == null ? '面积待确认' : fmtArea(ref.area_m2)}</span>
                            </div>
                            <div className="rn-macro-room-mats">
                              {floorChanged ? (
                                <span>地面：{za?.floor_material ?? '未配置'} → <b>{zb?.floor_material ?? '未配置'}</b></span>
                              ) : (
                                <span>地面：{ref.floor_material ?? '未配置'}</span>
                              )}
                              <span>墙面：{ref.wall_material ?? '未配置'} · 吊顶：{ref.ceiling_material ?? '未配置'}</span>
                            </div>
                          </td>
                          <td className="is-num">
                            {!za ? '—' : za.total == null ? (
                              <span className="is-pending">已知 {formatCny(za.known_subtotal)}</span>
                            ) : formatCny(za.total)}
                          </td>
                          <td className="is-num">
                            {!zb ? '—' : zb.total == null ? (
                              <div className="rn-macro-pending-cell">
                                <span className="is-pending">待补 · 已知 {formatCny(zb.known_subtotal)}</span>
                                {!readOnly && <button
                                  type="button"
                                  className="rn-inline-jump"
                                  onClick={() => {
                                    if (resolvePrice && right.id === 'current') { resolvePrice(zid); return; }
                                    engine.selectZone(zid, 'floor');
                                    engine.setCompareScope('micro');
                                  }}
                                >
                                  {resolvePrice && right.id === 'current' ? '补价 / 换材 →' : '去单区补价 →'}
                                </button>}
                              </div>
                            ) : formatCny(zb.total)}
                          </td>
                          <td className={`is-num ${diff.cls}`}>{diff.text}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        ) : (
          <p className="rn-muted-tag">方案费用正在核算…</p>
        )}
      </div>
    </div>
  );
}

export function AnchorCalibrationBar({ engine, compact = false }: { engine: AuroraEngine; compact?: boolean }) {
  return (
    <div className={`rn-anchor-ctrl code-mono ${compact ? 'is-compact' : ''}`} role="group" aria-label="基准价格锚点与口径控制">
      <button
        type="button"
        className={`rn-anchor-toggle ${engine.anchorFillEnabled ? 'is-on' : ''}`}
        aria-pressed={engine.anchorFillEnabled}
        title="开启后，暂无精确 SKU 报价的材料将自动按校准价格锚点汇入全屋 60fps 算量（不篡改原始权威待询状态）"
        onClick={() => engine.setAnchorFillEnabled((v) => !v)}
      >
        <i className="rn-anchor-dot" aria-hidden="true" />
        <span>{engine.anchorFillEnabled ? '锚点补齐预估：已开启' : '开启锚点补齐预估'}</span>
        {engine.anchorFillEnabled && engine.anchorFilledCount > 0 && (
          <em className="rn-anchor-badge">+{engine.anchorFilledCount}项</em>
        )}
        {!engine.anchorFillEnabled && engine.unpricedCount > 0 && (
          <em className="rn-anchor-badge is-muted">{engine.unpricedCount}待补</em>
        )}
      </button>
      <select
        name="anchor_region"
        className="rn-anchor-sel code-mono"
        aria-label="城市价格系数"
        title="切换城市区域价格校准系数（作用于信息价、市场参考与品类基准锚点）"
        value={engine.regionId}
        onChange={(e) => engine.setRegionId(e.target.value)}
      >
        {engine.regionOptions.map((r) => (
          <option key={r.id} value={r.id}>
            {r.label} ({r.factor.toFixed(2)}×)
          </option>
        ))}
      </select>
      <select
        name="anchor_cost_lens"
        className="rn-anchor-sel code-mono"
        aria-label="主材与含辅工口径切换"
        title="切换纯主材裸价锚点或含典型辅材安装人工落地参考"
        value={engine.costLens}
        onChange={(e) => engine.setCostLens(e.target.value as CostLensId)}
      >
        <option value="material_only">主材裸价</option>
        <option value="installed_ref">含辅工参考</option>
      </select>
    </div>
  );
}

export function LiveCompareView({ engine, variant, matrix, resolvePrice }: { engine: AuroraEngine; variant: Variant; matrix?: React.ReactNode; resolvePrice?: (zoneId: string) => void }) {
  const [threeIds, setThreeIds] = useState<Set<string>>(() => new Set());
  const [exporting, setExporting] = useState(false);
  const [exportNotice, setExportNotice] = useState('');
  const zoneName = engine.zone?.name.split(' · ')[0] ?? '当前空间';
  const current = engine.compareCurrent;
  const domain = engine.rightTab === 'prov' ? 'floor' : engine.rightTab;
  // Use the exact same composite surface purchase total & row price unit as the exported HTML Evidence Board
  const estimate = (card: NovaCard) => {
    const purchase = engine.comparePurchase(card);
    const row = purchase?.row;
    const total = purchase?.total;
    const unit = row?.packUnit ?? card.packUnit ?? '箱';
    const priceLabel = row?.unitPrice == null
      ? (card.unitPrice != null ? fmtUnitPrice(card.unitPrice, 'm²') : '待补价')
      : fmtUnitPrice(row.unitPrice, row.priceUnit === 'pack' ? unit : row.priceUnit === 'm2' ? 'm²' : 'm');
    return {
      row,
      rows: purchase?.rows ?? [],
      cost: total == null ? null : Number(total),
      boxes: row?.packCount == null ? null : Number(row.packCount),
      purchase: row?.purchaseQuantity == null ? null : Number(row.purchaseQuantity),
      unit,
      priceLabel,
    };
  };
  const columns = engine.compareCandidates;
  const baseEst = current ? estimate(current) : null;
  const priced = columns
    .map((card) => ({ card, est: estimate(card) }))
    .filter((x) => x.est.cost != null);
  const cheapest = priced.length ? priced.reduce((a, b) => (a.est.cost! <= b.est.cost! ? a : b)) : null;
  const saving = cheapest && baseEst?.cost != null && cheapest.card.id !== current?.id ? baseEst.cost - cheapest.est.cost! : null;
  const specs = cheapest && saving != null && saving > 0 ? verdictSpecs(cheapest.card, cheapest.est.row)
    : current ? verdictSpecs(current, baseEst?.row) : '';
  const verdictDetail = specs ? `，${specs}` : '';

  const toggle3D = (id: string) =>
    setThreeIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const exportEvidenceHtml = async () => {
    if (exporting) return;
    setExporting(true);
    setExportNotice('');
    try {
      const html = await buildEvidenceBoard(engine, zoneName, domain);
      const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `MATERIA-${zoneName.replace(/[<>:"/\\|?*]/g, '-')}-EvidenceBoard.html`;
      document.body.appendChild(link);
      try {
        link.click();
        setExportNotice('已导出甲方比选汇报板。');
      } finally {
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 3000);
      }
    } catch (error) {
      setExportNotice(`HTML 导出失败。${error instanceof Error ? error.message : '请重试。'}`);
    } finally {
      setExporting(false);
    }
  };

  const datumReport = variant === 'b' && engine.presentation;
  return (
    <div className={`ed-subview ed-compare-view is-${variant}`}>
      <div className="ed-sub-bar">
        {!datumReport && (
          <div className="ed-compare-controls">
            <div className="ed-sub-toggle">
              <button
                type="button"
                className={`ed-seg-btn ${engine.compareScope === 'micro' ? 'is-on' : ''}`}
                aria-pressed={engine.compareScope === 'micro'}
                onClick={() => engine.setCompareScope('micro')}
              >
                <Columns3 size={12} /> 单区对决
              </button>
              <button
                type="button"
                className={`ed-seg-btn ${engine.compareScope === 'macro' ? 'is-on' : ''}`}
                aria-pressed={engine.compareScope === 'macro'}
                onClick={() => engine.setCompareScope('macro')}
              >
                <Layers size={12} /> 全屋方案总对比
              </button>
            </div>

            {engine.compareScope === 'micro' && <select id="ed-compare-surface" name="compare_surface" className="ed-inline-zone-sel" aria-label="比选部位" value={domain}
              onChange={e => engine.setRightTab(e.target.value as MaterialSurface)}>
              {(['floor', 'wall', 'ceiling'] as const).map(s => <option key={s} value={s}>{SURFACE_NAMES[s]}</option>)}
            </select>}
            {engine.compareScope === 'micro' && (engine.source?.zones.length ?? 0) > 0 && (
              <select
                id="ed-compare-zone"
                name="compare_zone"
                aria-label="切换对比空间"
                className="ed-inline-zone-sel mono no-print"
                value={engine.selectedId}
                onChange={(e) => engine.selectZone(e.target.value)}
              >
                {engine.source?.zones.map((z, idx) => (
                  <option key={z.id} value={z.id}>
                    0{idx + 1} · {z.name.split(' · ')[0]}
                  </option>
                ))}
              </select>
            )}
          </div>
        )}

        <div className="ed-sub-actions no-print">
          {!datumReport && (
            <>
              <AnchorCalibrationBar engine={engine} compact />
              {engine.pool.some(c => c.domain === domain && !columns.some(col => col.id === c.id)) && (
                <select id="ed-compare-pool-pick" name="compare_pool_pick" className="ed-inline-zone-sel" aria-label="从材料坞加入比选" value="" onChange={e => engine.togglePin(e.target.value)}>
                  <option value="" disabled>从材料坞比选</option>
                  {engine.pool.filter(c => c.domain === domain && !columns.some(col => col.id === c.id)).map(c =>
                    <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              )}
              <button type="button" className="ed-act-btn" onClick={() => engine.setTab('discover')}>
                + 浏览材料库
              </button>
              {variant !== 'b' && engine.compareScope === 'micro' && <button type="button" className="ed-act-btn" disabled={exporting} onClick={exportEvidenceHtml}>
                <FileDown size={12} /> {exporting ? '正在导出…' : '导出 HTML'}
              </button>}
              {variant !== 'b' && <button type="button" className="ed-act-btn" onClick={() => window.print()}>
                <Printer size={12} /> 打印
              </button>}
            </>
          )}
          <button
            type="button"
            className={`ed-act-btn is-primary ${engine.presentation ? 'is-on' : ''}`}
            aria-pressed={engine.presentation}
            onClick={() => engine.setPresentation((v) => !v)}
          >
            {engine.presentation ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
            {engine.presentation ? '退出汇报态' : '纯净甲方汇报态'}
          </button>
        </div>
      </div>

      {!engine.presentation && <>
        {engine.error && <p className="ed-sub-notice" role="alert">{engine.error}</p>}
        {engine.notice && <p className="ed-sub-notice no-print" role="status">{engine.notice}</p>}
        {exportNotice && engine.compareScope === 'micro' && <p className="ed-sub-notice no-print" role="status">{exportNotice}</p>}
      </>}
      {engine.presentation && engine.compareScope === 'micro' && (
        <div className="ed-verdict-banner">
          <strong className="mono">本区采购成本比较</strong>
          <span style={{ flex: 1 }}>
            {cheapest && saving != null && saving > 0
              ? `较低价候选「${cheapest.card.name}」（本区整包装采购可省 ${yuan(saving, 2)}${verdictDetail}）；正式采购前以现场封样报价为准。`
              : current
                ? (baseEst?.cost != null ? `当前材料试算为 ${yuan(baseEst.cost, 2)}${verdictDetail}。` : '资料待补，暂无法比较完整造价。')
                : '请先选择基准方案。'}
            {cheapest && saving != null && saving > 0 && !!cheapest.card.matchGaps?.length &&
              <strong> 风险提示 · {cheapest.card.matchGaps.join('、')}</strong>}
          </span>
          {!datumReport && <button
            type="button"
            className="ed-act-btn mono no-print"
            style={{ flexShrink: 0 }}
            onClick={() => engine.setPresentation(false)}
          >
            ESC 退出汇报
          </button>}
        </div>
      )}

      {engine.compareScope === 'micro' ? matrix ?? (
        <div className="ed-compare-scroll">
          <div className="ed-compare-cols is-slim-cards" style={{ '--compare-columns': Math.max(columns.length, 1) } as React.CSSProperties}>
            {columns.map((card, index) => {
              const isCurrent = card.id === current?.id;
              const est = estimate(card);
              const hasComparableBase = baseEst?.cost != null;
              const delta = !isCurrent && est.cost != null && baseEst?.cost != null ? est.cost - baseEst.cost : null;
              const pct = delta != null && baseEst?.cost ? (delta / baseEst.cost) * 100 : null;
              const prov = provBadge(card);
              const isProvenSaving = !isCurrent && hasComparableBase && delta != null && delta < 0 && cheapest?.card.id === card.id;
              const isLowestPriced = !isCurrent && !hasComparableBase && cheapest?.card.id === card.id && priced.length > 1;
              const show3D = threeIds.has(card.id);
              const roleLabel = isCurrent
                ? '当前材料'
                : card.sourceKind === 'intake' && engine.pinned.includes(card.id)
                  ? '新入库小样'
                  : isProvenSaving
                    ? '较当前节省'
                    : isLowestPriced
                      ? '已报价候选最低'
                      : '备选方案';

              return (
                <div key={card.id} className="ed-hud-wrap" style={cardDelay(index)}>
                <article className={`ed-cmp-card is-slim ${isCurrent ? 'is-current is-active' : ''} ${isProvenSaving ? 'is-best' : isLowestPriced ? 'is-lowest' : ''}`}>
                  <div className="ed-cmp-top">
                    <span className={`mono ed-cmp-role ${isProvenSaving ? 'is-proven-best' : isLowestPriced ? 'is-lowest-priced' : ''}`}>
                      {roleLabel}
                    </span>
                    <div style={{ display: 'flex', gap: 4 }}>
                      <button
                        type="button"
                        className={`ed-mini-icon ${show3D ? 'is-on' : ''}`}
                        title="切换 3D 样板"
                        aria-label={`切换 ${card.name} 3D 样板`}
                        onClick={() => toggle3D(card.id)}
                      >
                        <Box size={12} />
                      </button>
                      {!isCurrent && engine.pinned.includes(card.id) && !engine.presentation && (
                        <button
                          type="button"
                          className="ed-mini-icon"
                          title="取消固定"
                          aria-label={`取消固定 ${card.name}`}
                          onClick={() => engine.togglePin(card.id)}
                        >
                          <X size={12} />
                        </button>
                      )}
                    </div>
                  </div>

                  {show3D ? (
                    <div className="ed-cmp-3d">
                      <Suspense fallback={<div className="code-mono rn-muted-tag" style={{ padding: 12 }}>加载 3D…</div>}>
                        <MaterialSwatch3D imageUrl={ensureSwatchUrl(card.imageUrl, card.color)} name={card.name} color={card.color} />
                      </Suspense>
                    </div>
                  ) : (
                    <div className="ed-cmp-swatch" style={{ background: card.color }}>
                      <img src={ensureSwatchUrl(card.imageUrl, card.color)} alt={card.name} onError={(e) => { e.currentTarget.hidden = true; }} />
                    </div>
                  )}

                  <div className="ed-cmp-head">
                    <h3>{card.name}</h3>
                    <div className="ed-cmp-sub">{card.brand} · {card.spec}</div>
                  </div>

                  <div className="ed-cmp-price is-harmonized">
                    {est.cost != null ? (
                      <>
                        <div className="display-light ed-cmp-total">
                          {yuan(est.cost, 2)}
                          {engine.anchorFillEnabled && card.unitPrice == null && (
                            <span className="code-mono rn-cmp-anchor-tag">锚点预估</span>
                          )}
                        </div>
                        <div className="mono ed-cmp-boxes">
                          {est.boxes != null ? `${est.boxes} ${est.unit}（${fmtArea(est.purchase)}）` : '包装待确认'} · {est.priceLabel}
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="ed-cmp-pending-state is-pending">
                          {formatPriceBadge(card, engine.regionFactor, engine.costLens).main}
                        </div>
                        <div className="mono ed-cmp-boxes">
                          {est.row?.status === 'pack_pending' ? '包装箱规待核 · ' : '未填精确报价 · '}
                          <button
                            type="button"
                            className="rn-inline-anchor-link code-mono"
                            onClick={() => engine.setAnchorFillEnabled(true)}
                          >
                            {est.row?.status === 'pack_pending' ? '开启锚点补齐按净量预估 →' : '开启锚点补齐算总价 →'}
                          </button>
                        </div>
                      </>
                    )}
                    <PriceSpectrumBar
                      card={card}
                      regionFactor={engine.regionFactor}
                      costLens={engine.costLens}
                      compact
                    />
                  </div>

                  <div className="ed-cmp-slim-foot">
                    <span className={`mono ed-prov-tag is-${prov.tone}`}>● {prov.label}</span>
                    {!isCurrent && delta != null && (
                      <span className={`mono ed-cmp-slim-delta ${delta <= 0 ? 'is-good' : 'is-bad'}`}>
                        {delta <= 0 ? '省 ' : '增 '}
                        {yuan(Math.abs(delta))}
                        {pct != null && ` (${pct > 0 ? '+' : ''}${pct.toFixed(1)}%)`}
                      </span>
                    )}
                    {card.sources.find(s => s.url) && (
                      <a
                        className="ed-src-link"
                        href={card.sources.find(s => s.url)!.url}
                        target="_blank"
                        rel="noreferrer"
                        aria-label={`${card.sources.find(s => s.url)!.title}（新窗口打开）`}
                      >
                        <span className="ed-src-link-txt">{card.sources.find(s => s.url)!.title}</span>
                        <ExternalLink size={11} aria-hidden="true" />
                      </a>
                    )}
                  </div>
                </article>
                </div>
              );
            })}
          </div>

          {columns.length > 0 && (() => {
            const wholeKnown = Number(engine.spatial.total ?? engine.spatial.knownSubtotal ?? 0);
            const wholeComplete = engine.spatial.total != null;
            const zoneQtyStr = engine.zone ? engine.draft?.measurements?.[engine.zone.id]?.quantity : null;
            const zoneAreaVal = zoneQtyStr != null && Number.isFinite(Number(zoneQtyStr)) ? Number(zoneQtyStr) : null;
            const baseCostNum = baseEst?.cost ?? null;
            const hasComparableBase = baseCostNum != null;
            return (
              <section className="rn-cmp-matrix-panel" aria-label="横向量化对照与整屋成本影响">
                <div className="rn-cmp-matrix-head">
                  <div className="rn-cmp-matrix-title">
                    <strong>横向量化决策矩阵</strong>
                    <span className="mono rn-muted-tag">
                      {zoneName} · {SURFACE_NAMES[domain]}
                      {zoneAreaVal != null ? ` · 计价净量 ${fmtArea(zoneAreaVal)}` : ''}
                    </span>
                  </div>
                  <div className="rn-cmp-matrix-meta mono">
                    <span>
                      当前全屋{wholeComplete ? '总计' : '已知小计'}：<strong>{fmtMoney(wholeKnown)}</strong>
                    </span>
                    {engine.draft?.budget != null && Number(engine.draft.budget) > 0 && (
                      <span>项目预算：{fmtMoney(engine.draft.budget, 0)}</span>
                    )}
                  </div>
                </div>
                <div className="rn-cmp-matrix-scroll">
                  <table className="rn-cmp-matrix-table">
                    <colgroup>
                      <col style={{ width: '21%' }} />
                      <col style={{ width: '11%' }} />
                      <col style={{ width: '13%' }} />
                      <col style={{ width: '13%' }} />
                      <col style={{ width: '13%' }} />
                      <col style={{ width: '21%' }} />
                      {!engine.presentation && <col style={{ width: '8%' }} />}
                    </colgroup>
                    <thead>
                      <tr className="mono">
                        <th scope="col">候选方案</th>
                        <th scope="col" className="is-num">本区小计</th>
                        <th scope="col" className="is-num">整包装实买</th>
                        <th scope="col" className="is-num">相对当前差额</th>
                        <th scope="col" className="is-num">换材后全屋预计</th>
                        <th scope="col">物理规格与价格口径</th>
                        {!engine.presentation && <th scope="col" className="is-num">操作</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {columns.map((card) => {
                        const isCurrent = card.id === current?.id;
                        const est = estimate(card);
                        const delta = !isCurrent && est.cost != null && baseCostNum != null ? est.cost - baseCostNum : null;
                        const pct = delta != null && baseCostNum ? (delta / baseCostNum) * 100 : null;
                        const isProvenSaving = !isCurrent && hasComparableBase && delta != null && delta < 0 && cheapest?.card.id === card.id;
                        const isLowestPriced = !isCurrent && !hasComparableBase && cheapest?.card.id === card.id && priced.length > 1;
                        let projectedWhole: string | null = null;
                        let projectedPrefix = '';
                        if (isCurrent) {
                          projectedWhole = fmtMoney(wholeKnown);
                          projectedPrefix = wholeComplete ? '' : '已知 ';
                        } else if (est.cost != null) {
                          const nextVal = baseCostNum != null ? wholeKnown + (est.cost - baseCostNum) : wholeKnown + est.cost;
                          projectedWhole = fmtMoney(Math.max(0, nextVal));
                          const remainingUnpriced = Math.max(0, engine.spatial.unpricedCount - (baseCostNum == null ? 1 : 0));
                          projectedPrefix = remainingUnpriced === 0 && engine.spatial.incompleteCount <= (baseCostNum == null ? 1 : 0) ? '' : '预计 ';
                        }
                        const physParts = [
                          card.thickness && card.thickness !== '待补充' ? card.thickness : null,
                          card.fireRating && card.fireRating !== '待补充' ? card.fireRating : null,
                          domain === 'floor' && card.slipGrade && card.slipGrade !== 'unknown' ? card.slipGrade : null,
                          domain === 'ceiling' && card.nrc ? `NRC ${card.nrc}` : null,
                        ].filter(Boolean);
                        const priceBasisLabel = card.priceBasis === '待补价' ? '价格待核' : card.priceBasis;
                        return (
                          <tr key={card.id} className={`${isCurrent ? 'is-current' : ''} ${isProvenSaving ? 'is-best' : ''}`}>
                            <td>
                              <div className="rn-matrix-name">
                                <span className="rn-matrix-dot" style={{ background: card.color }} aria-hidden="true" />
                                <div>
                                  <strong>{card.name}</strong>
                                  <span className="rn-matrix-sub">{card.brand} · {est.cost != null ? est.priceLabel : '单价待补'}</span>
                                </div>
                                {isCurrent && <em className="mono rn-matrix-badge">当前</em>}
                                {isProvenSaving && <em className="mono rn-matrix-badge is-best">较当前节省</em>}
                                {isLowestPriced && <em className="mono rn-matrix-badge is-lowest">已报价最低</em>}
                              </div>
                            </td>
                            <td className={`mono is-num ${est.cost == null ? 'is-pending' : ''}`}>
                              <strong>{est.cost != null ? yuan(est.cost, 2) : '待补价'}</strong>
                            </td>
                            <td className={`mono is-num ${est.boxes == null ? 'is-pending' : ''}`}>
                              {est.boxes != null ? `${est.boxes} ${est.unit} · ${fmtArea(est.purchase)}` : '包装待核'}
                            </td>
                            <td className="mono is-num">
                              {isCurrent ? (
                                <span className="rn-muted-tag">当前基准</span>
                              ) : delta == null ? (
                                <span className="is-pending">{!hasComparableBase ? '基准缺价 · 待定' : '候选缺价 · 待定'}</span>
                              ) : (
                                <span className={delta <= 0 ? 'is-good' : 'is-bad'}>
                                  {delta <= 0 ? '省 ' : '增 '}
                                  {yuan(Math.abs(delta))}
                                  {pct != null && ` (${pct > 0 ? '+' : ''}${pct.toFixed(1)}%)`}
                                </span>
                              )}
                            </td>
                            <td className={`mono is-num ${projectedWhole == null ? 'is-pending' : ''}`}>
                              {projectedWhole != null ? `${projectedPrefix}${projectedWhole}` : '待补价'}
                            </td>
                            <td>
                              <div className={`rn-matrix-spec-main ${physParts.length === 0 ? 'is-pending' : ''}`}>
                                {physParts.length > 0 ? physParts.join(' · ') : '物理参数待核'}
                              </div>
                              <div className="rn-matrix-sub">{priceBasisLabel}</div>
                            </td>
                            {!engine.presentation && (
                              <td className="is-num">
                                <button
                                  type="button"
                                  className={`ed-loc-btn ${isProvenSaving ? 'is-accent' : ''}`}
                                  disabled={!engine.canApply(card) || isCurrent}
                                  onClick={async () => {
                                    if (await engine.applyCard(card, true)) engine.setNotice(`已应用至 ${zoneName}`);
                                  }}
                                >
                                  {isCurrent ? '已采用' : card.applyToken ? `采用至 ${zoneName}` : '仅参考'}
                                </button>
                              </td>
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </section>
            );
          })()}
        </div>
      ) : (
        <LiveMacroComparison engine={engine} resolvePrice={resolvePrice} readOnly={datumReport} />
      )}
    </div>
  );
}

/* ==========================================================================
 * 3. LIVE DUAL-PATH DISCOVERY & MULTIMODAL SWATCH INTAKE
 * ========================================================================== */
const provenanceLabels = {
  vision: ['green', '图中识别'], researched: ['blue', '联网补全'], pending: ['amber', '待补充'],
} as const;

function FieldSource({ card, field, edited = false }: { card: NovaCard; field: string; edited?: boolean }) {
  const entry = edited ? { state: 'pending' as const, basis: '用户自填 · 待核' } : card.provenance?.[field];
  if (!entry || (entry.state === 'pending' && !edited)) return null;
  const [tone, label] = provenanceLabels[entry.state];
  return <span title={entry.basis} className={`ed-prov-tag is-${tone}`}>● {label}</span>;
}

function normalizeMaterialCategory(card: NovaCard): string {
  const raw = `${card.materialType || ''} ${card.name} ${card.notes || ''}`.trim();
  if (/瓷砖|陶瓷|tile|瓷质/i.test(raw)) return '瓷砖 · 陶板';
  if (/地毯|carpet|方块/i.test(raw)) return '地毯';
  if (/木|橡|oak|timber|wood|地板|护墙/i.test(raw)) return '木饰面 · 地板';
  if (/弹性|pvc|lvt|linoleum|亚麻/i.test(raw)) return '弹性地材';
  if (/漆|涂料|乳胶|paint|微水泥/i.test(raw)) return '涂料 · 微水泥';
  if (/吸音|矿棉|石膏|铝|蜂窝|吊顶|ceiling/i.test(raw)) return '吊顶 · 声学板';
  if (/水磨石|石材|石感|terrazzo|stone/i.test(raw)) return '水磨石 · 石材感';
  return card.materialType || '其他主材';
}

export function MaterialEditModal({
  card,
  busy,
  onClose,
  onSave,
  datumFocus,
  onCrop,
  saveError,
}: {
  card: NovaCard;
  busy: boolean;
  onClose: () => void;
  onSave: (patch: MaterialEditPatch) => Promise<boolean | void>;
  onCrop?: () => void;
  datumFocus?: 'price' | 'name';
  saveError?: string;
}) {
  const [name, setName] = useState(card.name);
  const [brand, setBrand] = useState(card.brand);
  const [materialType, setMaterialType] = useState(card.materialType || normalizeMaterialCategory(card));
  const [spec, setSpec] = useState(card.spec);
  const [thickness, setThickness] = useState(card.thickness === '待补充' ? '' : card.thickness);
  const [packSize, setPackSize] = useState(card.packSizeM2 != null ? String(card.packSizeM2) : '');
  const originalPackUnit = card.packUnit === '待补充' ? null : card.packUnit || null;
  const packUnitFallback = datumFocus ? null : '箱';
  const [packUnit, setPackUnit] = useState(originalPackUnit ?? packUnitFallback ?? '');
  const [unitPrice, setUnitPrice] = useState(card.unitPrice != null ? String(card.unitPrice) : '');
  const [fireClass, setFireClass] = useState<'A' | 'B1' | 'unknown'>(
    card.fireClass === 'A' || card.fireClass === 'B1' ? card.fireClass : 'unknown',
  );
  const [fireRating, setFireRating] = useState(card.fireRating === '待补充' ? '' : card.fireRating);
  const [slipGrade, setSlipGrade] = useState<'R9' | 'R10' | 'R11' | 'R12' | 'unknown'>(
    card.slipGrade === 'R9' || card.slipGrade === 'R10' || card.slipGrade === 'R11' || card.slipGrade === 'R12'
      ? card.slipGrade
      : 'unknown',
  );
  const [nrc, setNrc] = useState(card.nrc != null ? String(card.nrc) : '');
  const [notes, setNotes] = useState(card.notes || card.wearAndJoint || '');
  const [formError, setFormError] = useState('');

  const [saveFailed, setSaveFailed] = useState(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const nativeDialogRef = useRef<HTMLDialogElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const priceRef = useRef<HTMLInputElement>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setSaveFailed(false);
    if (!name.trim() || !spec.trim()) {
      setFormError('材料名称与规格不能为空');
      return;
    }
    const parsedPrice = unitPrice.trim() ? Number(unitPrice.trim()) : null;
    if (unitPrice.trim() && (!Number.isFinite(parsedPrice) || (parsedPrice ?? 0) <= 0)) {
      setFormError('单价须为正数，或留空表示待补价');
      return;
    }
    const parsedPack = packSize.trim() ? Number(packSize.trim()) : null;
    if (packSize.trim() && (!Number.isFinite(parsedPack) || (parsedPack ?? 0) <= 0)) {
      setFormError('包装容量须为正数');
      return;
    }
    const parsedNrc = nrc.trim() ? Number(nrc.trim()) : null;
    if (nrc.trim() && (!Number.isFinite(parsedNrc) || (parsedNrc ?? -1) < 0 || (parsedNrc ?? 2) > 1)) {
      setFormError('声学 NRC 须在 0 到 1 之间');
      return;
    }
    setFormError('');
    // Only send dirty fields so editing a name never wipes unchanged researched provenance or priceBasis
    const nextThickness = thickness.trim() || '待补充';
    const nextPackUnit = packUnit.trim() || packUnitFallback;
    const nextFireRating = fireRating.trim() || (fireClass === 'unknown' ? '待补充' : `${fireClass} 级`);
    const origFireClass: 'A' | 'B1' | 'unknown' =
      card.fireClass === 'A' || card.fireClass === 'B1' ? card.fireClass : 'unknown';
    const origSlip: 'R9' | 'R10' | 'R11' | 'R12' | 'unknown' =
      card.slipGrade === 'R9' || card.slipGrade === 'R10' || card.slipGrade === 'R11' || card.slipGrade === 'R12'
        ? card.slipGrade
        : 'unknown';
    const origNotes = (card.notes || card.wearAndJoint || '').trim();
    const origNrcNum = card.nrc != null && String(card.nrc).trim() !== '' ? Number(card.nrc) : null;
    const patch: MaterialEditPatch = {};
    if (name.trim() !== card.name) patch.name = name.trim();
    if (brand.trim() !== card.brand) patch.brand = brand.trim();
    if (materialType.trim() !== (card.materialType || normalizeMaterialCategory(card))) patch.material_type = materialType.trim();
    if (spec.trim() !== card.spec) patch.spec = spec.trim();
    if (nextThickness !== card.thickness) patch.thickness = nextThickness;
    if (parsedPack !== (card.packSizeM2 ?? null)) patch.pack_size = parsedPack;
    if (nextPackUnit !== (originalPackUnit ?? packUnitFallback)) patch.pack_unit = nextPackUnit;
    if (parsedPrice !== (card.unitPrice ?? null)) patch.unit_price = parsedPrice;
    if (fireClass !== origFireClass) patch.fire_class = fireClass;
    if (nextFireRating !== card.fireRating) patch.fire_rating = nextFireRating;
    if (card.domain === 'floor' && slipGrade !== origSlip) patch.slip_grade = slipGrade;
    if (card.domain === 'ceiling' && parsedNrc !== origNrcNum) patch.nrc = parsedNrc;
    if (notes.trim() !== origNotes) patch.notes = notes.trim();
    if (Object.keys(patch).length === 0) {
      onClose();
      return;
    }
    if (await onSave(patch) === false) setSaveFailed(true);
  };

  const dialogRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const form = dialogRef.current;
    const nativeDialog = nativeDialogRef.current;
    if (nativeDialog) {
      const workstation = nativeDialog.closest('[data-edition="b"]');
      nativeDialog.showModal();
      (datumFocus === 'price' ? priceRef.current : nameRef.current)?.focus();
      return () => {
        nativeDialog.close();
        if (prevFocus?.isConnected && !prevFocus.matches(':disabled')) prevFocus.focus();
        if (document.activeElement === document.body) {
          workstation?.querySelector<HTMLElement>('button[aria-current="page"], .dt-switch')?.focus();
        }
      };
    }
    const focusables = () =>
      Array.from(
        form?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
        ) ?? [],
      );
    focusables()[0]?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (!busyRef.current) closeRef.current();
        return;
      }
      if (e.key === 'Tab') {
        const list = focusables();
        if (!list.length) return;
        const first = list[0];
        const last = list[list.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      prevFocus?.focus();
    };
  }, [datumFocus]);

  const feedback = (formError || saveFailed) && (
    <p className="ed-mat-editor-error" role="alert" style={{ margin: 0, color: 'var(--ed-bad)', fontSize: 12 }}>
      {formError || saveError || '保存未完成，请检查研究状态后重试。'}
    </p>
  );
  const content = (
    <form ref={dialogRef} className="ed-mat-editor-dialog" onSubmit={submit}>
      <div className="ed-mat-editor-head">
        <div>
          {!datumFocus && <span className="mono ed-mat-editor-kicker">MATERIAL SPEC EDITOR · 材料档案编辑</span>}
          <h3>{card.name}</h3>
          {datumFocus && <small className="ed-mat-editor-sub">材料档案与单价编辑</small>}
        </div>
        <button type="button" className="ed-mini-icon" aria-label="关闭编辑弹窗" disabled={busy} onClick={onClose}>
          <X size={14} />
        </button>
      </div>

      {onCrop && <button type="button" className="ed-act-btn" disabled={busy} onClick={onCrop}>查看原页 / 微调裁切框</button>}
      {!datumFocus && feedback}

      <div className="ed-mat-editor-grid">
        <label className="ed-lbl">
          <span>材料名称 *</span>
          <input ref={nameRef} className="ed-in" value={name} onChange={(e) => setName(e.target.value)} required />
        </label>
        <label className="ed-lbl">
          <span>供应商 / 品牌</span>
          <input className="ed-in" value={brand} onChange={(e) => setBrand(e.target.value)} placeholder="如：诺贝尔 / 立邦 / 可耐福" />
        </label>
        <label className="ed-lbl">
          <span>材料种类</span>
          <input className="ed-in" value={materialType} onChange={(e) => setMaterialType(e.target.value)} placeholder="如：哑光瓷砖 / 乳胶漆 / 矿棉板" />
        </label>
        <label className="ed-lbl">
          <span>尺寸 / 规格 *</span>
          <input className="ed-in" value={spec} onChange={(e) => setSpec(e.target.value)} required />
        </label>
        <label className="ed-lbl">
          <span>试算单价 ¥/m²（留空即待补价）</span>
          <input ref={priceRef} className="ed-in" inputMode="decimal" value={unitPrice} onChange={(e) => setUnitPrice(e.target.value)} placeholder="待补价" />
        </label>
        <label className="ed-lbl">
          <span>每包装覆盖 m²</span>
          <input className="ed-in" inputMode="decimal" value={packSize} onChange={(e) => setPackSize(e.target.value)} placeholder="如：1.44" />
        </label>
        <label className="ed-lbl">
          <span>包装单位</span>
          <input className="ed-in" value={packUnit} onChange={(e) => setPackUnit(e.target.value)} placeholder="箱 / 桶 / 张" />
        </label>
        <label className="ed-lbl">
          <span>厚度</span>
          <input className="ed-in" value={thickness} onChange={(e) => setThickness(e.target.value)} placeholder="如：9.5 mm" />
        </label>
        <label className="ed-lbl">
          <span>防火等级分类</span>
          <select
            className="ed-in"
            value={fireClass}
            onChange={(e) => {
              const v = e.target.value as 'A' | 'B1' | 'unknown';
              setFireClass(v);
              if (v === 'A') setFireRating('A 级不燃');
              else if (v === 'B1') setFireRating('B1 级难燃');
              else setFireRating('待补充');
            }}
          >
            <option value="A">A 级（不燃 / A1fl）</option>
            <option value="B1">B1 级（难燃）</option>
            <option value="unknown">待补充</option>
          </select>
        </label>
        <label className="ed-lbl">
          <span>防火标识明细</span>
          <input className="ed-in" value={fireRating} onChange={(e) => setFireRating(e.target.value)} placeholder="A 级 / A1fl / B1" />
        </label>
        {card.domain === 'floor' && (
          <label className="ed-lbl">
            <span>防滑等级</span>
            <select className="ed-in" value={slipGrade} onChange={(e) => setSlipGrade(e.target.value as typeof slipGrade)}>
              <option value="R9">R9</option>
              <option value="R10">R10</option>
              <option value="R11">R11</option>
              <option value="R12">R12</option>
              <option value="unknown">待补充</option>
            </select>
          </label>
        )}
        {card.domain === 'ceiling' && (
          <label className="ed-lbl">
            <span>声学 NRC（0–1）</span>
            <input className="ed-in" inputMode="decimal" value={nrc} onChange={(e) => setNrc(e.target.value)} placeholder="如：0.70" />
          </label>
        )}
        <label className="ed-lbl" style={{ gridColumn: '1 / -1' }}>
          <span>材料备注 / 节点建议</span>
          <input className="ed-in" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="适用空间、密缝/收口建议等" />
        </label>
      </div>

      <div className="ed-mat-editor-foot">
        {datumFocus && feedback}
        <button type="button" className="ed-act-btn" disabled={busy} onClick={onClose}>
          取消
        </button>
        <button type="submit" className="ed-act-btn is-primary is-on" disabled={busy}>
          <Check size={13} /> {busy ? '正在保存…' : '保存参数并同步算量'}
        </button>
      </div>
    </form>
  );

  const closeFromBackdrop = (event: React.MouseEvent<HTMLElement>) => {
    if (!busy && event.target === event.currentTarget) onClose();
  };
  const label = '编辑材料 · ' + card.name;
  return datumFocus ? (
    <dialog
      ref={nativeDialogRef}
      className="ed-mat-editor-backdrop dt-material-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={label}
      onClick={closeFromBackdrop}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      {content}
    </dialog>
  ) : (
    <div className="ed-mat-editor-backdrop" role="dialog" aria-modal="true" aria-label={label} onClick={closeFromBackdrop}>
      {content}
    </div>
  );
}

type DetectedBrand = {
  id: string;
  name: string;
  aliases: string[];
  domains: string[];
  officialDomain: string;
  officialUrl: string;
  surfaces: MaterialSurface[];
  categories: string[];
  inLocalCatalog: boolean;
};

type CrossSurfaceHit = {
  surface: MaterialSurface;
  label: string;
  count: number;
  sampleNames: string[];
};

type LiveSearchMeta = {
  available: boolean;
  providers: string[];
  triggered: boolean;
  cacheHit: boolean;
  provider: string | null;
  searchQueries: string[];
  checkedAt: string | null;
  addedCount: number;
  priceHuntCount?: number;
  verifiedUrlCount?: number;
  droppedUrlCount?: number;
  error: string | null;
};

type DiscoverResponse = {
  items: NovaCard[];
  source: string;
  note?: string | null;
  detectedBrand?: DetectedBrand | null;
  crossSurfaceHits?: CrossSurfaceHit[];
  parsedIntent?: { chips: DesignerIntentChip[]; budgetTier?: string | null } | null;
  liveMeta?: LiveSearchMeta | null;
  teamIds?: string[];
};

type SubstitutesResponse = {
  target: NovaCard;
  targetNormM2: number;
  items: NovaCard[];
};

const DESIGNER_SCENE_CAPSULES: Record<MaterialSurface, Array<{ label: string; query: string }>> = {
  floor: [
    { label: '餐饮后厨防滑', query: '餐饮后厨防滑耐污' },
    { label: '展厅微水泥感', query: '展厅微水泥石材感' },
    { label: '温润原木侘寂', query: '酒店客房温润原木' },
    { label: '医疗洁净弹性地材', query: '医院洁净抗菌弹性地材' },
    { label: '百元内高性价比', query: '100元以内 经济实惠防滑' },
  ],
  wall: [
    { label: '酒店温润木饰面', query: '酒店温润木饰面护墙' },
    { label: '展厅A级微水泥/岩板', query: '展厅微水泥岩板 A级防火' },
    { label: '医疗抗菌洁净板', query: '医院洁净抗菌墙面板' },
    { label: '声学吸音墙面', query: '会议室降噪吸音墙板' },
    { label: '经济净味涂料', query: '经济实惠内墙乳胶漆' },
  ],
  ceiling: [
    { label: '开放办公降噪吸音', query: '开放办公降噪吸音' },
    { label: '报告厅木丝声学板', query: '报告厅温润木丝吸音' },
    { label: '湿区金属铝扣板', query: '卫生间防潮金属铝扣板' },
    { label: '极简石膏平顶', query: '经济型纸面石膏板' },
  ],
};

type KnowledgeBaseStats = {
  pdfKnowledge: { total: number; bySurface: Record<MaterialSurface, number>; brandCount: number };
  domesticOfficial?: { total: number; bySurface: Record<MaterialSurface, number>; brandCount: number };
  openKnowledge: { total: number; bySurface: Record<MaterialSurface, number>; brandCount: number; byNode?: Record<string, number> };
  govInfoPrices?: { total: number; region?: string; issue?: string | null };
  freeTextures?: { total: number; provider?: string };
  teamPrivate?: { total: number; bySurface: Record<MaterialSurface, number>; brandCount: number; pricedCount: number };
  providers?: { freeZeroKeyMode: boolean; strictFreeEnv?: boolean };
};

type GovInfoPriceItem = {
  id: string;
  code: string;
  name: string;
  spec: string;
  surface: MaterialSurface;
  unit: string;
  price: number;
  region: string;
  quotedOn: string;
  taxMode: string;
  docNo: string;
  page: number;
  sourceLabel: string;
  sourceUrl: string;
  note: string;
};

type FreeTextureItem = {
  id: string;
  assetId: string;
  name: string;
  surface: MaterialSurface;
  categoryZh: string;
  tags: string[];
  previewUrl: string;
  sourceUrl: string;
  license: string;
  note: string;
};

type SourceFilterKey = 'all' | 'team_private' | 'pdf_knowledge' | 'open_epd' | 'official_catalog' | 'study_mock';

type BatchImportResponse = {
  items: NovaCard[];
  dryRun: boolean;
  reviewId?: string;
  warnings: string[];
  telemetry?: PdfLlmTelemetry | null;
  documentMeta?: Record<string, unknown>;
  summary: {
    parsedCount: number;
    fileCount: number;
    bySurface: Record<MaterialSurface, number>;
    kinds: string[];
    saved?: { added: number; updated: number; total: number } | null;
  };
};

const LIBRARY_VIEW_MODE_KEY = 'aurora.editionA.libraryViewMode';
function readLibraryViewMode(): LibraryViewMode {
  try {
    const saved = localStorage.getItem(LIBRARY_VIEW_MODE_KEY);
    if (saved === 'carousel3d' || saved === 'overview' || saved === 'gallery') return saved;
  } catch { /* ignore storage restrictions */ }
  return 'gallery';
}

export function LiveDiscoverView({ engine, variant, sizeControl, renderWall, evidencePanel }: {
  engine: AuroraEngine; variant: Variant; sizeControl?: React.ReactNode;
  evidencePanel?: React.ReactNode;
  renderWall?: (items: NovaCard[], actions: import('./MaterialLibraryViews').LibraryViewActions) => React.ReactNode;
}) {
  const canIntake = engine.capabilities.serverMaterialIntake;
  const [brief, setBrief] = useState('');
  const [results, setResults] = useState<NovaCard[]>([]);
  const [origin, setOrigin] = useState('公开参考');
  const [searching, setSearching] = useState(true);
  const [liveSearching, setLiveSearching] = useState(false);
  const [enrichingId, setEnrichingId] = useState<string | null>(null);
  const [huntingPriceId, setHuntingPriceId] = useState<string | null>(null);
  const [intentChips, setIntentChips] = useState<DesignerIntentChip[]>([]);
  const [subSession, setSubSession] = useState<{
    loading: boolean;
    target: NovaCard;
    targetNormM2: number;
    items: NovaCard[];
    error: string;
  } | null>(null);
  const [detectedBrand, setDetectedBrand] = useState<DetectedBrand | null>(null);
  const [crossHits, setCrossHits] = useState<CrossSurfaceHit[]>([]);
  const [liveMeta, setLiveMeta] = useState<LiveSearchMeta | null>(null);
  const [viewMode, setViewModeState] = useState<LibraryViewMode>(readLibraryViewMode);
  const setViewMode = (mode: LibraryViewMode) => {
    setViewModeState(mode);
    try {
      localStorage.setItem(LIBRARY_VIEW_MODE_KEY, mode);
    } catch { /* ignore */ }
  };
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [importMenuOpen, setImportMenuOpen] = useState(false);
  const importMenuRef = useRef<HTMLDivElement>(null);
  const [intakeOpen, setIntakeOpen] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [pdfParseMode, setPdfParseMode] = useState<'local' | 'llm'>('local');
  const [pdfLlmDocKind, setPdfLlmDocKind] = useState<'auto' | 'brand_catalog' | 'gov_info_price'>('auto');
  const [pdfLlmPages, setPdfLlmPages] = useState('');
  const [autoAddLive, setAutoAddLive] = useState(false);
  const [batchSession, setBatchSession] = useState<{
    id: number;
    files: File[];
    surface: MaterialSurface;
    preview: BatchImportResponse;
  } | null>(null);
  const [batchError, setBatchError] = useState('');
  const [teamIdSet, setTeamIdSet] = useState<Set<string>>(() => new Set());
  const [sourceFilter, setSourceFilter] = useState<SourceFilterKey>('all');
  const [kbStats, setKbStats] = useState<KnowledgeBaseStats | null>(null);
  const [epdSearching, setEpdSearching] = useState(false);
  const [refDrawer, setRefDrawer] = useState<'none' | 'gov' | 'cc0'>('none');
  const [govScope, setGovScope] = useState<'surface' | 'general' | 'all'>('surface');
  const [govItems, setGovItems] = useState<GovInfoPriceItem[]>([]);
  const [govTotal, setGovTotal] = useState(0);
  const [govHasMore, setGovHasMore] = useState(false);
  const [cc0Items, setCc0Items] = useState<FreeTextureItem[]>([]);
  const [cc0Total, setCc0Total] = useState(0);
  const [cc0HasMore, setCc0HasMore] = useState(false);
  const [refLoading, setRefLoading] = useState(false);
  const [refMoreLoading, setRefMoreLoading] = useState(false);
  const [refError, setRefError] = useState('');
  const [reloadTick, setReloadTick] = useState(0);
  const [fireFilter, setFireFilter] = useState<'all' | 'A' | 'B1'>('all');
  const [slipFilter, setSlipFilter] = useState<'all' | 'R9' | 'R10' | 'R11' | 'R12'>('all');
  const [nrcFilter, setNrcFilter] = useState<'all' | '0.60' | '0.70'>('all');
  const [supplierFilter, setSupplierFilter] = useState<string>('all');
  const [priceCap, setPriceCap] = useState<string>('all');
  const [cropCard, setCropCard] = useState<NovaCard | null>(null);
  const [editing, setEditing] = useState<NovaCard | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [intakeLoading, setIntakeLoading] = useState(false);
  const [draft, setDraft] = useState<NovaCard | null>(null);
  const [price, setPrice] = useState('');
  const [pack, setPack] = useState('');
  const [searchError, setSearchError] = useState('');
  const [searchNote, setSearchNote] = useState('');
  const [intakeError, setIntakeError] = useState('');
  const [draftSurface, setDraftSurface] = useState<MaterialSurface>('floor');
  const fileRef = useRef<HTMLInputElement>(null);
  const batchFileRef = useRef<HTMLInputElement>(null);
  const batchSeqRef = useRef(0);
  const refReqGenRef = useRef(0);
  const uploadRef = useRef<AbortController | null>(null);
  const liveCtrlRef = useRef<AbortController | null>(null);
  const epdCtrlRef = useRef<AbortController | null>(null);
  const epdOverlayRef = useRef<{ query: string; surface: MaterialSurface; items: NovaCard[] } | null>(null);
  const surface = engine.rightTab === 'prov' ? 'floor' : engine.rightTab;
  const { materialPath, workspace } = engine;
  const attachedJob = useRef<DiscoveryJob | null>(null);
  const queryEdited = useRef(false);
  function loadJob(job: DiscoveryJob) {
    attachedJob.current = job;
    queryEdited.current = false;
    setBrief(job.intent.brief);
    engine.setRightTab(job.intent.surface);
    setResults(job.items);
    setOrigin('搜材任务');
    setSearchNote('');
    setSearching(false);
  }
  const jobs = useDiscoveryJob(canIntake && variant === 'b', workspace, materialPath, (job, initial) => {
    if (initial && !queryEdited.current) loadJob(job);
    else if (attachedJob.current?.job_id === job.job_id && !queryEdited.current) {
      attachedJob.current = job;
      setResults(job.items);
    }
  });
  const editBrief = (value: string) => {
    attachedJob.current = null;
    queryEdited.current = true;
    setBrief(value);
  };
  const [addingJob, setAddingJob] = useState(false);
  async function addJobResults() {
    if (!jobs.job || engine.hasDraft || addingJob) return;
    setAddingJob(true);
    try {
      const res = await request<{ addedIds: string[] }>(workspace, materialPath + '/discover/jobs/' + jobs.job.job_id + '/pool', 'POST');
      if (res.addedIds.length) await engine.load();
      engine.setNotice(res.addedIds.length ? `已加入 ${res.addedIds.length} 个候选材料` : '没有可新增且身份、出处齐全的候选材料。');
    } catch (err) { setSearchError(String(err)); }
    finally { setAddingJob(false); }
  }
  const presets = BRIEF_PRESETS_BY_SURFACE[surface];
  const isUrlBrief = /^https?:\/\//i.test(brief.trim());

  const changeSurface = (next: MaterialSurface) => {
    attachedJob.current = null; queryEdited.current = true;
    if (!BRIEF_PRESETS_BY_SURFACE[next].includes(brief) &&
        Object.values(BRIEF_PRESETS_BY_SURFACE).some(items => items.includes(brief))) {
      setBrief('');
    }
    setFireFilter('all');
    setSlipFilter('all');
    setNrcFilter('all');
    setSupplierFilter('all');
    setPriceCap('all');
    setSourceFilter('all');
    setBatchSession(null);
    epdOverlayRef.current = null;
    engine.setRightTab(next);
  };

  useEffect(() => {
    let active = true;
    request<KnowledgeBaseStats>(workspace, materialPath + '/knowledge/stats', 'GET')
      .then((res) => {
        if (active) setKbStats(res);
      })
      .catch(() => { /* optional telemetry */ });
    return () => { active = false; };
  }, [workspace, materialPath, reloadTick]);

  const buildRefEndpoint = (drawer: 'gov' | 'cc0', offset = 0) => {
    const qParam = isUrlBrief ? '' : brief.trim();
    if (drawer === 'gov') {
      const surfParam = govScope === 'all' ? '' : `surface=${govScope === 'general' ? 'general' : surface}&`;
      return `${materialPath}/gov-info-prices?${surfParam}q=${encodeURIComponent(qParam)}&limit=50&offset=${offset}`;
    }
    return `${materialPath}/free-textures?surface=${surface}&q=${encodeURIComponent(qParam)}&limit=36&offset=${offset}`;
  };

  useEffect(() => {
    refReqGenRef.current += 1;
    const reqGen = refReqGenRef.current;
    if (refDrawer === 'none') {
      setRefMoreLoading(false);
      return;
    }
    let active = true;
    setRefLoading(true);
    setRefMoreLoading(false);
    setRefError('');
    const endpoint = buildRefEndpoint(refDrawer, 0);
    request<{ items: GovInfoPriceItem[] | FreeTextureItem[]; total?: number; hasMore?: boolean }>(workspace, endpoint, 'GET')
      .then((res) => {
        if (!active || reqGen !== refReqGenRef.current) return;
        if (refDrawer === 'gov') {
          setGovItems(res.items as GovInfoPriceItem[]);
          setGovTotal(res.total ?? res.items.length);
          setGovHasMore(Boolean(res.hasMore));
        } else {
          setCc0Items(res.items as FreeTextureItem[]);
          setCc0Total(res.total ?? res.items.length);
          setCc0HasMore(Boolean(res.hasMore));
        }
      })
      .catch((err) => {
        if (!active || reqGen !== refReqGenRef.current) return;
        setRefError(err instanceof Error ? err.message : '数据加载失败，请确认本地服务正常。');
        if (refDrawer === 'gov') { setGovItems([]); setGovTotal(0); setGovHasMore(false); }
        else { setCc0Items([]); setCc0Total(0); setCc0HasMore(false); }
      })
      .finally(() => {
        if (active && reqGen === refReqGenRef.current) setRefLoading(false);
      });
    return () => { active = false; };
  }, [refDrawer, govScope, surface, brief, isUrlBrief, workspace, materialPath]);

  const loadMoreRef = () => {
    if (refDrawer === 'none' || refMoreLoading) return;
    const reqGen = refReqGenRef.current;
    const targetDrawer = refDrawer;
    const nextOffset = targetDrawer === 'gov' ? govItems.length : cc0Items.length;
    setRefMoreLoading(true);
    request<{ items: GovInfoPriceItem[] | FreeTextureItem[]; total?: number; hasMore?: boolean }>(
      workspace,
      buildRefEndpoint(targetDrawer, nextOffset),
      'GET',
    )
      .then((res) => {
        if (reqGen !== refReqGenRef.current) return;
        if (targetDrawer === 'gov') {
          setGovItems((prev) => [...prev, ...(res.items as GovInfoPriceItem[])]);
          setGovTotal(res.total ?? nextOffset + res.items.length);
          setGovHasMore(Boolean(res.hasMore));
        } else {
          setCc0Items((prev) => [...prev, ...(res.items as FreeTextureItem[])]);
          setCc0Total(res.total ?? nextOffset + res.items.length);
          setCc0HasMore(Boolean(res.hasMore));
        }
      })
      .catch((err) => {
        if (reqGen !== refReqGenRef.current) return;
        setRefError(err instanceof Error ? err.message : '加载下一页失败，请重试。');
      })
      .finally(() => {
        if (reqGen === refReqGenRef.current) setRefMoreLoading(false);
      });
  };

  // L1: Millisecond-class local discovery (aliases + persisted manufacturer cache + cross-surface detection)
  useEffect(() => {
    liveCtrlRef.current?.abort();
    epdCtrlRef.current?.abort();
    setLiveSearching(false);
    setEpdSearching(false);
    const controller = new AbortController();
    setSearchError('');
    setSearchNote('');
    if (/^https?:\/\//i.test(brief.trim())) {
      if (!canIntake) setSearchError(guestUnavailable.serverMaterialIntake);
      setSearching(false);
      setDetectedBrand(null);
      setCrossHits([]);
      return () => controller.abort();
    }
    setSearching(true);
    const timer = setTimeout(async () => {
      try {
        const res = await request<DiscoverResponse>(
          workspace,
          materialPath + '/discover',
          'POST',
          { brief, surface, limit: 100, local_only: true },
          { signal: controller.signal },
        );
        if (!controller.signal.aborted) {
          if (attachedJob.current?.intent.brief === brief && attachedJob.current.intent.surface === surface) {
            if (res.teamIds) setTeamIdSet(new Set(res.teamIds));
            return;
          }
          const overlay = epdOverlayRef.current;
          const qNorm = brief.trim();
          if (overlay && overlay.query === qNorm && overlay.surface === surface && overlay.items.length > 0) {
            const ovIds = new Set(overlay.items.map((i) => i.id));
            setResults([...overlay.items, ...res.items.filter((i) => !ovIds.has(i.id))]);
          } else {
            setResults(res.items);
          }
          setOrigin(res.source);
          setSearchNote(res.note ?? '');
          setDetectedBrand(res.detectedBrand ?? null);
          setCrossHits(res.crossSurfaceHits ?? []);
          setIntentChips(res.parsedIntent?.chips ?? []);
          setLiveMeta(res.liveMeta ?? null);
          if (res.teamIds) setTeamIdSet(new Set(res.teamIds));
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          setResults([]);
          setSearchError(String(e));
        }
      } finally {
        if (!controller.signal.aborted) setSearching(false);
      }
    }, brief.trim() && !presets.includes(brief) ? 200 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [brief, surface, workspace, materialPath, presets, reloadTick, canIntake]);

  // L2b: Live zero-auth ÖKOBAUDAT EN 15804 EPD search
  const runOpenEpdSearch = useCallback(async () => {
    const q = brief.trim();
    if (!q || isUrlBrief) return;
    epdCtrlRef.current?.abort();
    const controller = new AbortController();
    epdCtrlRef.current = controller;
    setEpdSearching(true);
    setSearchError('');
    try {
      const res = await request<{ items: NovaCard[]; source: string; count: number; translatedQuery: string | null }>(
        workspace,
        `${materialPath}/open-epd/search?q=${encodeURIComponent(q)}&surface=${surface}&limit=6`,
        'GET',
        undefined,
        { signal: controller.signal, timeoutMs: 25000 },
      );
      if (controller.signal.aborted) return;
      const searchLabel = res.translatedQuery ? `「${q} → ${res.translatedQuery}」` : `「${q}」`;
      if (res.items.length > 0) {
        epdOverlayRef.current = { query: q, surface, items: res.items };
        setResults((prev) => {
          const freshIds = new Set(res.items.map((i) => i.id));
          return [...res.items, ...prev.filter((i) => !freshIds.has(i.id))];
        });
        setOrigin(res.source);
        setSourceFilter('open_epd');
        engine.setNotice(`已从 4 节点开放 EPD（ÖKOBAUDAT·Environdec·IBU·EPD Norway）检索 ${searchLabel}，找到 ${res.items.length} 条面材`);
      } else {
        engine.setNotice(`4 节点开放 EPD 暂未命中 ${searchLabel}，可尝试英文关键词（如 ceramic / tile / gypsum / parquet / acoustic）。`);
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        setSearchError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (!controller.signal.aborted) setEpdSearching(false);
    }
  }, [brief, isUrlBrief, workspace, materialPath, surface, engine]);

  const handleBatchFiles = useCallback(async (files: FileList | File[], dryRun = true, forcedSurface?: MaterialSurface) => {
    if (!engine.capabilities.serverMaterialIntake) return setSearchError(guestUnavailable.serverMaterialIntake);
    const list = Array.from(files);
    if (!list.length) return;
    const reqId = ++batchSeqRef.current;
    const effectiveSurface = forcedSurface ?? surface;
    setBatchOpen(true);
    setIntakeOpen(false);
    if (dryRun) {
      setBatchSession(null);
    }
    setBatchBusy(true);
    setBatchError('');
    try {
      const useLlmPdf = pdfParseMode === 'llm';
      if (useLlmPdf && (list.length !== 1 || !/\.pdf$/i.test(list[0].name))) {
        setBatchError('AI 深度引文解析一次仅支持单个 PDF 文件；报价表或多文件请切换回「标准本地解析」。');
        return;
      }
      const form = new FormData();
      let endpoint = materialPath + '/import-batch';
      let timeoutMs = 30000;
      if (useLlmPdf) {
        endpoint = materialPath + '/import-pdf-llm';
        timeoutMs = 90000;
        form.append('file', list[0]);
        form.append('surface', effectiveSurface);
        form.append('doc_kind', pdfLlmDocKind);
        if (pdfLlmPages.trim()) form.append('pages', pdfLlmPages.trim());
        if (dryRun) form.append('review', 'true');
        form.append('dry_run', dryRun ? 'true' : 'false');
      } else {
        for (const f of list) form.append('files', f);
        form.append('surface', effectiveSurface);
        if (dryRun && list.some(f => /\.pdf$/i.test(f.name))) form.append('review', 'true');
        form.append('dry_run', dryRun ? 'true' : 'false');
      }
      const res = await request<BatchImportResponse>(
        workspace,
        endpoint,
        'POST',
        form,
        { timeoutMs },
      );
      if (reqId !== batchSeqRef.current) return;
      if (dryRun) {
        setBatchSession({ id: reqId, files: list, surface: effectiveSurface, preview: res });
      } else {
        const saved = res.summary.saved;
        setBatchSession(null);
        setBatchOpen(false);
        setSourceFilter('team_private');
        setReloadTick((n) => n + 1);
        engine.setNotice(
          saved
            ? `已导入团队私有库：新增 ${saved.added} 条、更新 ${saved.updated} 条（共 ${saved.total} 条）`
            : `已导入 ${res.summary.parsedCount} 条团队材料`,
        );
      }
    } catch (e) {
      if (reqId === batchSeqRef.current) {
        setBatchError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (reqId === batchSeqRef.current) setBatchBusy(false);
    }
  }, [surface, workspace, materialPath, engine, pdfParseMode, pdfLlmDocKind, pdfLlmPages]);

  const deleteTeamCard = useCallback(async (card: NovaCard) => {
    if (!window.confirm(`确认从当前工作区的团队私有库中删除「${card.name}」？`)) return;
    try {
      await request<{ ok: boolean }>(workspace, `${materialPath}/team/${encodeURIComponent(card.id)}`, 'DELETE');
      setResults((prev) => prev.filter((item) => item.id !== card.id));
      setReloadTick((n) => n + 1);
      engine.setNotice(`已从团队私有库删除「${card.name}」`);
    } catch (e) {
      setSearchError(e instanceof Error ? e.message : String(e));
    }
  }, [workspace, materialPath, engine]);

  // L2: Explicit official-site manufacturer search OR direct URL / PDF brochure ingestion
  const runLiveSearch = useCallback(async (refresh = false) => {
    if (!engine.capabilities.serverMaterialIntake) return setSearchError(guestUnavailable.serverMaterialIntake);
    const q = brief.trim();
    if (!q) return;
    liveCtrlRef.current?.abort();
    const controller = new AbortController();
    liveCtrlRef.current = controller;
    setLiveSearching(true);
    setSearchError('');
    try {
      if (/^https?:\/\//i.test(q)) {
        const res = await request<{
          items: NovaCard[];
          material: NovaCard;
          meta: { ok: boolean; url: string; isPdf: boolean; provider: string; verbatimUpgraded?: string[]; checkedAt?: string };
        }>(
          workspace,
          materialPath + '/import-url',
          'POST',
          { url: q, surface },
          { signal: controller.signal, timeoutMs: 45000 },
        );
        if (!controller.signal.aborted && res.material) {
          setResults((prev) => [res.material, ...prev.filter((item) => item.id !== res.material.id)]);
          setOrigin(res.meta.isPdf ? 'PDF 原文抽取' : '网页原文抽取');
          setLiveMeta({
            available: true,
            providers: [res.meta.provider],
            triggered: true,
            cacheHit: false,
            provider: res.meta.isPdf ? 'PDF' : 'URL',
            searchQueries: [res.meta.url],
            checkedAt: res.meta.checkedAt ?? null,
            addedCount: 1,
            verifiedUrlCount: 1,
            droppedUrlCount: 0,
            error: null,
          });
          const upg = res.meta.verbatimUpgraded?.length ? `（原文核验：${res.meta.verbatimUpgraded.join('、')}）` : '';
          engine.setNotice(`已解析「${res.material.name}」${upg}`);
        }
        return;
      }
      if (variant === 'b') {
        queryEdited.current = false;
        void jobs.follow({ brief: q, surface, limit: 36, live: true, hunt_prices: false, auto_add: autoAddLive, refresh });
        return;
      }
      const res = await request<DiscoverResponse>(
        workspace,
        materialPath + '/discover',
        'POST',
        { brief: q, surface, limit: 36, live: true, hunt_prices: false, refresh },
        { signal: controller.signal, timeoutMs: 55000 },
      );
      if (!controller.signal.aborted) {
        setResults(res.items);
        setOrigin(res.source);
        setSearchNote(res.note ?? '');
        setDetectedBrand(res.detectedBrand ?? null);
        setCrossHits(res.crossSurfaceHits ?? []);
        setIntentChips(res.parsedIntent?.chips ?? []);
        setLiveMeta(res.liveMeta ?? null);
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        setSearchError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (!controller.signal.aborted) setLiveSearching(false);
    }
  }, [brief, surface, workspace, materialPath, engine, jobs.follow, variant, autoAddLive]);

  useEffect(() => () => {
    liveCtrlRef.current?.abort();
    epdCtrlRef.current?.abort();
  }, []);

  const supplierOptions = useMemo(() => {
    const set = new Set<string>();
    for (const c of results) {
      const b = (c.brand || '未标注供应商').trim();
      if (b) set.add(b);
    }
    return [...set].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }, [results]);

  const sourceCounts = useMemo(() => {
    const counts: Record<SourceFilterKey, number> = {
      all: results.length,
      team_private: 0,
      pdf_knowledge: 0,
      open_epd: 0,
      official_catalog: 0,
      study_mock: 0,
    };
    for (const c of results) {
      if (c.sourceKind === 'team_private' || c.sourceKind === 'intake') counts.team_private += 1;
      else if (c.sourceKind === 'pdf_knowledge') counts.pdf_knowledge += 1;
      else if (c.sourceKind === 'open_epd') counts.open_epd += 1;
      else if (c.sourceKind === 'official_catalog' || c.sourceKind === 'web_manufacturer') counts.official_catalog += 1;
      else counts.study_mock += 1;
    }
    return counts;
  }, [results]);

  const filteredResults = useMemo(() => {
    const slipRank: Record<string, number> = { R9: 9, R10: 10, R11: 11, R12: 12 };
    return results.filter((c) => {
      if (sourceFilter !== 'all') {
        if (sourceFilter === 'team_private' && c.sourceKind !== 'team_private' && c.sourceKind !== 'intake') return false;
        if (sourceFilter === 'pdf_knowledge' && c.sourceKind !== 'pdf_knowledge') return false;
        if (sourceFilter === 'open_epd' && c.sourceKind !== 'open_epd') return false;
        if (sourceFilter === 'official_catalog' && c.sourceKind !== 'official_catalog' && c.sourceKind !== 'web_manufacturer') return false;
        if (sourceFilter === 'study_mock' && c.sourceKind !== 'study_mock' && c.sourceKind !== 'wall_library' && c.sourceKind !== 'study_frozen') return false;
      }
      if (fireFilter !== 'all') {
        const fc = (c.fireClass || '').toUpperCase();
        const fr = (c.fireRating || '').toUpperCase();
        const isA = fc === 'A' || /\bA1?FL\b|^A\s*级/.test(fr);
        const isB1 = fc === 'B1' || /\bB1\b/.test(fr);
        if (fireFilter === 'A' && !isA) return false;
        if (fireFilter === 'B1' && !(isA || isB1)) return false;
      }
      if (surface === 'floor' && slipFilter !== 'all') {
        const grade = (c.slipGrade || '').toUpperCase();
        if (!(grade in slipRank) || slipRank[grade] < slipRank[slipFilter]) return false;
      }
      if (surface === 'ceiling' && nrcFilter !== 'all') {
        const nVal = c.nrc != null ? Number(c.nrc) : NaN;
        if (!Number.isFinite(nVal) || nVal < Number(nrcFilter)) return false;
      }
      if (supplierFilter !== 'all') {
        const b = (c.brand || '未标注供应商').trim();
        if (b !== supplierFilter) return false;
      }
      if (priceCap === 'priced') {
        const pa = c.priceAnchor ?? fallbackAnchorFor(c);
        const hasEvidence = c.unitPrice != null || !['category_baseline', 'surface_reserve'].includes(pa.anchorTier);
        if (!hasEvidence) return false;
      }
      if (priceCap !== 'all' && priceCap !== 'priced') {
        const pa = c.priceAnchor ?? fallbackAnchorFor(c);
        const cal = resolveCalibratedAnchor(pa, engine.regionFactor, engine.costLens);
        const effPrice =
          c.unitPrice != null
            ? engine.costLens === 'installed_ref' && pa.scope !== 'installed'
              ? Math.round((c.unitPrice + (pa.installAddonM2 || 0) * engine.regionFactor) * 10) / 10
              : c.unitPrice
            : (cal?.anchorM2 ?? null);
        if (effPrice == null || effPrice > Number(priceCap)) return false;
      }
      return true;
    });
  }, [results, sourceFilter, fireFilter, slipFilter, nrcFilter, supplierFilter, priceCap, surface, engine.regionFactor, engine.costLens]);

  const groupedSections = useMemo(() => {
    const map = new Map<string, NovaCard[]>();
    for (const c of filteredResults) {
      const key = normalizeMaterialCategory(c);
      const list = map.get(key) ?? [];
      list.push(c);
      map.set(key, list);
    }
    return [...map.entries()].map(([title, items]) => ({ title, items }));
  }, [filteredResults]);

  const hasActiveFilters =
    sourceFilter !== 'all' || fireFilter !== 'all' || slipFilter !== 'all' || nrcFilter !== 'all' || supplierFilter !== 'all' || priceCap !== 'all';

  const resetFilters = () => {
    setSourceFilter('all');
    setFireFilter('all');
    setSlipFilter('all');
    setNrcFilter('all');
    setSupplierFilter('all');
    setPriceCap('all');
  };

  useEffect(() => {
    setDraft(null);
    setIntakeLoading(false);
    setIntakeError('');
    return () => uploadRef.current?.abort();
  }, [workspace, materialPath]);

  const handleFile = useCallback(async (file: File) => {
    if (!canIntake) return setSearchError(guestUnavailable.serverMaterialIntake);
    uploadRef.current?.abort();
    const controller = new AbortController();
    uploadRef.current = controller;
    setIntakeOpen(true);
    setIntakeLoading(true);
    setIntakeError('');
    setDraft(null);
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('surface', surface);
      const c = await request<NovaCard>(workspace, materialPath + '/intake', 'POST', form, {signal: controller.signal});
      if (controller.signal.aborted) return;
      setDraft(c);
      setDraftSurface(c.domain);
      setPrice(c.unitPrice == null ? '' : String(c.unitPrice));
      setPack(c.packSizeM2 == null ? '' : String(c.packSizeM2));
    } catch (e) {
      if (!controller.signal.aborted) setIntakeError(String(e));
    } finally {
      if (!controller.signal.aborted) setIntakeLoading(false);
    }
  }, [workspace, materialPath, surface, canIntake]);

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const file = Array.from(e.clipboardData?.files ?? []).find(f => f.type.startsWith('image/'));
      if (file) void handleFile(file);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [handleFile]);

  const commitDraft = async () => {
    if (!draft) return;
    const ok = await engine.commitMaterials([draft], {
      compare: true,
      review: { name: draft.name, spec: draft.spec, surface: draftSurface,
        pack_size: pack.trim() || null, unit_price: price.trim() || null },
    });
    if (ok) {
      setDraft(null);
      setIntakeOpen(false);
    }
  };

  const enrichCard = useCallback(async (card: NovaCard) => {
    if (enrichingId) return;
    setEnrichingId(card.id);
    setSearchError('');
    try {
      const res = await engine.enrichMaterial(card);
      setResults(prev => prev.map(item => item.id === card.id ? { ...item, ...res.card } : item));
      if (res.meta.ok && res.meta.filled.length > 0) {
        engine.setNotice(`已为「${card.name}」联网补全：${res.meta.filled.join('、')}`);
      } else if (res.meta.error) {
        setSearchError(res.meta.error);
      } else {
        engine.setNotice(`「${card.name}」暂未检索到更多可核验公开参数。`);
      }
    } catch (e) {
      setSearchError(e instanceof Error ? e.message : String(e));
    } finally {
      setEnrichingId(null);
    }
  }, [enrichingId, engine]);

  const poolIds = useMemo(() => new Set(engine.pool.map((p) => p.id)), [engine.pool]);
  const zoneName = engine.zone?.name.split(' · ')[0] ?? '当前区域';
  const liveEnrichReady = canIntake && kbStats?.providers?.freeZeroKeyMode === false;

  useEffect(() => {
    if (!importMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (importMenuRef.current && !importMenuRef.current.contains(e.target as Node)) {
        setImportMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setImportMenuOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [importMenuOpen]);

  const huntCardPrices = useCallback(async (card: NovaCard) => {
    if (variant === 'b') {
      queryEdited.current = false;
      void jobs.follow({ brief: card.name, surface: card.domain, live: true, hunt_prices: true, price_material_id: card.id });
      return;
    }
    if (huntingPriceId) return;
    setHuntingPriceId(card.id);
    setSearchError('');
    try {
      const res = await request<{ material: NovaCard; addedCount: number; quotes: unknown[]; meta: { provider?: string | null; error?: string | null } }>(
        workspace,
        `${materialPath}/${encodeURIComponent(card.id)}/hunt-prices`,
        'POST',
        undefined,
        { timeoutMs: 50000 },
      );
      setResults((prev) => prev.map((item) => (item.id === card.id ? { ...item, ...res.material } : item)));
      if (res.quotes?.length > 0) {
        engine.setNotice(`已为「${card.name}」检索到 ${res.quotes.length} 条可核验价格证据并更新价格锚点`);
      } else if (res.meta?.error) {
        setSearchError(res.meta.error);
      } else {
        engine.setNotice(`「${card.name}」暂未在免登录公开渠道检出新增单价行，已保留当前基准锚点`);
      }
    } catch (e) {
      setSearchError(e instanceof Error ? e.message : String(e));
    } finally {
      setHuntingPriceId(null);
    }
  }, [huntingPriceId, workspace, materialPath, engine, jobs.follow, variant]);

  const findCardSubstitutes = useCallback(async (card: NovaCard) => {
    const baseAnchor = resolveCalibratedAnchor(card.priceAnchor ?? fallbackAnchorFor(card), engine.regionFactor, engine.costLens)?.anchorM2 ?? 0;
    setSubSession({ loading: true, target: card, targetNormM2: baseAnchor, items: [], error: '' });
    try {
      const res = await request<SubstitutesResponse>(
        workspace,
        `${materialPath}/substitutes`,
        'POST',
        { material_id: card.id, surface: card.domain, max_ratio: 0.85, limit: 6 },
      );
      setSubSession({
        loading: false,
        target: res.target,
        targetNormM2: res.targetNormM2,
        items: res.items,
        error: '',
      });
    } catch (e) {
      setSubSession((prev) =>
        prev ? { ...prev, loading: false, error: e instanceof Error ? e.message : String(e) } : null,
      );
    }
  }, [workspace, materialPath, engine.regionFactor, engine.costLens]);

  const libActions = useMemo(
    () => ({
      zoneName,
      poolIds,
      teamIds: teamIdSet,
      canApplyZone: Boolean(engine.selectedId),
      disabled: engine.editLocked || engine.budgetDirty,
      editBlocked: engine.hasDraft,
      enrichingId,
      huntingPriceId,
      regionFactor: engine.regionFactor,
      costLens: engine.costLens,
      onEnrich: liveEnrichReady ? (card: NovaCard) => void enrichCard(card) : undefined,
      onHuntPrices: liveEnrichReady ? (card: NovaCard) => void huntCardPrices(card) : undefined,
      onFindSubstitutes: (card: NovaCard) => void findCardSubstitutes(card),
      onDeleteTeam: canIntake ? (card: NovaCard) => void deleteTeamCard(card) : undefined,
      onEdit: (card: NovaCard) => setEditing(card),
      onAdd: async (card: NovaCard) => {
        setSearchError('');
        const added = await engine.commitMaterials([card]);
        if (!added) setSearchError('入池失败，请检查研究版本或保存当前修改后重试。');
        return added;
      },
      onApply: async (card: NovaCard) => {
        setSearchError('');
        const applied = await engine.commitMaterials([card], { apply: true, compare: true });
        if (!applied) setSearchError('未确认材料应用，请核对分区和试算版本。');
        return applied;
      },
      categoryOf: normalizeMaterialCategory,
      provOf: provBadge,
    }),
    [engine, variant, canIntake, poolIds, teamIdSet, zoneName, enrichingId, huntingPriceId, enrichCard, huntCardPrices, findCardSubstitutes, deleteTeamCard, liveEnrichReady],
  );

  return (
    <div
      className={`ed-subview ed-discover-view rn-lib-shell is-${variant} ${intakeOpen ? 'has-intake' : ''}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          if (canIntake) setDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragOver(false);
      }}
      onDrop={(e) => {
        const dropped = Array.from(e.dataTransfer.files ?? []);
        if (!dropped.length) return;
        e.preventDefault();
        setDragOver(false);
        if (!canIntake) return setSearchError(guestUnavailable.serverMaterialIntake);
        const batchable = dropped.filter((f) => /\.(?:xlsx|csv|tsv|pdf)$/i.test(f.name));
        if (batchable.length > 0) {
          void handleBatchFiles(batchable, true);
          return;
        }
        const img = dropped.find((f) => f.type.startsWith('image/'));
        if (img) void handleFile(img);
      }}
    >
      <div className="rn-lib-main">
        {evidencePanel}
        {variant === 'b' && <DiscoveryJobBar job={jobs.job} error={jobs.error} busy={jobs.starting}
          load={() => jobs.job && loadJob(jobs.job)} reload={() => void jobs.follow()}
          retry={() => { queryEdited.current = false; if (jobs.job) void jobs.follow(undefined, jobs.job.job_id); }}
          canAdd={!addingJob && !engine.editLocked && !engine.hasDraft && !!jobs.job?.items.some(c => !engine.pool.some(p => p.id === c.id))}
          add={() => void addJobResults()} />}
        {/* Simplified Single-Row Material Library Top Bar */}
        <div className="rn-lib-topbar">
          <div className="rn-lib-left">
            <div className="rn-lib-seg" role="group" aria-label="选材部位">
              {(['floor', 'wall', 'ceiling'] as const).map((s) => (
                <button
                  key={s}
                  type="button"
                  className={`rn-lib-seg-btn ${surface === s ? 'is-on' : ''}`}
                  onClick={() => changeSurface(s)}
                >
                  {SURFACE_NAMES[s]}
                </button>
              ))}
            </div>

            <div className={`rn-lib-search ${liveSearching ? 'is-live-busy' : ''}`}>
              <Search size={13} aria-hidden="true" />
              <input
                value={brief}
                onChange={(e) => editBrief(e.target.value)}
                onKeyDown={(e) => {
                  if (canIntake && e.key === 'Enter' && brief.trim() && !liveSearching) {
                    e.preventDefault();
                    void runLiveSearch(false);
                  }
                }}
                placeholder={
                  !canIntake ? '搜索离线材料、场景、品牌…' : variant === 'b'
                    ? '搜索材质、场景、品牌，或粘贴官网 / PDF 链接…'
                    : '输入设计场景（如：餐饮后厨防滑 / 展厅微水泥）、品牌或粘贴官网/PDF链接…'
                }
                id="rn-lib-brief-input"
                name="library_brief"
                aria-label={canIntake ? '检索材料、空间场景、厂家或粘贴官网链接' : '检索离线材料、空间场景、厂家'}
              />
              {brief && (
                <button type="button" className="rn-lib-clear" aria-label="清空搜索" onClick={() => editBrief('')}>
                  <X size={11} />
                </button>
              )}
              {canIntake && brief.trim() ? (
                <>
                  <button
                    type="button"
                    className={`rn-lib-live-btn ${liveSearching ? 'is-busy' : ''}`}
                    disabled={liveSearching || jobs.starting || (variant !== 'b' && !isUrlBrief && liveMeta?.available === false)}
                    title={
                      isUrlBrief
                        ? '直接抓取并抽取该网页 / PDF 技术手册的真实材料规格'
                        : liveMeta?.available === false
                          ? '未配置 GEMINI_API_KEY / OPENAI_API_KEY'
                          : detectedBrand
                            ? `单次调用检索 ${detectedBrand.name} 官网规格书（不自动额外寻价）`
                            : '单次调用检索厂家官网规格书（需全网寻价请点击单卡“全网寻价”）'
                    }
                    onClick={() => void runLiveSearch(false)}
                  >
                    <Globe size={11} />
                    <span>{liveSearching ? (isUrlBrief ? '解析中…' : '搜官网中…') : (isUrlBrief ? '解析链接' : '搜官网')}</span>
                  </button>
                  {!isUrlBrief && (
                    <button
                      type="button"
                      className={`rn-lib-epd-btn ${epdSearching ? 'is-busy' : ''}`}
                      disabled={epdSearching}
                      title="实时联合直查 4 大开放 EN 15804 EPD 数据库（ÖKOBAUDAT / Environdec / IBU / EPD Norway，0费用免鉴权）"
                      onClick={() => void runOpenEpdSearch()}
                    >
                      <Leaf size={11} />
                      <span>{epdSearching ? '查 EPD…' : '查 EPD'}</span>
                    </button>
                  )}
                </>
              ) : (
                <span className="code-mono rn-lib-count">
                  {filteredResults.length}/{results.length}
                </span>
              )}
            </div>
            {canIntake && variant === 'b' && brief.trim() && !isUrlBrief && (
              <label
                className="code-mono"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: 'var(--ed-muted)', cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0 }}
                title="开启后，联网搜到的合格真实材料将自动加入当前研究候选池"
              >
                <input
                  type="checkbox"
                  checked={autoAddLive}
                  onChange={(e) => setAutoAddLive(e.target.checked)}
                />
                自动入池
              </label>
            )}
          </div>

          {/* 3 Distinct Gallery View Modes */}
          {sizeControl ?? <div className="rn-lib-seg rn-lib-modes" role="tablist" aria-label="材料库视图模式">
            {(
              [
                ['carousel3d', '立体漫游', GalleryHorizontalEnd],
                ['overview', '极简总览', LayoutList],
                ['gallery', '大图展陈', ImageIcon],
              ] as const
            ).map(([mode, label, Icon]) => (
              <button
                key={mode}
                type="button"
                role="tab"
                aria-selected={viewMode === mode}
                className={`rn-lib-seg-btn ${viewMode === mode ? 'is-on' : ''}`}
                onClick={() => setViewMode(mode)}
              >
                <Icon size={12} />
                <span>{label}</span>
              </button>
            ))}
          </div>}

          <div className="rn-lib-right">
            <button
              type="button"
              className={`ed-act-btn ${filtersOpen || hasActiveFilters ? 'is-on' : ''}`}
              aria-expanded={filtersOpen}
              onClick={() => setFiltersOpen((v) => !v)}
            >
              <SlidersHorizontal size={12} />
              <span>筛选</span>
              {hasActiveFilters && <span className="rn-filter-dot" aria-hidden="true" />}
            </button>

            <div ref={importMenuRef} className="rn-lib-import-menu">
              <button
                type="button"
                className={`ed-act-btn ${batchOpen || intakeOpen || importMenuOpen ? 'is-on' : ''}`}
                aria-disabled={!canIntake}
                aria-expanded={canIntake && importMenuOpen}
                aria-haspopup={canIntake ? 'menu' : undefined}
                title={canIntake ? '批量导入报价表/PDF 或上传样板识图入库' : guestUnavailable.serverMaterialIntake}
                onClick={() => canIntake ? setImportMenuOpen(v => !v) : setSearchError(guestUnavailable.serverMaterialIntake)}
              >
                <Upload size={12} />
                <span>导入</span>
                <ChevronDown size={11} className={importMenuOpen ? 'is-rot' : ''} aria-hidden="true" />
              </button>
              {canIntake && importMenuOpen && (
                <div className="rn-lib-import-pop" role="menu" aria-label="材料导入方式">
                  <button
                    type="button"
                    role="menuitem"
                    className={`rn-lib-import-item ${batchOpen ? 'is-on' : ''}`}
                    onClick={() => {
                      setBatchOpen((v) => !v);
                      setIntakeOpen(false);
                      setImportMenuOpen(false);
                    }}
                  >
                    <FileSpreadsheet size={13} />
                    <span>
                      <strong>批量导入</strong>
                      <small>Excel / CSV 报价表与供应商 PDF</small>
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className={`rn-lib-import-item ${intakeOpen ? 'is-on' : ''}`}
                    onClick={() => {
                      setIntakeOpen((v) => !v);
                      setBatchOpen(false);
                      setImportMenuOpen(false);
                    }}
                  >
                    <Upload size={13} />
                    <span>
                      <strong>识图入库</strong>
                      <small>拍照/截图识别小样规格入池</small>
                    </span>
                  </button>
                  {(() => {
                    const existingSkus = new Set(engine.allCards.map((c) => c.sku).filter(Boolean));
                    const missingCount = SPATIAL_SPECIMEN_PACK.filter((s) => !existingSkus.has(s.sku)).length;
                    if (!missingCount) return null;
                    return (
                      <button
                        type="button"
                        role="menuitem"
                        className="rn-lib-import-item"
                        disabled={engine.editLocked || engine.budgetDirty}
                        onClick={async () => {
                          setImportMenuOpen(false);
                          if (await engine.seedSpecimenPack()) {
                            setReloadTick((n) => n + 1);
                          }
                        }}
                      >
                        <Layers size={13} />
                        <span>
                          <strong>载入 12 款空间样板</strong>
                          <small>地面 / 墙面 / 吊顶试算参考样板（尚缺 {missingCount} 款）</small>
                        </span>
                      </button>
                    );
                  })()}
                </div>
              )}
            </div>

            {(() => {
              // Strictly use user's explicitly pinned comparison candidates; NEVER overwrite or auto-slice pool[:3].
              const explicitPinnedPicks = engine.compareCandidates.filter(
                (c) => c.domain === surface && c.id !== engine.compareCurrent?.id,
              );
              return (
                <button
                  type="button"
                  className="ed-act-btn is-primary"
                  disabled={!explicitPinnedPicks.length || searching || engine.editLocked || engine.budgetDirty}
                  title={
                    explicitPinnedPicks.length
                      ? `进入已明确选定的 ${explicitPinnedPicks.length} 款${SURFACE_NAMES[surface]}候选横向比选`
                      : '请先明确勾选/固定 1–3 款比选候选材料'
                  }
                  onClick={() => {
                    engine.setRightTab(surface);
                    engine.setCompareScope('micro');
                    engine.setTab('compare');
                  }}
                >
                  <Sparkles size={12} />
                  <span>{explicitPinnedPicks.length ? `去对比 (${explicitPinnedPicks.length})` : '先选候选对比'}</span>
                </button>
              );
            })()}
          </div>
        </div>

        {/* Quiet Knowledge Source Filter Chips Bar */}
        <div className="rn-kb-strip" role="group" aria-label="按知识库来源筛选">
          <div className="rn-kb-chips">
            {(
              [
                ['all', '全部'],
                ['team_private', '团队私有库'],
                ['pdf_knowledge', '官方手册库'],
                ['open_epd', 'EPD 开放库'],
                ['official_catalog', '品牌目录'],
                ['study_mock', '内置示例'],
              ] as const
            ).map(([key, label]) => {
              const count = sourceCounts[key];
              if (variant === 'b' && key !== 'all' && count === 0 && sourceFilter !== key) return null;
              if (variant !== 'b' && key !== 'all' && key !== 'team_private' && count === 0) return null;
              return (
                <button
                  key={key}
                  type="button"
                  className={`rn-kb-chip code-mono ${sourceFilter === key ? 'is-on' : ''}`}
                  onClick={() => setSourceFilter(sourceFilter === key && key !== 'all' ? 'all' : key)}
                >
                  <span>{label}</span>
                  <em>{count}</em>
                </button>
              );
            })}
          </div>
          <div className="rn-kb-right">
            <button
              type="button"
              className={`rn-kb-ref-btn code-mono ${refDrawer === 'gov' ? 'is-on' : ''}`}
              disabled={!canIntake}
              aria-expanded={refDrawer === 'gov'}
              title="查看广州市建设工程造价管理站公开税前综合信息价（免付费官方 PDF 解析）"
              onClick={() => setRefDrawer((v) => (v === 'gov' ? 'none' : 'gov'))}
            >
              <span>广州信息价</span>
              {kbStats?.govInfoPrices && <em>{kbStats.govInfoPrices.total}</em>}
            </button>
            <span className="rn-kb-sep" aria-hidden="true">·</span>
            <button
              type="button"
              className={`rn-kb-ref-btn code-mono ${refDrawer === 'cc0' ? 'is-on' : ''}`}
              disabled={!canIntake}
              aria-expanded={refDrawer === 'cc0'}
              title="浏览 ambientCG CC0 1.0 免费可商用通用建筑 PBR 纹理参考"
              onClick={() => setRefDrawer((v) => (v === 'cc0' ? 'none' : 'cc0'))}
            >
              <span>CC0 纹理</span>
              {kbStats?.freeTextures && <em>{kbStats.freeTextures.total}</em>}
            </button>
            {kbStats && variant !== 'b' && (
              <>
                <span className="rn-kb-sep" aria-hidden="true">·</span>
                <span className="code-mono rn-muted-tag rn-kb-meta">
                  全库：官方手册 {kbStats.pdfKnowledge.total}
                  {kbStats.domesticOfficial ? ` · 国产官网 ${kbStats.domesticOfficial.total}` : ''}
                  {' · '}4节点 EPD {kbStats.openKnowledge.total}
                  {kbStats.teamPrivate && kbStats.teamPrivate.total > 0 ? ` · 团队私有 ${kbStats.teamPrivate.total}` : ''}
                </span>
              </>
            )}
          </div>
        </div>

        {/* Designer Scene Quick-Capsules + Parsed Intent Chips + Calibration Controls */}
        <div className="rn-scene-strip">
          <div className="rn-scene-capsules" role="group" aria-label="设计师场景灵感快选">
            <span className="code-mono rn-scene-label">场景快选</span>
            {DESIGNER_SCENE_CAPSULES[surface].map((cap) => {
              const active = brief.trim() === cap.query;
              return (
                <button
                  key={cap.label}
                  type="button"
                  className={`rn-scene-pill ${active ? 'is-on' : ''}`}
                  onClick={() => editBrief(active ? '' : cap.query)}
                >
                  {cap.label}
                </button>
              );
            })}
            {intentChips.map((chip, idx) => (
              <span key={`${chip.label}-${idx}`} className="rn-intent-badge code-mono" title={chip.detail}>
                {chip.label} · {chip.detail}
              </span>
            ))}
          </div>
          <AnchorCalibrationBar engine={engine} compact />
        </div>

        {/* Inline Value-Engineered Substitutes Drawer ("找同质感平替") */}
        {subSession && (
          <section className="rn-sub-drawer" aria-label="同质感降本平替推荐">
            <div className="rn-sub-head">
              <div className="rn-sub-title">
                <ArrowDownWideNarrow size={14} />
                <strong>同质感降本平替 · 对标「{subSession.target.name}」</strong>
                <span className="code-mono rn-muted-tag">
                  当前主材口径基准 ≈ ¥{subSession.targetNormM2}/m²
                </span>
              </div>
              <div className="rn-sub-head-acts">
                {subSession.items.length > 0 && (
                  <button
                    type="button"
                    className="ed-act-btn is-primary"
                    disabled={engine.editLocked || engine.budgetDirty}
                    onClick={async () => {
                      const batch = [subSession.target, ...subSession.items.slice(0, 2)];
                      const ok = await engine.commitMaterials(batch, { compare: true });
                      if (ok) {
                        engine.setRightTab(subSession.target.domain);
                        engine.setCompareScope('micro');
                        engine.setTab('compare');
                      }
                    }}
                  >
                    <span>连同原材一键送入 02 横向比选</span>
                    <ArrowRight size={12} />
                  </button>
                )}
                <button type="button" className="ed-mini-icon" aria-label="关闭平替面板" onClick={() => setSubSession(null)}>
                  <X size={13} />
                </button>
              </div>
            </div>
            {subSession.loading ? (
              <p className="code-mono rn-muted-tag">正在跨材种检索同质感、低预算替代方案…</p>
            ) : subSession.error ? (
              <p className="code-mono" style={{ color: 'var(--ed-bad)' }}>{subSession.error}</p>
            ) : subSession.items.length === 0 ? (
              <p className="code-mono rn-muted-tag">该材料已处于同质感价格下限区间，暂无更低价位同肌理备选。</p>
            ) : (
              <div className="rn-sub-grid">
                {subSession.items.map((cand) => {
                  const meta = cand.substituteMeta;
                  const badge = formatPriceBadge(cand, engine.regionFactor, engine.costLens);
                  const inPool = poolIds.has(cand.id);
                  const parityLabel =
                    meta?.safetyParity === 'kept'
                      ? '安全底线达标'
                      : meta?.safetyParity === 'downgrade'
                        ? '性能低于原款'
                        : '性能待封样核验';
                  return (
                    <div key={cand.id} className="rn-sub-card">
                      <div className="rn-sub-card-top">
                        <span className="rn-sub-swatch" style={{ backgroundColor: cand.color }} aria-hidden="true" />
                        <div className="rn-sub-card-info">
                          <strong title={cand.name}>{cand.name}</strong>
                          <small className="code-mono">{cand.brand || '公开参考'} · {cand.materialType} · {cand.spec}</small>
                        </div>
                        <div className="rn-sub-card-price code-mono">
                          <strong>{badge.main}</strong>
                          {meta && meta.savingPerM2 > 0 && (
                            <span className="rn-sub-save">省 ¥{Math.round(meta.savingPerM2)}/m² (-{meta.savingPct}%)</span>
                          )}
                        </div>
                      </div>
                      {meta && (
                        <div className="rn-sub-card-foot code-mono">
                          <span className={`rn-sub-parity is-${meta.safetyParity}`}>{parityLabel}</span>
                          <span className="rn-sub-note">{meta.tradeoffNote}</span>
                          {meta.scopeNote && <span className="rn-sub-scope">{meta.scopeNote}</span>}
                        </div>
                      )}
                      <div className="rn-sub-card-acts">
                        <button
                          type="button"
                          className="ed-act-btn"
                          disabled={inPool || engine.editLocked || engine.budgetDirty}
                          onClick={() => void engine.commitMaterials([cand])}
                        >
                          {inPool ? <Check size={11} /> : <Plus size={11} />}
                          <span>{inPool ? '已在比选池' : '加入比选池'}</span>
                        </button>
                        <button
                          type="button"
                          className="ed-act-btn is-primary"
                          disabled={!engine.selectedId || engine.editLocked || engine.budgetDirty}
                          onClick={() => void libActions.onApply(cand)}
                        >
                          应用至当前区
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {/* Free Municipal Info Price & CC0 Texture Reference Drawer */}
        {refDrawer === 'gov' && (
          <section className="rn-ref-drawer" aria-label="广州公开工程信息价参考">
            <div className="rn-section-head">
              <span className="code-mono rn-eyebrow">
                GOV INFO PRICES · 广州市造价站公开税前综合信息价（穗建造价〔2025〕131号 · 仅作品类基准，不含销项税）
              </span>
              <button type="button" className="ed-mini-icon" aria-label="收起信息价参考" onClick={() => setRefDrawer('none')}>
                <X size={13} />
              </button>
            </div>
            <div className="rn-gov-scope-bar code-mono" role="tablist" aria-label="广州信息价部位范围">
              <button type="button" className={`rn-scope-pill ${govScope === 'surface' ? 'is-active' : ''}`} onClick={() => setGovScope('surface')}>
                当前部位（{surface === 'floor' ? '地面' : surface === 'wall' ? '墙面' : '顶面'}）
              </button>
              <button type="button" className={`rn-scope-pill ${govScope === 'general' ? 'is-active' : ''}`} onClick={() => setGovScope('general')}>
                通用建筑玻璃 (59)
              </button>
              <button type="button" className={`rn-scope-pill ${govScope === 'all' ? 'is-active' : ''}`} onClick={() => setGovScope('all')}>
                全部品类 ({kbStats?.govInfoPrices?.total ?? 129})
              </button>
            </div>
            {refLoading ? (
              <p className="code-mono rn-muted-tag">加载广州公开信息价…</p>
            ) : refError ? (
              <p role="alert" className="code-mono" style={{ margin: 0, color: 'var(--ed-bad)', fontSize: 11.5 }}>{refError}</p>
            ) : govItems.length === 0 ? (
              <p className="code-mono rn-muted-tag">当前筛选词下暂无匹配条目，可清空搜索词或切换“全部品类”查看。</p>
            ) : (
              <>
                <span className="code-mono rn-muted-tag">显示 {govItems.length} / 共 {govTotal} 条匹配记录</span>
                <div className="rn-gov-table code-mono">
                  <div className="rn-gov-head">
                    <span>材料名称</span>
                    <span>规格与说明</span>
                    <span>口径</span>
                    <span className="is-right">税前综合价</span>
                    <span className="is-right">原件</span>
                  </div>
                  {govItems.map((it) => (
                    <div key={it.id} className="rn-gov-row">
                      <strong title={it.name}>{it.name}</strong>
                      <span title={it.note}>{it.spec || '—'}</span>
                      <span>{it.region} · {it.quotedOn} 除税</span>
                      <span className="is-right">{fmtUnitPrice(it.price, 'm²')}</span>
                      <a className="is-right rn-inline-src" href={it.sourceUrl} target="_blank" rel="noreferrer">
                        p.{it.page} <ExternalLink size={9} />
                      </a>
                    </div>
                  ))}
                </div>
                {govHasMore && (
                  <button type="button" className="rn-load-more-btn code-mono" disabled={refMoreLoading} onClick={loadMoreRef}>
                    {refMoreLoading ? '加载中…' : `加载更多（剩余 ${Math.max(0, govTotal - govItems.length)} 条）`}
                  </button>
                )}
              </>
            )}
          </section>
        )}

        {refDrawer === 'cc0' && (
          <section className="rn-ref-drawer" aria-label="CC0 免费建筑 PBR 纹理参考库">
            <div className="rn-section-head">
              <span className="code-mono rn-eyebrow">
                CC0 1.0 PBR TEXTURES · ambientCG 免费开源通用建筑材质纹理（仅作通用质感参考，非品牌实拍 · {cc0Items.length}/{cc0Total}）
              </span>
              <button type="button" className="ed-mini-icon" aria-label="收起 CC0 纹理参考" onClick={() => setRefDrawer('none')}>
                <X size={13} />
              </button>
            </div>
            {refLoading ? (
              <p className="code-mono rn-muted-tag">加载 CC0 建筑纹理…</p>
            ) : refError ? (
              <p role="alert" className="code-mono" style={{ margin: 0, color: 'var(--ed-bad)', fontSize: 11.5 }}>{refError}</p>
            ) : cc0Items.length === 0 ? (
              <p className="code-mono rn-muted-tag">当前搜索词下暂无匹配 CC0 纹理，可尝试 terrazzo / wood / tile / concrete 或清空搜索词。</p>
            ) : (
              <>
                <div className="rn-cc0-grid">
                  {cc0Items.map((tex) => (
                    <a key={tex.id} className="rn-cc0-card" href={tex.sourceUrl} target="_blank" rel="noreferrer" title={`${tex.name} · ${tex.license}`}>
                      <img src={tex.previewUrl} alt={tex.name} loading="lazy" />
                      <div className="rn-cc0-meta code-mono">
                        <strong>{tex.name}</strong>
                        <span>CC0 · {tex.categoryZh}</span>
                      </div>
                    </a>
                  ))}
                </div>
                {cc0HasMore && (
                  <button type="button" className="rn-load-more-btn code-mono" disabled={refMoreLoading} onClick={loadMoreRef}>
                    {refMoreLoading ? '加载中…' : `加载更多纹理（剩余 ${Math.max(0, cc0Total - cc0Items.length)} 套）`}
                  </button>
                )}
              </>
            )}
          </section>
        )}

        {/* Batch Team Private Library Drawer (Excel / CSV / Local Supplier PDFs) */}
        {canIntake && batchOpen && (
          <section className="rn-lib-batch-drawer" aria-label="团队私有材料库批量导入">
            <div className="rn-section-head">
              <div>
                <span className="code-mono rn-eyebrow">TEAM PRIVATE LIBRARY · 批量导入团队报价表 & 本地供应商 PDF</span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <a
                  href={apiUrl(materialPath + '/team/template', workspace)}
                  download="MATERIA-Team-Materials-Template.csv"
                  className="ed-act-btn"
                >
                  <Download size={12} /> 下载报价表模板 (.csv)
                </a>
                <button type="button" className="ed-mini-icon" aria-label="收起批量导入抽屉" onClick={() => setBatchOpen(false)}>
                  <X size={13} />
                </button>
              </div>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <div className="rn-lib-seg" role="group" aria-label="PDF 解析模式">
                <button
                  type="button"
                  className={`rn-lib-seg-btn ${pdfParseMode === 'local' ? 'is-on' : ''}`}
                  disabled={batchBusy}
                  onClick={() => { setPdfParseMode('local'); setBatchError(''); }}
                >
                  标准本地解析（免费离线）
                </button>
                <button
                  type="button"
                  className={`rn-lib-seg-btn ${pdfParseMode === 'llm' ? 'is-on' : ''}`}
                  disabled={batchBusy}
                  onClick={() => { setPdfParseMode('llm'); setBatchError(''); }}
                >
                  AI 深度引文解析（PDF LLM）
                </button>
              </div>
              {pdfParseMode === 'llm' && (
                <>
                  <select
                    aria-label="PDF 文档类型"
                    className="ed-inline-zone-sel"
                    value={pdfLlmDocKind}
                    disabled={batchBusy}
                    onChange={(e) => setPdfLlmDocKind(e.target.value as 'auto' | 'brand_catalog' | 'gov_info_price')}
                  >
                    <option value="auto">文档类型：自动识别</option>
                    <option value="brand_catalog">品牌产品手册 / 包装表</option>
                    <option value="gov_info_price">地方造价信息价 PDF</option>
                  </select>
                  <input
                    type="text"
                    aria-label="指定解析页码"
                    className="ed-inline-zone-sel"
                    style={{ minWidth: 165 }}
                    placeholder="页码如 1,3,5（留空自动）"
                    value={pdfLlmPages}
                    disabled={batchBusy}
                    onChange={(e) => setPdfLlmPages(e.target.value)}
                  />
                </>
              )}
            </div>
            {pdfParseMode === 'llm' && (
              <p
                className="code-mono"
                style={{ margin: '0 0 8px', fontSize: 11.5, lineHeight: 1.5, color: 'var(--ed-muted)', whiteSpace: 'normal', overflowWrap: 'anywhere' }}
              >
                费用与权限提示：AI 深度引文解析会调用本机已配置的云端模型 API（DeepSeek / Gemini / OpenAI）抽取结构化 SKU 并核验原文页码引文，未核实价格将被强制拦截为待询价；所有结果均须人工复核后才会写入团队库或研究池。
              </p>
            )}

            <input
              ref={batchFileRef}
              type="file"
              accept={pdfParseMode === 'llm' ? '.pdf' : '.xlsx,.csv,.tsv,.pdf'}
              multiple={pdfParseMode !== 'llm'}
              hidden
              onChange={(e) => {
                if (e.target.files?.length) void handleBatchFiles(e.target.files, true);
                e.currentTarget.value = '';
              }}
            />

            <button
              type="button"
              className="ed-dropzone rn-batch-drop"
              disabled={batchBusy}
              onDragOver={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
              onDrop={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (e.dataTransfer.files?.length) void handleBatchFiles(e.dataTransfer.files, true);
              }}
              onClick={() => batchFileRef.current?.click()}
            >
              <FileSpreadsheet size={18} />
              <strong>
                {batchBusy
                  ? (pdfParseMode === 'llm' ? '正在执行 AI 深度引文解析与页码核验…' : '正在解析报价表 / 供应商 PDF…')
                  : (pdfParseMode === 'llm'
                      ? '选择或拖入 1 份品牌手册 / 信息价 PDF 进行 AI 引文抽取预解析'
                      : '选择或拖入 Excel (.xlsx) / CSV 报价表，或最多 10 份本地供应商 PDF')}
              </strong>
              <span>
                {pdfParseMode === 'llm'
                  ? '提取 SKU / 规格 / 箱规 / 价格区间并逐项核验原页引文与用量，进入复核确认后入库'
                  : '自动识别中英文列头（品名/品牌/单价/箱规/防火/防滑/NRC）及 PDF 防火原文引证 · 持久化至当前工作区'}
              </span>
            </button>

            {batchError && <p role="alert" style={{ margin: 0, color: 'var(--ed-bad)', fontSize: 12 }}>{batchError}</p>}

            {batchSession?.preview.reviewId && <PdfCatalogReview key={batchSession.id}
              initial={batchSession.preview.items} warnings={batchSession.preview.warnings}
              telemetry={batchSession.preview.telemetry} engine={engine}
              reviewId={batchSession.preview.reviewId} onDone={(dest, count) => {
                setBatchSession(null); setBatchOpen(false);
                if (dest === 'team') setSourceFilter('team_private');
                setReloadTick(n => n+1);
                engine.setNotice('已将 ' + count + ' 张材料卡加入' + (dest === 'team' ? '团队库' : '研究池'));
              }} />}
            {batchSession && !batchSession.preview.reviewId && (
              <div className="rn-batch-preview">
                <div className="rn-batch-summary code-mono">
                  <span>
                    解析预览（{batchSession.files.map((f) => f.name).join(' / ')}）：{batchSession.preview.summary.parsedCount} 条材料（地面 {batchSession.preview.summary.bySurface.floor} / 墙面 {batchSession.preview.summary.bySurface.wall} / 吊顶 {batchSession.preview.summary.bySurface.ceiling}）
                  </span>
                  {batchSession.preview.warnings.length > 0 && (
                    <span className="rn-muted-tag">{batchSession.preview.warnings.join(' · ')}</span>
                  )}
                </div>
                <div className="rn-batch-table-wrap">
                  <table className="rn-batch-table code-mono">
                    <thead>
                      <tr>
                        <th>部位</th>
                        <th>名称 / 品牌</th>
                        <th>规格</th>
                        <th>单价</th>
                        <th>箱规</th>
                        <th>防火 / 防滑 / NRC</th>
                      </tr>
                    </thead>
                    <tbody>
                      {batchSession.preview.items.slice(0, 50).map((item) => (
                        <tr key={item.id}>
                          <td>{SURFACE_NAMES[item.domain]}</td>
                          <td>
                            <strong>{item.name}</strong>
                            <small> · {item.brand}</small>
                          </td>
                          <td>{item.spec}</td>
                          <td>{item.unitPrice != null ? fmtUnitPrice(item.unitPrice, 'm²') : '待补价'}</td>
                          <td>{item.packSizeM2 != null ? `${fmtArea(item.packSizeM2)}/${item.packUnit}` : '待补'}</td>
                          <td>
                            {[
                              item.fireRating !== '待补充' ? item.fireRating : null,
                              item.slipGrade !== 'unknown' ? item.slipGrade : null,
                              item.nrc ? `NRC ${item.nrc}` : null,
                            ].filter(Boolean).join(' · ') || '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {batchSession.preview.items.length > 50 && (
                  <p className="code-mono rn-muted-tag">其余 {batchSession.preview.items.length - 50} 条将于确认后一并入库</p>
                )}
                <div className="rn-batch-foot">
                  <button
                    type="button"
                    className="ed-act-btn"
                    onClick={() => setBatchSession(null)}
                  >
                    清空重选
                  </button>
                  <button
                    type="button"
                    className="ed-act-btn is-primary is-on"
                    disabled={batchBusy}
                    onClick={() => void handleBatchFiles(batchSession.files, false, batchSession.surface)}
                  >
                    <Check size={12} /> 确认导入 {batchSession.preview.summary.parsedCount} 条至团队私有库
                  </button>
                </div>
              </div>
            )}
          </section>
        )}

        {/* Collapsible Quiet Filter & Quick-Brief Strip (Hidden by default!) */}
        {filtersOpen && (
          <div className="rn-lib-filter-drawer">
            <div className="rn-lib-filter-row">
              <select aria-label="防火等级筛选" className="ed-inline-zone-sel" value={fireFilter} onChange={(e) => setFireFilter(e.target.value as typeof fireFilter)}>
                <option value="all">防火：全部</option>
                <option value="A">防火：A 级 / A1fl</option>
                <option value="B1">防火：B1 级及以上</option>
              </select>

              {surface === 'floor' && (
                <select aria-label="防滑等级筛选" className="ed-inline-zone-sel" value={slipFilter} onChange={(e) => setSlipFilter(e.target.value as typeof slipFilter)}>
                  <option value="all">防滑：全部</option>
                  <option value="R9">防滑：≥ R9</option>
                  <option value="R10">防滑：≥ R10</option>
                  <option value="R11">防滑：≥ R11</option>
                  <option value="R12">防滑：R12</option>
                </select>
              )}

              {surface === 'ceiling' && (
                <select aria-label="吸声NRC筛选" className="ed-inline-zone-sel" value={nrcFilter} onChange={(e) => setNrcFilter(e.target.value as typeof nrcFilter)}>
                  <option value="all">声学 NRC：全部</option>
                  <option value="0.60">NRC ≥ 0.60</option>
                  <option value="0.70">NRC ≥ 0.70</option>
                </select>
              )}

              <select aria-label="供应商筛选" className="ed-inline-zone-sel" value={supplierFilter} onChange={(e) => setSupplierFilter(e.target.value)}>
                <option value="all">供应商：全部 ({supplierOptions.length})</option>
                {supplierOptions.map((b) => (
                  <option key={b} value={b}>{b}</option>
                ))}
              </select>

              <select aria-label="预算单价筛选" className="ed-inline-zone-sel" value={priceCap} onChange={(e) => setPriceCap(e.target.value)}>
                <option value="all">价格：全部</option>
                <option value="priced">仅显示已报价</option>
                <option value="60">¥60/m² 以内</option>
                <option value="80">¥80/m² 以内</option>
                <option value="120">¥120/m² 以内</option>
              </select>

              {hasActiveFilters && (
                <button type="button" className="ed-act-btn" onClick={resetFilters}>
                  <RotateCcw size={11} /> 重置
                </button>
              )}

              <span className="code-mono rn-muted-tag" style={{ marginLeft: 'auto' }}>
                {origin} · 当前目标「{zoneName}」
              </span>
            </div>

            <div className="rn-lib-presets">
              {presets.map((p) => (
                <button key={p} type="button" className={`ed-chip ${brief === p ? 'is-on' : ''}`} onClick={() => editBrief(brief === p ? '' : p)}>
                  {p}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* On-Demand Multimodal Swatch Intake Drawer (Renders directly inside rn-lib-main below top bar!) */}
        {canIntake && intakeOpen && (
          <section className="rn-lib-intake-drawer" aria-label="多模态小样识图与补全">
            <div className="rn-intake-left">
              <div className="rn-section-head">
                <span className="code-mono rn-eyebrow">多模态小样识图与补全</span>
                <button type="button" className="ed-mini-icon" aria-label="收起识图抽屉" onClick={() => setIntakeOpen(false)}>
                  <X size={13} />
                </button>
              </div>
              <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => { const f = e.currentTarget.files?.[0]; e.currentTarget.value = ''; if (f) void handleFile(f); }} />
              <button
                type="button"
                className={`ed-dropzone ${dragOver ? 'is-over' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setDragOver(false);
                  const f = e.dataTransfer.files?.[0];
                  if (f) void handleFile(f);
                }}
                onClick={() => fileRef.current?.click()}
              >
                <Upload size={18} />
                <strong>{intakeLoading ? '正在裁切提取小样…' : '拖入或 Ctrl+V 粘贴小样图 / 手册截图'}</strong>
                <span>自动裁切纹样 · 联网补全公开规格 · 支持 3D 小样预览</span>
              </button>
              <div className="ed-prov-legend mono">
                <span className="ed-prov-tag is-green">● 图中识别</span>
                <span className="ed-prov-tag is-blue">● 联网补全</span>
                <span className="ed-prov-tag is-amber">● 待补充</span>
              </div>
              {draft?.ocr_warning && <p role="status">{draft.ocr_warning}</p>}
              {intakeError && <p role="alert" style={{ margin: 0, color: 'var(--ed-bad)', fontSize: 12 }}>{intakeError}</p>}
            </div>

            {draft && (
              <div className="ed-intake-card rn-intake-right">
                <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                  <img src={draft.imageUrl} alt="裁切纹理" style={{ width: 44, height: 44, objectFit: 'cover', borderRadius: 6, border: '1px solid var(--ed-line)' }} />
                  <div style={{ flex: 1 }}>
                    <span className="ed-prov-tag is-green mono">● 主色 {draft.color}</span>
                    <input aria-label="小样名称" className="ed-in" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} style={{ marginTop: 4 }} />
                  </div>
                </div>
                <div style={{ height: 120, border: '1px solid var(--ed-line)', borderRadius: 8, overflow: 'hidden' }}>
                  <Suspense fallback={<div className="code-mono rn-muted-tag" style={{ padding: 12 }}>加载 3D…</div>}>
                    <MaterialSwatch3D imageUrl={draft.imageUrl} name={draft.name} color={draft.color} />
                  </Suspense>
                </div>
                {draft.referenceBasis && <small>
                  {draft.referenceBasis}
                  {draft.categoryReference?.spec && ` · ${draft.categoryReference.spec}`}
                  {draft.categoryReference?.packSizeM2 != null && ` · ${draft.categoryReference.packSizeM2} m²/${draft.categoryReference.packUnit || '包'}`}
                  {draft.categoryReference?.sourceUrl?.startsWith('https://') && <>
                    {' · '}<a href={draft.categoryReference.sourceUrl} target="_blank" rel="noreferrer">同类目录原文</a>
                  </>}
                </small>}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 6 }}>
                  <label className="ed-lbl"><span>部位</span>
                    <select className="ed-in" value={draftSurface} onChange={e => setDraftSurface(e.target.value as MaterialSurface)}>
                      {(['floor','wall','ceiling'] as const).map(s => <option key={s} value={s}>{SURFACE_NAMES[s]}</option>)}
                    </select>
                  </label>
                  <label className="ed-lbl"><span>规格 <FieldSource card={draft} field="spec" /></span><input className="ed-in" value={draft.spec} onChange={(e) => setDraft({ ...draft, spec: e.target.value, provenance: { ...draft.provenance, spec: { state: 'pending', basis: '用户自填 · 待核' } } })} /></label>
                  <label className="ed-lbl"><span>单价 ¥/m²</span><input className="ed-in" value={price} inputMode="decimal" placeholder="待补价" onChange={e => setPrice(e.target.value)} /></label>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                  <button type="button" className="ed-act-btn" onClick={() => setDraft(null)}>取消</button>
                  <button type="button" className="ed-act-btn is-primary is-on" disabled={engine.editLocked || engine.budgetDirty || !draft.name.trim()} onClick={commitDraft}>一键入池对比</button>
                </div>
              </div>
            )}
          </section>
        )}

        {/* Quiet Manufacturer & Cross-Surface Instrument Strip */}
        {(detectedBrand || crossHits.length > 0 || liveSearching || liveMeta?.triggered || liveMeta?.error) && brief.trim() && (
          <div className="rn-lib-context-strip" role="status">
            <div className="rn-lib-context-left">
              {detectedBrand && (
                <span className="rn-ctx-pill is-brand">
                  <span className="code-mono">厂家</span>
                  <strong>{detectedBrand.name}</strong>
                  {detectedBrand.officialUrl && (
                    <a
                      href={detectedBrand.officialUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="rn-ctx-link code-mono"
                      title={`打开 ${detectedBrand.name} 官网`}
                    >
                      {detectedBrand.officialDomain}
                      <ExternalLink size={10} />
                    </a>
                  )}
                </span>
              )}

              {liveSearching && (
                <span className="rn-ctx-pill is-signal code-mono">
                  <Globe size={11} />
                  {detectedBrand
                    ? `正在检索 ${detectedBrand.name} 官网 (site:${detectedBrand.officialDomain})…`
                    : `正在联网抽取「${brief.trim()}」公开规格…`}
                </span>
              )}

              {!liveSearching && liveMeta?.triggered && !liveMeta.error && (
                <span className="rn-ctx-pill code-mono">
                  {liveMeta.cacheHit
                    ? `命中本地缓存${liveMeta.checkedAt ? ` · ${liveMeta.checkedAt}` : ''}`
                    : `多源核验抽取 · ${(liveMeta.provider ?? 'WEB').toUpperCase()}`}
                  {liveMeta.addedCount > 0 && ` (+${liveMeta.addedCount})`}
                  {(liveMeta.priceHuntCount ?? 0) > 0 && ` · 实价证据 +${liveMeta.priceHuntCount}`}
                  {(liveMeta.verifiedUrlCount ?? 0) > 0 && ` · 已核 ${liveMeta.verifiedUrlCount} 链`}
                  {(liveMeta.droppedUrlCount ?? 0) > 0 && ` · 拦截 ${liveMeta.droppedUrlCount} 失效`}
                </span>
              )}

              {!liveSearching && liveMeta?.error && (
                <span className="rn-ctx-pill is-warn code-mono">{liveMeta.error}</span>
              )}

              {crossHits.map((hit) => (
                <button
                  key={hit.surface}
                  type="button"
                  className="rn-ctx-switch"
                  onClick={() => changeSurface(hit.surface)}
                >
                  <span>「{hit.label}」有 {hit.count} 项匹配</span>
                  <ArrowRight size={11} />
                </button>
              ))}

              {!crossHits.length &&
                detectedBrand &&
                !detectedBrand.surfaces.includes(surface) &&
                detectedBrand.surfaces.length > 0 && (
                  <button
                    type="button"
                    className="rn-ctx-switch"
                    onClick={() => changeSurface(detectedBrand.surfaces[0])}
                  >
                    <span>
                      {detectedBrand.name}主营{detectedBrand.surfaces.map((s) => SURFACE_NAMES[s]).join('/')} · 切至{SURFACE_NAMES[detectedBrand.surfaces[0]]}
                    </span>
                    <ArrowRight size={11} />
                  </button>
                )}
            </div>

            <div className="rn-lib-context-right">
              {canIntake && !liveSearching && (liveMeta?.triggered || results.some((r) => r.sourceKind === 'web_manufacturer')) && (
                <button
                  type="button"
                  className="rn-ctx-refresh code-mono"
                  title="跳过本地缓存，重新联网抓取官网最新规格"
                  onClick={() => void runLiveSearch(true)}
                >
                  <RefreshCw size={11} />
                  <span>刷新官网</span>
                </button>
              )}
              <span className="code-mono rn-lib-count">
                {filteredResults.length}/{results.length}
              </span>
            </div>
          </div>
        )}

        {(engine.error || searchError || engine.notice || searchNote) && (
          <div className="rn-lib-status code-mono" role={engine.error || searchError ? 'alert' : 'status'}>
            {engine.error || searchError || engine.notice || searchNote}
          </div>
        )}

        {/* Active Gallery Stage (3 Modes) */}
        <div className="rn-lib-stage">
          {searching && !results.length ? (
            <div className="rn-lib-empty code-mono">正在加载材料目录…</div>
          ) : liveSearching && !filteredResults.length ? (
            <div className="rn-lib-empty">
              <Globe size={18} style={{ color: 'var(--rn-signal)' }} />
              <p className="code-mono">
                {detectedBrand
                  ? `正在检索 ${detectedBrand.name} 官网（site:${detectedBrand.officialDomain}）的${SURFACE_NAMES[surface]}规格…`
                  : `正在联网检索「${brief.trim()}」的${SURFACE_NAMES[surface]}公开规格…`}
              </p>
              <span className="code-mono" style={{ fontSize: 11, color: 'var(--rn-subtle)' }}>
                首次联网约 6–18 秒，结果将自动写入本地缓存，下次毫秒直出
              </span>
            </div>
          ) : !filteredResults.length ? (
            <div className="rn-lib-empty">
              <p>
                {searchError ||
                  (detectedBrand
                    ? `本地目录暂无「${detectedBrand.name}」的${SURFACE_NAMES[surface]}材料`
                    : brief.trim()
                      ? `本地目录未找到「${brief.trim()}」的${SURFACE_NAMES[surface]}材料`
                      : '暂无符合筛选条件的材料')}
              </p>
              <div className="rn-lib-empty-actions">
                {crossHits.map((hit) => (
                  <button
                    key={hit.surface}
                    type="button"
                    className="ed-act-btn is-primary is-on"
                    onClick={() => changeSurface(hit.surface)}
                  >
                    <span>切换至「{hit.label}」查看 ({hit.count})</span>
                    <ArrowRight size={12} />
                  </button>
                ))}
                {!crossHits.length &&
                  detectedBrand &&
                  !detectedBrand.surfaces.includes(surface) &&
                  detectedBrand.surfaces.length > 0 && (
                    <button
                      type="button"
                      className="ed-act-btn is-primary is-on"
                      onClick={() => changeSurface(detectedBrand.surfaces[0])}
                    >
                      <span>切换至「{SURFACE_NAMES[detectedBrand.surfaces[0]]}」搜 {detectedBrand.name}</span>
                      <ArrowRight size={12} />
                    </button>
                  )}
                {canIntake && brief.trim() && (
                  <>
                    <button
                      type="button"
                      className={`ed-act-btn ${crossHits.length === 0 ? 'is-primary is-on' : ''}`}
                      disabled={liveSearching || jobs.starting || (variant !== 'b' && !isUrlBrief && liveMeta?.available === false)}
                      onClick={() => void runLiveSearch(false)}
                    >
                      <Globe size={12} />
                      <span>
                        {isUrlBrief
                          ? '直接解析该网页 / PDF 规格书'
                          : detectedBrand
                            ? `联网检索 ${detectedBrand.name} 官网 (${detectedBrand.officialDomain})`
                            : `联网搜「${brief.trim()}」公开规格`}
                      </span>
                    </button>
                    {!isUrlBrief && (
                      <button
                        type="button"
                        className="ed-act-btn"
                        disabled={epdSearching}
                        onClick={() => void runOpenEpdSearch()}
                      >
                        <Leaf size={12} />
                        <span>{epdSearching ? '正在检索 ÖKOBAUDAT…' : `查国际 EPD 开放库「${brief.trim()}」`}</span>
                      </button>
                    )}
                  </>
                )}
                {(hasActiveFilters || brief) && (
                  <button
                    type="button"
                    className="ed-act-btn"
                    onClick={() => {
                      resetFilters();
                      editBrief('');
                    }}
                  >
                    重置条件
                  </button>
                )}
              </div>
            </div>
          ) : renderWall ? renderWall(filteredResults, libActions) : viewMode === 'carousel3d' ? (
            <MaterialCarousel3D items={filteredResults} actions={libActions} />
          ) : viewMode === 'overview' ? (
            <MaterialMinimalOverview groups={groupedSections} actions={libActions} />
          ) : (
            <MaterialLargeGallery items={filteredResults} actions={libActions} />
          )}
        </div>

        {/* Persistent Comparison Pool Tray — grounds 03 Material Library and bridges straight to 02 Compare */}
        <section className="rn-pool-dock" aria-label="比选池与当前已选材料">
          <div className="rn-pool-dock-head">
            <div className="rn-pool-dock-title">
              <strong>比选池 · {SURFACE_NAMES[surface]}</strong>
              <span className="code-mono rn-muted-tag">
                已入池 {engine.pool.filter((p) => p.domain === surface).length} 项（全部位共 {engine.pool.length} 项）
              </span>
            </div>
            <div className="rn-pool-dock-acts">
              <button
                type="button"
                className="ed-act-btn is-primary"
                onClick={() => {
                  engine.setRightTab(surface);
                  engine.setCompareScope('micro');
                  engine.setTab('compare');
                }}
              >
                <span>进入 02 横向比选</span>
                <ArrowRight size={12} />
              </button>
            </div>
          </div>
          {engine.pool.length > 0 ? (
            <div className="rn-pool-dock-strip">
              {engine.pool.map((item) => {
                const isSameSurface = item.domain === surface;
                return (
                  <div key={item.id} className={`rn-pool-chip ${isSameSurface ? 'is-match' : ''}`}>
                    <span className="rn-pool-chip-dot" style={{ background: item.color }} aria-hidden="true" />
                    <div className="rn-pool-chip-body">
                      <strong title={item.name}>{item.name}</strong>
                      <span className="code-mono">
                        {SURFACE_NAMES[item.domain]} · {formatPriceBadge(item, engine.regionFactor, engine.costLens).main}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="ed-mini-icon"
                      aria-label={`在 02 横向比选中查看 ${item.name}`}
                      title="去 02 横向比选"
                      onClick={() => {
                        if (!engine.pinned.includes(item.id)) engine.togglePin(item.id);
                        engine.setRightTab(item.domain);
                        engine.setCompareScope('micro');
                        engine.setTab('compare');
                      }}
                    >
                      <ArrowRight size={11} />
                    </button>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="code-mono rn-pool-dock-empty">
              点击任意材料卡片的「+ 入池」，即可在此暂存备选方案并一键进入「02 横向比选」做整箱造价对决。
            </p>
          )}
        </section>
      </div>

      {cropCard && <PdfCropDialog card={cropCard} engine={engine} onClose={() => setCropCard(null)}
        onApply={updated => {
          setResults(prev => prev.map(c => c.id === updated.id ? updated : c));
          setCropCard(null); setReloadTick(n => n+1);
        }} />}
      {editing && (
        <MaterialEditModal
          card={editing}
          onCrop={canIntake && editing.pdfEvidence ? () => { setCropCard(editing); setEditing(null); } : undefined}
          busy={engine.busy}
          datumFocus={variant === 'b' ? 'name' : undefined}
          saveError={variant === 'b' ? engine.error : undefined}
          onClose={() => setEditing(null)}
          onSave={async (patch) => {
            const updated = await engine.updateMaterial(editing.id, patch);
            if (updated) {
              setResults((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
              setEditing(null);
            }
            return variant === 'b' ? !!updated : undefined;
          }}
        />
      )}
    </div>
  );
}

/* ==========================================================================
 * 4. LIVE BOQ SCHEDULE VIEW (04 清单与合规)
 * ========================================================================== */
export function LiveScheduleView({ engine, variant, resolvePrice }: { engine: AuroraEngine; variant: Variant; resolvePrice?: (zoneId: string, rowId?: string) => void }) {
  const zones = engine.source?.zones ?? [];
  const { spatial } = engine;
  const knownTotalNum = Number(spatial.total ?? spatial.knownSubtotal ?? 0);
  const budgetNum = engine.draft?.budget != null && Number(engine.draft.budget) > 0 ? Number(engine.draft.budget) : null;
  const budgetDelta = budgetNum != null && spatial.total != null ? knownTotalNum - budgetNum : null;

  // Real packaging overage & unit-separated pack breakdown (never mix 箱 + 桶 + 根 into a single "件")
  const { totalBuyM2, overagePct, packUnitBreakdown } = procurementStats(spatial, variant !== 'b');

  // Surface share breakdown for stacked composition bar
  const surfaceOrder: Array<{ key: 'floor' | 'wall' | 'ceiling' | 'detail'; label: string; color: string }> = [
    { key: 'floor', label: '地面', color: 'var(--rn-signal)' },
    { key: 'wall', label: '墙面', color: 'var(--rn-ink)' },
    { key: 'ceiling', label: '吊顶', color: 'var(--rn-muted)' },
    { key: 'detail', label: '节点', color: 'var(--rn-warn)' },
  ];
  const surfaceSegments = surfaceOrder.map((s) => {
    const sub = spatial.surfaces[s.key];
    const amt = Number(sub.total ?? sub.knownSubtotal ?? 0);
    const pct = knownTotalNum > 0 ? (amt / knownTotalNum) * 100 : 0;
    return { ...s, amt, pct, incomplete: sub.total == null };
  });

  // Per-room procurement cost breakdown (exact proportional allocation of each SpatialRow's CNY amount by zoneNetQuantities)
  const rowShares = variant === 'b' ? new Map(spatial.rows.map(r => [r, allocateSpatialRow(r)])) : null;
  const roomBreakdowns = zones.map((z) => {
    const zRows = spatial.rows.filter((r) => r.zoneIds.includes(z.id));
    const allocFor = (surf: 'floor' | 'wall' | 'ceiling' | 'detail'): { amt: number | null; known: number; pending: boolean } => {
      const sRows = zRows.filter((r) => r.surface === surf);
      if (!sRows.length) return { amt: null, known: 0, pending: false };
      let known = 0;
      let pending = false;
      for (const r of sRows) {
        const rawAmt = r.amount ?? r.knownAmount;
        if (r.amount == null) pending = true;
        if (rawAmt == null) continue;
        if (rowShares) {
          known += Number(rowShares.get(r)?.[z.id] ?? 0);
          continue;
        }
        let share = 1 / Math.max(1, r.zoneIds.length);
        if (r.zoneIds.length === 1) {
          share = 1;
        } else {
          const zQty = Number(r.zoneNetQuantities?.[z.id] ?? 0);
          const totalNet = Number(r.netQuantity ?? 0) || r.zoneIds.reduce((acc, zid) => acc + Number(r.zoneNetQuantities?.[zid] ?? 0), 0);
          if (totalNet > 0 && zQty > 0) share = zQty / totalNet;
        }
        known += Number(rawAmt) * share;
      }
      return { amt: pending ? null : known, known, pending };
    };
    const fl = allocFor('floor');
    const wa = allocFor('wall');
    const ce = allocFor('ceiling');
    const de = allocFor('detail');
    const roomKnown = fl.known + wa.known + ce.known + de.known;
    const hasPending = fl.pending || wa.pending || ce.pending || de.pending;
    const matNameOf = (surf: 'floor' | 'wall' | 'ceiling') =>
      (variant === 'b' ? [...new Set(zRows.filter(r => r.surface === surf && r.layer === 'material').map(r => r.name))].join(' / ')
        : zRows.find((r) => r.surface === surf && r.layer === 'material')?.name) || '未配置';
    const measQty = engine.draft?.measurements?.[z.id]?.quantity;
    const floorNetQty = zRows.find((r) => r.surface === 'floor')?.zoneNetQuantities?.[z.id];
    const areaRaw = measQty ?? floorNetQty;
    const areaM2 = areaRaw != null && Number.isFinite(Number(areaRaw)) ? Number(areaRaw) : null;
    return {
      id: z.id,
      shortName: z.name.split(' · ')[0],
      fullName: z.name,
      areaM2,
      roomKnown,
      hasPending,
      floorAmt: fl.amt,
      wallAmt: wa.amt,
      ceilingAmt: ce.amt,
      detailAmt: de.amt ?? (de.known > 0 ? de.known : null),
      floorMat: matNameOf('floor'),
      wallMat: matNameOf('wall'),
      ceilingMat: matNameOf('ceiling'),
    };
  });

  return (
    <div className={`ed-subview ed-schedule-view is-${variant}`}>
      <div className="ed-sub-bar">
        <div>
          <strong>工程采购算量表</strong>
          <span className="mono ed-boq-basis">净量含分区 · 主材计损耗 · 合购后整包 / 整根取整</span>
        </div>
        <div className="ed-sub-actions">
          <AnchorCalibrationBar engine={engine} compact />
          <button
            type="button"
            className="ed-act-btn"
            disabled={!engine.canExport}
            title={engine.capabilities.serverFileExports ? '导出分图层 AutoCAD R2010 DXF（含房间填充、标注与材料图例）' : guestUnavailable.serverFileExports}
            onClick={() => void engine.exportCadDxf(engine.floorplan?.format === 'dxf' ? 'source_copy' : 'overlay')}
          >
            <Download size={12} /> 导出 CAD DXF
          </button>
          <button
            type="button"
            className="ed-act-btn is-primary is-on"
            disabled={!engine.canExport}
            title={
              !engine.capabilities.serverFileExports ? guestUnavailable.serverFileExports :
              engine.anchorFillEnabled && engine.anchorFilledCount > 0
                ? '正式采购 CSV 仅导出已保存的权威实价（前端锚点预估不写入招标采购表）'
                : '导出正式工程采购清单 CSV'
            }
            onClick={() => void engine.exportCsv()}
          >
            <Download size={12} />{' '}
            {engine.anchorFillEnabled && engine.anchorFilledCount > 0 ? '导出实价 CSV' : '导出 CSV'}
          </button>
        </div>
      </div>

      {/* Hierarchical Executive Procurement KPI Strip */}
      <section className="rn-boq-kpi-strip" aria-label="采购成本汇总概览">
        <div className="rn-boq-kpi is-hero">
          <span className="mono rn-boq-kpi-label">
            {spatial.total == null
              ? '已知采购小计（总计已阻断）'
              : spatial.formalTotal != null
                ? '已核验正式采购总计'
                : engine.anchorFillEnabled && engine.anchorFilledCount > 0
                  ? '参考采购总计 · 含锚点预估'
                  : '参考采购小计 · 非正式总账'}
          </span>
          <strong className="display-light rn-boq-kpi-val is-total">{fmtMoney(knownTotalNum)}</strong>
          <span className={`mono rn-boq-kpi-sub ${spatial.unpricedCount > 0 || spatial.rangeOnlyCount > 0 || spatial.formalTotal == null ? 'is-pending' : ''}`}>
            {spatial.unpricedCount > 0 || spatial.rangeOnlyCount > 0
              ? `${spatial.unpricedCount > 0 ? `另有 ${spatial.unpricedCount} 项待询价` : ''}${spatial.unpricedCount > 0 && spatial.rangeOnlyCount > 0 ? ' · ' : ''}${spatial.rangeOnlyCount > 0 ? `${spatial.rangeOnlyCount} 项仅参考区间` : ''} · 总账已阻断`
              : spatial.formalTotal == null
                ? `已核验 ¥${spatial.tierSubtotals.formal} · 公开参考 ¥${spatial.tierSubtotals.public} · 严禁混充正式总价`
                : engine.anchorFillEnabled && engine.anchorFilledCount > 0
                  ? `含 ${engine.anchorFilledCount} 项基准锚点补齐预估 · 共 ${spatial.rows.length} 条采购项`
                  : `共 ${spatial.rows.length} 条采购项 · 全部已核验`}
          </span>
        </div>

        <div className="rn-boq-kpi">
          <span className="mono rn-boq-kpi-label">项目预算基线</span>
          <strong className="display-light rn-boq-kpi-val">{budgetNum != null ? fmtMoney(budgetNum, 0) : '未设定'}</strong>
          <span className={`mono rn-boq-kpi-sub ${budgetDelta == null ? 'is-pending' : budgetDelta > 0 ? 'is-bad' : 'is-good'}`}>
            {budgetNum == null
              ? '可在 01 空间画布设定预算'
              : budgetDelta == null
                ? '含待补价 · 完整偏差待定'
                : budgetDelta <= 0
                  ? `结余 ${fmtMoney(Math.abs(budgetDelta))}`
                  : `超预算 ${fmtMoney(budgetDelta)}`}
          </span>
        </div>

        <div className="rn-boq-kpi">
          <span className="mono rn-boq-kpi-label">面材取整富余</span>
          <strong className="display-light rn-boq-kpi-val">
            {overagePct != null ? `+${overagePct.toFixed(1)}%` : '待核'}
          </strong>
          <span className="mono rn-boq-kpi-sub">
            {packUnitBreakdown ? `${packUnitBreakdown}` : '包装待核'}
            {totalBuyM2 > 0 ? ` · 面材实买 ${fmtArea(totalBuyM2)}` : ''}
          </span>
        </div>

        <div className="rn-boq-kpi rn-boq-kpi-mix">
          <span className="mono rn-boq-kpi-label">部位费用构成（已计价部分）</span>
          <div className="rn-boq-mix-bar" role="img" aria-label="按部位已计价费用占比条">
            {surfaceSegments.map((seg) =>
              seg.pct > 0 ? (
                <span
                  key={seg.key}
                  style={{ width: `${Math.max(seg.pct, 3)}%`, background: seg.color }}
                  title={`${seg.label}：${fmtMoney(seg.amt)} (${seg.pct.toFixed(1)}%)`}
                />
              ) : null,
            )}
          </div>
          <div className="rn-boq-mix-legend mono">
            {surfaceSegments.map((seg) => (
              <span key={seg.key}>
                <i style={{ background: seg.color }} />
                {seg.label} {seg.pct.toFixed(0)}%
              </span>
            ))}
          </div>
        </div>
      </section>

      <div className="ed-table-wrap" role={variant === 'b' ? 'region' : undefined} aria-label={variant === 'b' ? '工程采购明细表' : undefined} tabIndex={variant === 'b' ? 0 : undefined}>
        <table className="ed-boq-table">
          <colgroup>
            <col style={{ width: '25%' }} />
            <col style={{ width: '21%' }} />
            <col style={{ width: '14%' }} />
            <col style={{ width: '14%' }} />
            <col style={{ width: '12%' }} />
            <col style={{ width: '14%' }} />
          </colgroup>
          <thead>
            <tr className="mono">
              <th scope="col">部位 / 采购项</th>
              <th scope="col">空间分区</th>
              <th scope="col">净量 / 需求量</th>
              <th scope="col">整包装采购</th>
              <th scope="col">计价依据</th>
              <th scope="col" className="ed-boq-amount">金额</th>
            </tr>
          </thead>
          {(['material', 'linear', 'labor'] as const).map(layer => {
            const rows = spatial.rows.filter(row => row.layer === layer);
            if (!rows.length) return null;
            return (
              <tbody key={layer}>
                <tr className="ed-boq-layer"><th colSpan={5} scope="rowgroup">{LAYER_NAMES[layer]}
                  {spatial.layers[layer].unpricedCount > 0 && <span className="ed-boq-basis">含 {spatial.layers[layer].unpricedCount} 项待补价</span>}
                </th><td className="ed-boq-amount">
                  {spatial.layers[layer].total == null && Number(spatial.layers[layer].knownSubtotal) > 0 && '已知 '}
                  {spatialMoney(spatial.layers[layer], true)}</td></tr>
                {rows.map((row, i) => {
                  const unit = row.quantityUnit === 'm2' ? 'm²' : 'm';
                  return <tr key={`${row.id}-${i}`} className={row.zoneIds.includes(engine.selectedId) ? 'is-active' : ''}>
                    <td><strong>{row.name}</strong><div className="ed-boq-meta">{SURFACE_NAMES[row.surface]} {row.moduleSize && `· ${row.moduleSize}`}</div></td>
                    <td>{variant === 'b' ? <div className="dt-zone-cells">{zones.map((z, index) => (
                      <button key={z.id} disabled={!row.zoneIds.includes(z.id)} title={z.name} aria-label={'定位 ' + z.name}
                        onClick={() => { engine.selectZone(z.id, row.surface === 'detail' ? undefined : row.surface); engine.setTab('plan'); }}>
                        {/^Hall\b/i.test(z.name) ? 'H' : index + 1}
                      </button>
                    ))}</div> : row.zoneIds.map(id => {
                      const zoneShort = zones.find(z => z.id === id)?.name.split(' · ')[0] ?? id;
                      return (
                        <button
                          key={id}
                          type="button"
                          className="ed-loc-btn"
                          title={`在画布中定位 ${zoneShort}`}
                          onClick={() => { engine.selectZone(id, row.surface === 'detail' ? undefined : row.surface); engine.setTab('plan'); }}
                        >
                          {zoneShort}
                        </button>
                      );
                    })}</td>
                    <td className="mono">{qtyFmt(row.netQuantity)} / {qtyFmt(row.requiredQuantity)}{'\u202F'}{unit}</td>
                    <td className="mono">{row.packCount != null ? <>
                      <strong>{row.packCount}{'\u202F'}{fmtPackUnit(row.packUnit)}</strong> · {qtyFmt(row.purchaseQuantity)}{'\u202F'}{unit}
                      {row.sheetCount != null && <div className="ed-boq-meta">需求 {row.sheetCount} 张 · 按面积估算</div>}
                    </> : layer === 'labor' ? '按净量' : '待核'}</td>
                    <td className="mono" title={row.source ?? undefined}>{row.unitPrice != null ? <>
                      {fmtUnitPrice(row.unitPrice, row.priceUnit === 'pack' ? '包' : unit)}
                      {row.priceTier && <div className="ed-boq-meta">{PRICE_TIER_LABEL[row.priceTier]}</div>}
                    </> : row.status === 'range_only' ? <>
                      <span className="is-pending">仅参考区间</span>
                      <div className="ed-boq-meta">{PRICE_TIER_LABEL.range} · 不入总账</div>
                    </> : <span className="is-pending">待询价</span>}</td>
                    <td className="ed-boq-amount">
                      {row.amount != null ? moneyFmt(row.amount) : row.status === 'range_only' ? (
                        <div className="rn-boq-pending-act">
                          <span className="ed-boq-pending">
                            {row.rangeAmountLow && row.rangeAmountHigh
                              ? fmtMoneyRange(row.rangeAmountLow, row.rangeAmountHigh)
                              : '仅参考区间'}
                          </span>
                        </div>
                      ) : row.unitPrice == null && row.zoneIds.length > 0 ? (
                        <div className="rn-boq-pending-act">
                          <span className="ed-boq-pending">待补价</span>
                          <button
                            type="button"
                            className="ed-loc-btn is-warn"
                            title="前往横向比选补价或更换材料"
                            onClick={() => {
                              if (resolvePrice) { resolvePrice(row.zoneIds[0], row.id); return; }
                              engine.selectZone(row.zoneIds[0], row.surface === 'detail' ? undefined : row.surface);
                              if (variant === 'b') engine.setCompareScope('micro');
                              engine.setTab('compare');
                            }}
                          >
                            {resolvePrice ? '补价 →' : '补价 / 换材 →'}
                          </button>
                        </div>
                      ) : <span className="ed-boq-pending">{SPATIAL_STATUS[row.status]}</span>}
                      {variant === 'b' && row.status === 'unpriced' && row.surface !== 'detail' && <button className="ed-loc-btn" onClick={() => {
                        engine.selectZone(row.zoneIds[0],row.surface === 'detail' ? undefined : row.surface); engine.setCompareScope('micro'); engine.setTab('compare');
                      }}>换材 →</button>}
                      {row.amount == null && row.knownAmount != null && <div className="ed-boq-meta">已知 {moneyFmt(row.knownAmount)}</div>}
                    </td>
                  </tr>;
                })}
              </tbody>
            );
          })}
          <tfoot><tr><th colSpan={5} scope="row">{spatialSummary(spatial)}</th>
            <td className="ed-boq-amount">{spatialMoney(spatial, true)}</td></tr></tfoot>
        </table>
      </div>

      {/* Per-Zone Procurement Breakdown Grid */}
      {roomBreakdowns.length > 0 && (
        <section className="rn-boq-rooms-section" aria-label="按空间分区采购拆解">
          <div className="rn-boq-rooms-head">
            <strong>按空间分区拆解</strong>
            <span className="mono rn-muted-tag">共 {roomBreakdowns.length} 个空间 · 点击可直接跳转画布或比选补价</span>
          </div>
          <div className="rn-boq-rooms-grid">
            {roomBreakdowns.map((rm) => (
              <article key={rm.id} className={`rn-boq-room-card ${engine.selectedId === rm.id ? 'is-selected' : ''} ${rm.hasPending ? 'is-has-pending' : ''}`}>
                <div className="rn-boq-room-top">
                  <div>
                    <strong>{rm.shortName}</strong>
                    <span className="mono rn-boq-room-area">{rm.areaM2 != null ? fmtArea(rm.areaM2) : '面积待确认'}</span>
                  </div>
                  <button
                    type="button"
                    className="ed-loc-btn"
                    onClick={() => {
                      engine.selectZone(rm.id);
                      engine.setTab('plan');
                    }}
                  >
                    画布定位 →
                  </button>
                </div>
                <div className="rn-boq-room-total mono">
                  <span className={rm.hasPending ? 'is-pending' : ''}>
                    {rm.hasPending ? `已知小计 · ${rm.floorAmt == null ? '地面待补价' : '含待补价'}` : '分区小计'}
                  </span>
                  <strong>{fmtMoney(rm.roomKnown)}</strong>
                </div>
                <dl className="rn-boq-room-lines">
                  <div>
                    <dt>地面</dt>
                    <dd className="rn-boq-room-mat" title={rm.floorMat}>{rm.floorMat}</dd>
                    <dd className={`mono ${rm.floorAmt == null ? 'is-pending' : ''}`}>
                      {rm.floorAmt != null ? fmtMoney(rm.floorAmt) : (
                        <button
                          type="button"
                          className="rn-inline-jump"
                          onClick={() => {
                            if (resolvePrice) { resolvePrice(rm.id); return; }
                            engine.selectZone(rm.id, 'floor');
                            if (variant === 'b') engine.setCompareScope('micro');
                            engine.setTab('compare');
                          }}
                        >
                          去补价 →
                        </button>
                      )}
                    </dd>
                  </div>
                  <div>
                    <dt>墙面</dt>
                    <dd className="rn-boq-room-mat" title={rm.wallMat}>{rm.wallMat}</dd>
                    <dd className={`mono ${rm.wallAmt == null ? 'is-pending' : ''}`}>
                      {rm.wallAmt != null ? fmtMoney(rm.wallAmt) : '待补'}
                    </dd>
                  </div>
                  <div>
                    <dt>吊顶</dt>
                    <dd className="rn-boq-room-mat" title={rm.ceilingMat}>{rm.ceilingMat}</dd>
                    <dd className={`mono ${rm.ceilingAmt == null ? 'is-pending' : ''}`}>
                      {rm.ceilingAmt != null ? fmtMoney(rm.ceilingAmt) : '待补'}
                    </dd>
                  </div>
                  <div>
                    <dt>节点</dt>
                    <dd className="rn-boq-room-mat">踢脚 / 灯光槽 / 收口</dd>
                    <dd className="mono">{rm.detailAmt != null ? fmtMoney(rm.detailAmt) : '—'}</dd>
                  </div>
                </dl>
              </article>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

/* ==========================================================================
 * 5. LIVE ARCHIVE & SCHEME EVOLUTION VIEW (真实后端 Studies + 快照演化)
 * ========================================================================== */
export function LiveArchiveView({ engine, variant }: { engine: AuroraEngine; variant: Variant }) {
  const [label, setLabel] = useState('');
  const [note, setNote] = useState('');
  const canSaveSnapshot = !!engine.saved && !engine.hasDraft && !engine.busy && !engine.loading && !engine.uncertain;
  const backendStudies = [
    { key: 'legacy', workspace: 'demo' as const, id: 'legacy', name: '四区域地面试算（默认演示研究）', revision: engine.saved?.study.kind !== 'confirmed_workbench_study' ? engine.saved?.study.revision ?? 1 : 1 },
    ...engine.studies.map((s) => ({
      key: `confirmed:${s.workspace}:${s.id}`,
      workspace: s.workspace,
      id: s.id,
      name: s.name,
      revision: s.revision,
    })),
  ];

  return (
    <div className={`ed-subview ed-archive-view is-${variant}`}>
      <div className="ed-sub-bar">
        <div>
          <strong className="ed-archive-toolbar-title" style={{ fontSize: 13.5 }}>方案版本库</strong>
          <span className="mono ed-archive-toolbar-meta" style={{ marginLeft: 10, fontSize: 10.5, color: 'var(--ed-muted)' }}>
            后端研究 {backendStudies.length} 项 · 方案快照 {engine.archiveSnapshots.length} 个
          </span>
        </div>
        <button
          type="button"
          className="ed-act-btn is-primary is-on"
          onClick={() => {
            engine.setRealm('studio');
            engine.setTab('plan');
          }}
        >
          返回工作台
        </button>
      </div>

      {engine.error && <p className="ed-sub-notice" role="alert">{engine.error}</p>}
      {engine.notice && <p className="ed-sub-notice" role="status">{engine.notice}</p>}
      <div className="ed-archive-grid">
        <section>
          <h3 className="mono ed-arch-sec-title">当前研究 · {engine.studyName}</h3>
          <form className="ed-archive-form" onSubmit={async event => {
            event.preventDefault();
            if (await engine.saveSnapshot(label, note)) {
              setLabel('');
              setNote('');
            }
          }}>
            <label>方案名称
              <input
                value={label}
                onChange={e => setLabel(e.target.value)}
                placeholder="输入方案快照名称，如：原设计方案 v1 / 降本平替方案 v2"
                maxLength={80}
                required
              />
            </label>
            <label>备注（选填）
              <input value={note} onChange={e => setNote(e.target.value)} maxLength={300} placeholder="记录本次调整" />
            </label>
            <button type="submit" className="ed-act-btn is-primary is-on" disabled={!canSaveSnapshot || !label.trim()}>
              <Plus size={13} /> 保存当前方案快照
            </button>
          </form>
          {engine.hasDraft && <p className="ed-archive-hint">请先在工作台保存修改，再创建快照。</p>}
          {!engine.archiveSnapshots.length && <p className="ed-archive-hint">当前研究暂无方案快照。</p>}
          <div className="ed-arch-cards">
            {engine.archiveSnapshots.map((snapshot, index) => (
              <div key={snapshot.id} className="ed-hud-wrap" style={cardDelay(index)}>
                <article className="ed-arch-card">
                  <div className="mono ed-arch-meta">
                    <span>REV.{String(snapshot.source_revision).padStart(2, '0')}</span>
                    <time dateTime={snapshot.created_at}>{new Date(snapshot.created_at).toLocaleString('zh-CN')}</time>
                  </div>
                  <h4>{snapshot.label}</h4>
                  {snapshot.note && <p>{snapshot.note}</p>}
                  <div className="display-light ed-arch-price">{summaryAmount(snapshot.summary)}</div>
                  <dl className="ed-arch-surfaces">
                    {(['floor', 'wall', 'ceiling', 'detail'] as const).map((id, i) => (
                      <div key={id}><dt>{['地', '墙', '顶', '节点'][i]}</dt><dd>{snapshot.summary.surface_breakdown[id].total == null ? '已知 ' : ''}{formatCny(snapshot.summary.surfaces[id])}</dd></div>
                    ))}
                  </dl>
                  <div className="ed-arch-actions">
                    <button type="button" className="ed-act-btn" disabled={engine.busy || engine.loading || !!engine.uncertain}
                      onClick={() => {
                        if (!engine.hasDraft || window.confirm('恢复快照将放弃当前未保存修改。继续恢复？')) {
                          void engine.restoreSnapshot(snapshot.id);
                        }
                      }}>
                      恢复此版本
                    </button>
                    <button type="button" className="ed-act-btn" onClick={() => engine.compareSnapshots(`snap:${snapshot.id}`, 'current')}>
                      加入总对比
                    </button>
                    <button type="button" className="ed-act-btn ed-arch-delete" disabled={!canSaveSnapshot}
                      aria-label={`删除 ${snapshot.label}`} onClick={() => {
                        if (window.confirm(`确认删除方案快照「${snapshot.label}」？`)) {
                          void engine.deleteSnapshot(snapshot.id);
                        }
                      }}>
                      <Trash2 size={13} /> 删除
                    </button>
                  </div>
                </article>
              </div>
            ))}
          </div>
        </section>

        <section>
          <div className="mono ed-arch-sec-title">已登记比选研究</div>
          <div className="ed-arch-list">
            {backendStudies.map((st) => {
              const isCur = engine.targetValue === st.key;
              return (
                <div key={st.key} className={`ed-study-row ${isCur ? 'is-cur' : ''}`}>
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>{st.name}</div>
                    <div className="mono ed-study-meta" style={{ fontSize: 10.5, color: 'var(--ed-muted)' }}>
                      空间 {st.workspace.toUpperCase()} · 修订 v{st.revision}
                    </div>
                  </div>
                  <button
                    type="button"
                    className={`ed-act-btn ${isCur ? 'is-primary is-on' : ''}`}
                    onClick={() => {
                      engine.switchStudy(st.key);
                      engine.setRealm('studio');
                      engine.setTab('plan');
                    }}
                  >
                    {isCur ? '已载入' : '载入画布'}
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
}
