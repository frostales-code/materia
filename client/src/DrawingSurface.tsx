import { hasOpenOverlay } from './editions/overlayGuard';
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { computePointerZoom, computeViewBox, fitViewport, MAX_ZOOM, MIN_ZOOM, normalizeWheelDelta, type Viewport } from './lib/viewportMath';
import { FileUp, Hand, Maximize, Minus, RefreshCw, RotateCcw, ScanLine, Download, Plus, Check, RotateCw, Grid3X3, Ruler, Wand2 } from 'lucide-react';
import type { MagicRoomCandidate } from './spatial3d/types';
import type { Context } from './types';
import type { WorkbenchBoard, WorkbenchComputed } from './workbenchTypes';
import { request, url } from './api';
import { getDetailAssembly, getWallMaterial } from './detailLibrary';
import {
  clampPointToPolygon,
  clipPolygonByAxis,
  insertPolygonVertex,
  polygonAreaM2,
  polygonBounds,
  polygonPerimeterM,
  removePolygonVertex,
  type FloorCandidateRef,
  type Point2D,
  type RoomSpliceConfig,
  type RoomWallConfig,
} from './fastCalc';
import type { Calibration, Floorplan, PlanPage } from './editions/studyCanvas';
import { fmtArea } from './editions/fmt';
import { buildGuestFloorplanPreviewUrl, isGuestModeActive } from './editions/guestProvider';
import './drawingSurface.css';

import { EDIT_VERTEX_LIMIT, passedDragThreshold, projectRoom, validRoomRing } from './lib/roomGeometry';
import { DEFAULT_GRID, GRID_STEPS, computeGridOverlayMetrics, resolveGridOrigin, type GridSettings } from './lib/gridEngine';
import { buildSnapIndex, DEFAULT_SNAP, resolveSnap, type SnapIndex, type SnapResolution, type SnapSettings } from './lib/snapEngine';
import { along, dot, driveEdgeLength, driveEdgeOffset, edgeFrame, moveVertex, norm, parseDimensionInput, sub,
  unitVector, type AnchorMode, type EdgeRef } from './lib/edgeDrive';
import { detectSharedWallDependencies, involves, satisfied, solveGeometryConstraints, type CanvasConstraint,
  type SolveResult } from './lib/constraintSolver';

export type PageBounds = { page: number; x_min: number; y_min: number; width: number; height: number; coordinate_system: 'source_xy_y_up' | 'page_xy_y_down' };
export type DrawingView = { drawing_id: string; revision: number; filename: string; format: string; document_id: string; pages: PageBounds[]; warnings: string[]; preview_supported: boolean };

export type LiveGeometryFrame =
  | { kind: 'vertex'; zoneId: string; points: Point2D[]; areaM2: number; scaleFactor: number; clampedToWall: boolean;
      multiZones?: Record<string, Point2D[]>; constraints?: CanvasConstraint[] }
  | { kind: 'splice'; zoneId: string; axis: 'x' | 'y'; ratio: number; primaryAreaM2: number; secondaryAreaM2: number; seamLengthM: number; scaleFactor: number }
  | { kind: 'scale'; scaleMultiplier: number; scaleFactor: number; areasByZone: Record<string, number> };

export type LiveGeometryCommit = LiveGeometryFrame & { noteOverride?: string };

export type DraftTool = 'draw' | 'calibrate' | 'magic' | 'seal';
type Authoring = {
  request?: { tool: DraftTool; consume: () => void };
  onDraftStart?: () => void;
  primary?: { empty: boolean; contours?: React.ReactNode };
  floorplan?: Floorplan | null;
  preview?: string;
  defaultDrawingId?: string | null;
  editableGeometry: boolean;
  constraints?: CanvasConstraint[];
  disabled: boolean;
  addRoom: (points: Point2D[], plan: PlanPage, suggestedName?: string) => boolean;
  calibrate: (calibration: Calibration) => boolean;
  magicPick?: (point: Point2D) => Promise<{ data: MagicRoomCandidate | null; error?: string }>;
  manualSeals?: [Point2D, Point2D][];
  onAddSeal?: (seal: [Point2D, Point2D]) => void;
  onClearSeals?: () => void;
  onImportFloorplan?: () => void;
};

type Props = {
  authoring?: Authoring;
  ctx: Context;
  board: WorkbenchBoard;
  computed?: WorkbenchComputed;
  mode: 'material' | 'cost' | 'checks';
  selected: string[];
  onSelect: (id: string) => void;
  onAdoptRegion: (drawingId: string, revision: number, regionId: string) => Promise<void>;
  adoptionDisabled: boolean;
  fixedStudy?: boolean;
  fixedScreenType?: boolean;
  liveEditEnabled?: boolean;
  baseScaleFactor?: number | null;
  scaleMultiplier?: number;
  pointsByZone?: Record<string, Point2D[]>;
  roomWalls?: Record<string, RoomWallConfig>;
  roomSplices?: Record<string, RoomSpliceConfig>;
  floorCandidates?: FloorCandidateRef[];
  hasGeometryEdits?: boolean;
  onLiveGeometryFrame?: (frame: LiveGeometryFrame) => void;
  onLiveGeometryCommit?: (commit: LiveGeometryCommit) => void;
  onLiveGeometryEnd?: () => void;
  onResetGeometry?: () => void;
  onGeometryNotice?: (msg: string) => void;
};

const statusText: Record<string, string> = { meets: '满足要求', fails: '不满足', insufficient: '缺少证据', conflict: '证据冲突', not_configured: '未设要求' };

type DraftTarget = EdgeRef & { vertex?: boolean };
type VertexDragState = {
  edge: boolean;
  anchor: Point2D;
  direction?: Point2D;
  delta: Point2D;
  altKey: boolean;
  shiftKey: boolean;
  index: SnapIndex;
  base: Record<string, Point2D[]>;
  links: ReturnType<typeof detectSharedWallDependencies>;
  preview: Record<string, Point2D[]>;
  conflict?: string;
  released?: boolean;
  pointerId: number;
  zoneId: string;
  zoneName: string;
  vertexIndex: number;
  points: Point2D[];
  original: Point2D[];
  startX: number;
  startY: number;
  wallPoly: Point2D[];
  wallOrigin: Point2D;
  gridStepUnits: number;
  snapTol: number;
  invMatrix: DOMMatrix;
  activeScaleFactor: number;
  latestClientX: number;
  latestClientY: number;
  moved: boolean;
  clampedToWall: boolean;
};

type SpliceDragState = {
  altKey: boolean;
  pointerId: number;
  zoneId: string;
  zoneName: string;
  axis: 'x' | 'y';
  detailCode: string;
  wallPoly: Point2D[];
  boundsMin: number;
  boundsMax: number;
  invMatrix: DOMMatrix;
  activeScaleFactor: number;
  latestClientX: number;
  latestClientY: number;
  ratio: number;
  moved: boolean;
};

type InlineDimEdit = {
  zoneId: string;
  edgeIndex: number;
  value: string;
  x: number;
  y: number;
  anchor: AnchorMode;
  openedAt: number;
};

function signedViewArea(viewPts: readonly Point2D[]): number {
  const n = viewPts.length >= 4 && viewPts[0][0] === viewPts[viewPts.length - 1][0] && viewPts[0][1] === viewPts[viewPts.length - 1][1]
    ? viewPts.length - 1
    : viewPts.length;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const a = viewPts[i];
    const b = viewPts[(i + 1) % n];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum * 0.5;
}

function edgeDimPosition(a: Point2D, b: Point2D, inwardSign: number, offset: number): [number, number] {
  const mx = (a[0] + b[0]) * 0.5;
  const my = (a[1] + b[1]) * 0.5;
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return [mx, my];
  const nx = (-dy / len) * inwardSign;
  const ny = (dx / len) * inwardSign;
  return [mx + nx * offset, my + ny * offset];
}

export default function DrawingSurface({
  ctx,
  authoring,
  board,
  computed,
  mode,
  selected,
  onSelect,
  onAdoptRegion,
  adoptionDisabled,
  fixedStudy = false,
  fixedScreenType = false,
  liveEditEnabled = false,
  baseScaleFactor = null,
  scaleMultiplier = 1,
  pointsByZone,
  roomWalls,
  roomSplices,
  floorCandidates = [],
  hasGeometryEdits = false,
  onLiveGeometryFrame,
  onLiveGeometryCommit,
  onLiveGeometryEnd,
  onResetGeometry,
  onGeometryNotice,
}: Props) {
  const drawings = ctx.state.drawings.filter(d => !!board.project_id && d.project_id === board.project_id);
  const [drawingId, setDrawingId] = useState('');
  const [page, setPage] = useState(1);
  const [view, setView] = useState<DrawingView | null>(null);
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [retry, setRetry] = useState(0);
  const [showUnderlay, setShowUnderlay] = useState(true);
  const [overlay, setOverlay] = useState(true);
  const [showWalls, setShowWalls] = useState(true);
  const [grid, setGrid] = useState<GridSettings>(DEFAULT_GRID);
  const [snap, setSnap] = useState<SnapSettings>(DEFAULT_SNAP);
  const [cascade, setCascade] = useState(true);
  const [picking, setPicking] = useState(false);
  const [target, setTarget] = useState<DraftTarget | null>(null);
  const selectedEdge = target && !target.vertex ? target : null;
  const constraints = authoring?.constraints ?? [];
  const snapOverlay = useRef<SVGGElement | null>(null);
  const directHud = useRef<HTMLDivElement | null>(null);
  const edgeInk = useRef<Record<string, SVGLineElement | null>>({});
  const directText = useRef('');
  const edgeRefs = useRef<Record<string, SVGLineElement | null>>({});
  const [showDims, setShowDims] = useState(true);
  const [inlineDim, setInlineDim] = useState<InlineDimEdit | null>(null);
  const [exportMode, setExportMode] = useState<'overlay' | 'source_copy'>('overlay');
  const [boundaryMode, setBoundaryMode] = useState(false);
  const [sourceRegionId, setSourceRegionId] = useState('');
  const [viewport, setViewport] = useState(fitViewport);
  const { scale, pan } = viewport;
  const latestView = useRef(viewport);
  const renderedView = useRef(viewport);
  const wheelFrame = useRef<number | null>(null);
  const [rotation, setRotation] = useState(0);
  const [tool, setTool] = useState<DraftTool | null>(null);
  const [pendingMagic, setPendingMagic] = useState<MagicRoomCandidate | null>(null);
  const [magicBusy, setMagicBusy] = useState(false);
  const magicSeqRef = useRef(0);
  const authoringRef = useRef(authoring);
  authoringRef.current = authoring;
  useEffect(() => {
    magicSeqRef.current += 1;
    setMagicBusy(false);
    setPendingMagic(null);
  }, [tool, drawingId, page, authoring?.disabled]);
  useEffect(() => () => {
    magicSeqRef.current += 1;
  }, []);
  const [panMode, setPanMode] = useState(false);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const panGesture = useRef(false);

  function updateView(next: Viewport) {
    latestView.current = next;
    setViewport(next);
  }
  function fit() { updateView(fitViewport()); }
  function zoomBy(factor: number) {
    const view = latestView.current;
    updateView({ ...view, scale: Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, view.scale * factor)) });
  }
  useLayoutEffect(() => {
    renderedView.current = viewport;
    setInlineDim(null);
    if (tool) {
      setPointer(null);
      paintSnap();
    }
  }, [viewport, rotation]);

  const [marks, setMarks] = useState<Point2D[]>([]);
  const [pointer, setPointer] = useState<Point2D | null>(null);
  const [knownLength, setKnownLength] = useState('');
  const [toolError, setToolError] = useState('');

  const drag = useRef<{ id: number; x: number; y: number; moved: boolean; zone?: string; region?: string } | null>(null);
  const vertexDrag = useRef<VertexDragState | null>(null);
  const lastVertexTap = useRef<{ zoneId: string; index: number; at: number } | null>(null);
  const spliceDrag = useRef<SpliceDragState | null>(null);
  const vertexRaf = useRef<number | null>(null);
  const spliceRaf = useRef<number | null>(null);
  const scaleRaf = useRef<number | null>(null);
  const pendingScaleMult = useRef<number | null>(null);
  const scaleDragging = useRef(false);
  function startPan(e: PointerEvent<SVGSVGElement>, zone?: string, region?: string) {
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false, zone, region };
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  // Direct DOM refs for 60fps zero-re-render vertex, splice, dimension & HUD updates
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const rotGroupRef = useRef<SVGGElement | null>(null);
  const polygonRefs = useRef<Record<string, SVGPolygonElement | null>>({});
  const secondaryPolyRefs = useRef<Record<string, SVGPolygonElement | null>>({});
  const wallBoundaryRefs = useRef<Record<string, SVGPolygonElement | null>>({});
  const wallBandRefs = useRef<Record<string, SVGPolygonElement | null>>({});
  const clipRefs = useRef<Record<string, SVGPolygonElement | null>>({});
  const gridRefs = useRef<Record<string, SVGPolygonElement | null>>({});
  const labelRefs = useRef<Record<string, SVGGElement | null>>({});
  const areaRefs = useRef<Record<string, SVGTextElement | null>>({});
  const spliceLineRefs = useRef<Record<string, SVGPathElement | null>>({});
  const spliceHandleRefs = useRef<Record<string, SVGCircleElement | null>>({});
  const spliceHitRefs = useRef<Record<string, SVGCircleElement | null>>({});
  const vertexRefs = useRef<Record<string, SVGCircleElement | null>>({});
  const hitVertexRefs = useRef<Record<string, SVGCircleElement | null>>({});
  const addMidGroupRefs = useRef<Record<string, SVGGElement | null>>({});
  const dimGroupRefs = useRef<Record<string, SVGGElement | null>>({});
  const dimTextRefs = useRef<Record<string, SVGTextElement | null>>({});
  const liveHudRef = useRef<HTMLDivElement | null>(null);
  const scaleInputRef = useRef<HTMLInputElement | null>(null);
  const scaleReadoutRef = useRef<HTMLSpanElement | null>(null);
  const inlineInputRef = useRef<HTMLInputElement | null>(null);

  const preferred = drawings.find(d => board.zones.some(z => z.drawing_id === d.id))
    ?? drawings.find(d => d.id === authoring?.defaultDrawingId) ?? drawings[0];
  const imported = authoring?.floorplan;
  const drawing = imported
    ? { ...imported, revision: 1, document_id: '', scale_factor: null, scale_confirmed: false, regions: [] }
    : drawings.find(d => d.id === drawingId) ?? preferred;
  const canAdopt = !fixedStudy && !adoptionDisabled;
  const selectedZone = board.zones.find(z => selected.includes(z.id));

  const drawingScaleNum = baseScaleFactor && baseScaleFactor > 0
    ? baseScaleFactor
    : drawing?.scale_confirmed && drawing.scale_factor && Number(drawing.scale_factor) > 0
      ? Number(drawing.scale_factor)
      : null;
  const activeScaleFactor = drawingScaleNum ? drawingScaleNum * scaleMultiplier : null;
  const geometryScale = activeScaleFactor ?? (authoring?.editableGeometry ? 0 : null);

  function openTool(next: typeof tool) {
    if (next) authoring?.onDraftStart?.();
    setTool(next);
    setPanMode(false);
    paintSnap();
    setMarks([]);
    setPointer(null);
    setKnownLength('');
    setToolError('');
    setInlineDim(null);
    setPicking(false);
    setTarget(null);
    showDirect('');
    lastVertexTap.current = null;
  }

  useEffect(() => {
    if (vertexDrag.current) cancelPointerGeometry(vertexDrag.current.pointerId);
    if (selectedZone?.drawing_id && drawings.some(d => d.id === selectedZone.drawing_id)) {
      setDrawingId(selectedZone.drawing_id);
      setPage(selectedZone.page ?? 1);
    }
    setInlineDim(null);
    setTarget(null);
    showDirect('');
    setPicking(false);
    lastVertexTap.current = null;
  }, [selectedZone?.id, selectedZone?.drawing_id, page]);

  useEffect(() => {
    if (!inlineDim) return;
    const raf = requestAnimationFrame(() => {
      inlineInputRef.current?.focus();
      inlineInputRef.current?.select();
    });
    return () => cancelAnimationFrame(raf);
  }, [inlineDim?.zoneId, inlineDim?.edgeIndex, inlineDim?.openedAt]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setView(null);
    setSourceRegionId('');
    setError('');
    setLoaded(false);
    fit();
    setRotation(0);
    setExportMode('overlay');
    openTool(null);
    if (imported) {
      setPage(1);
      setView({ drawing_id: imported.id, revision: 1, filename: imported.filename, format: imported.format,
        document_id: '', pages: [imported.bounds], preview_supported: true, warnings: imported.warnings });
    } else if (drawing) {
      request<DrawingView>(
        ctx.workspace,
        `drawings/${drawing.id}/view?expected_revision=${drawing.revision}`,
        'GET',
        undefined,
        fixedStudy ? { signal: controller.signal, timeoutMs: 15000 } : undefined,
      )
        .then(result => {
          if (active) {
            setView(result);
            setPage(p => result.pages.some(x => x.page === p) ? p : result.pages[0]?.page ?? 1);
          }
        })
        .catch(e => {
          if (active) setError(e instanceof Error ? e.message : String(e));
        });
    }
    return () => {
      active = false;
      controller.abort();
    };
  }, [drawing?.id, drawing?.revision, ctx.workspace, retry]);

  useEffect(() => {
    setLoaded(false);
    setError('');
    fit();
    setRotation(0);
  }, [page]);

  useEffect(() => {
    if (scaleInputRef.current && !scaleDragging.current) {
      scaleInputRef.current.value = String(scaleMultiplier);
    }
    if (scaleReadoutRef.current && drawingScaleNum && !scaleDragging.current) {
      scaleReadoutRef.current.textContent = `${scaleMultiplier.toFixed(2)}×`;
      scaleReadoutRef.current.title = `1 源单位 = ${(drawingScaleNum * scaleMultiplier).toFixed(4)} m`;
    }
  }, [scaleMultiplier, drawingScaleNum]);

  useEffect(() => {
    return () => {
      if (vertexRaf.current !== null) cancelAnimationFrame(vertexRaf.current);
      if (spliceRaf.current !== null) cancelAnimationFrame(spliceRaf.current);
      if (scaleRaf.current !== null) cancelAnimationFrame(scaleRaf.current);
      if (vertexDrag.current || spliceDrag.current || scaleDragging.current) onLiveGeometryEnd?.();
    };
  }, [onLiveGeometryEnd]);

  // A request can come from the axon while this drawing is still mounting.
  // Consume it once, after the image and its coordinate system are ready.
  useEffect(() => {
    if (!authoring?.request || !loaded || authoring.disabled) return;
    openTool(authoring.request.tool);
    authoring.request.consume();
  }, [authoring?.request, loaded, authoring?.disabled]);

  const bounds = view?.pages.find(p => p.page === page);
  const displayWidth = (rotation % 180 ? bounds?.height : bounds?.width) ?? 1;
  const displayHeight = (rotation % 180 ? bounds?.width : bounds?.height) ?? 1;
  // Use constant screen-pixel labels in DATUM, including zoom and split-view resizing.
  const [textViewport, setTextViewport] = useState<SVGSVGElement | null>(null);
  const [screenScale, setScreenScale] = useState(0);
  useLayoutEffect(() => {
    if (!textViewport) return;
    const measure = () => {
      const ctm = textViewport.getScreenCTM();
      if (ctm) setScreenScale(Math.hypot(ctm.a, ctm.b));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(textViewport);
    return () => observer.disconnect();
  }, [textViewport, displayWidth, displayHeight, scale]);
  useEffect(() => {
    const svg = textViewport;
    if (!svg) return;
    const wheel = (event: WheelEvent) => {
      if (event.cancelable) event.preventDefault();
      if ((vertexDrag.current && !vertexDrag.current.released) || spliceDrag.current) return;
      const matrix = svg.getScreenCTM();
      if (!matrix) return;
      const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
      const current = latestView.current;
      const rendered = renderedView.current;
      // While a frame is pending the CTM still describes the previous view.
      const ratio = rendered.scale / current.scale;
      const q: Point2D = [
        displayWidth / 2 - current.pan[0] + (point.x - displayWidth / 2 + rendered.pan[0]) * ratio,
        displayHeight / 2 - current.pan[1] + (point.y - displayHeight / 2 + rendered.pan[1]) * ratio,
      ];
      const delta = normalizeWheelDelta(event.deltaY, event.deltaMode, event.ctrlKey);
      latestView.current = computePointerZoom(current.scale, current.pan, displayWidth, displayHeight,
        q, current.scale * Math.exp(-delta * 0.002));
      if (wheelFrame.current === null) wheelFrame.current = requestAnimationFrame(() => {
        wheelFrame.current = null;
        setViewport(latestView.current);
      });
    };
    svg.addEventListener('wheel', wheel, { passive: false });
    return () => {
      svg.removeEventListener('wheel', wheel);
      if (wheelFrame.current !== null) cancelAnimationFrame(wheelFrame.current);
      wheelFrame.current = null;
    };
  }, [textViewport, displayWidth, displayHeight]);

  useEffect(() => {
    if (!textViewport) return;
    function spaceDown(event: KeyboardEvent) {
      if (event.code !== 'Space' || event.ctrlKey || event.metaKey || event.altKey || event.isComposing ||
          hasOpenOverlay() || (event.target instanceof Element &&
            (event.target.closest('input,textarea,select,[contenteditable],[role="textbox"]') ||
              (event.target.closest('button') && !textViewport?.matches(':hover'))))) return;
      event.preventDefault();
      setSpaceHeld(true);
    }
    function spaceUp(event: KeyboardEvent) {
      if (event.code === 'Space') setSpaceHeld(false);
    }
    function reset() {
      setSpaceHeld(false);
      const id = drag.current?.id;
      drag.current = null;
      if (id !== undefined && textViewport?.hasPointerCapture(id)) textViewport.releasePointerCapture(id);
    }
    window.addEventListener('keydown', spaceDown);
    window.addEventListener('keyup', spaceUp);
    window.addEventListener('blur', reset);
    document.addEventListener('visibilitychange', reset);
    return () => {
      window.removeEventListener('keydown', spaceDown);
      window.removeEventListener('keyup', spaceUp);
      window.removeEventListener('blur', reset);
      document.removeEventListener('visibilitychange', reset);
    };
  }, [textViewport]);

  const rotationTransform =
    rotation === 90 ? `translate(${bounds?.height} 0) rotate(90)`
      : rotation === 180 ? `translate(${bounds?.width} ${bounds?.height}) rotate(180)`
        : rotation === 270 ? `translate(0 ${bounds?.width}) rotate(270)`
          : undefined;

  const matching = board.zones.filter(
    z => z.drawing_id === drawing?.id && z.drawing_revision === drawing?.revision && (z.page ?? 1) === page && z.points?.length && z.points.every(p => p.every(Number.isFinite)),
  );
  // A room may expand over another hatch. Keep its hit targets on top.
  const paintOrder = matching.slice().sort((a, b) => Number(selected.includes(a.id)) - Number(selected.includes(b.id)));
  const candidates = (drawing?.regions ?? []).filter(r => (r.page ?? 1) === page && !board.zones.some(z => z.drawing_id === drawing?.id && z.region_id === r.id));
  const sourceRegion = candidates.find(r => r.id === sourceRegionId);
  const stale = board.zones.filter(z => z.drawing_id === drawing?.id && (z.drawing_revision !== drawing?.revision || !z.points?.length));
  const unbound = board.zones.filter(z => !z.drawing_id);
  const lines = (computed?.estimate.lines ?? []) as { line_id: string; amount: string | null }[];
  const amounts = Object.fromEntries(lines.map(l => [l.line_id, l.amount]));
  const maxCost = Math.max(1, ...lines.map(l => Number(l.amount ?? 0)));

  const palette = ['#46637F', '#6B859E', '#8A9CAE', '#5A7690', '#7D92A6'];
  const toneColor = (raw?: string) => {
    if (!raw) return undefined;
    const key = raw.toLowerCase();
    if (fixedStudy && key === '#254be5') return '#3A5875';
    if (fixedStudy && key === '#5269b8') return '#5B7792';
    return raw;
  };

  const getRoomPoints = (z: WorkbenchBoard['zones'][number]): Point2D[] =>
    pointsByZone?.[z.id] ?? z.points ?? [];
  const getWallPoints = (z: WorkbenchBoard['zones'][number]): Point2D[] =>
    authoring?.editableGeometry ? getRoomPoints(z) : z.points ?? [];

  const toView = ([x, y]: Point2D): Point2D =>
    bounds ? [x - bounds.x_min, bounds.coordinate_system === 'source_xy_y_up' ? bounds.height - (y - bounds.y_min) : y - bounds.y_min] : [x, y];

  const fromView = ([vx, vy]: Point2D): Point2D =>
    bounds
      ? [
          vx + bounds.x_min,
          bounds.coordinate_system === 'source_xy_y_up' ? bounds.y_min + (bounds.height - vy) : vy + bounds.y_min,
        ]
      : [vx, vy];

  // Update Revit edge dimension pills & midpoint "+" handles directly in DOM at 60fps
  const dimensionPosition = (a: Point2D, b: Point2D, sign: number, offset: number) => {
    const point = edgeDimPosition(a, b, sign, offset);
    if (!compact || !bounds) return point;
    // Keep the pill within the visible sheet at fit zoom, even for edge rooms.
    const pad = dimPillW / 2;
    if (scale === 1 && !pan[0] && !pan[1]) {
      point[0] = Math.max(pad, Math.min(bounds.width - pad, point[0]));
      point[1] = Math.max(dimPillH / 2, Math.min(bounds.height - dimPillH / 2, point[1]));
    }
    return point;
  };

  const updateEdgeVisualsDom = (zoneId: string, pts: Point2D[], scaleFactor: number, inwardSign: number, dimOffset: number) => {
    const n = pts.length - 1;
    // A lock or linked wall can change vertices beyond the incident edges.
    for (let eIdx = 0; eIdx < n; eIdx++) {
      const a = pts[eIdx];
      const b = pts[(eIdx + 1) % n];
      const va = toView(a);
      const vb = toView(b);
      const key = `${zoneId}:${eIdx}`;
      for (const edge of [edgeRefs.current[key], edgeInk.current[key]]) {
        if (!edge) continue;
        edge.setAttribute('x1', String(va[0])); edge.setAttribute('y1', String(va[1]));
        edge.setAttribute('x2', String(vb[0])); edge.setAttribute('y2', String(vb[1]));
      }
      const midG = addMidGroupRefs.current[key];
      if (midG) {
        midG.style.display = Math.hypot(vb[0] - va[0], vb[1] - va[1]) > vertexRadius * 4.5 ? '' : 'none';
        const t = midG.hasAttribute('data-push-edge') ? .5 : .34;
        midG.setAttribute('transform', 'translate(' + along(va, sub(vb, va), t) + ')');
      }

      const dimG = dimGroupRefs.current[key];
      const dimT = dimTextRefs.current[key];
      if (dimG && dimT) {
        const [dx, dy] = dimensionPosition(va, vb, inwardSign, dimOffset);
        dimG.style.display = Math.hypot(vb[0] - va[0], vb[1] - va[1]) > dimFontSize * 2.2 ? '' : 'none';
        dimG.setAttribute('transform', `translate(${dx} ${dy})`);
        const lenM = Math.hypot(b[0] - a[0], b[1] - a[1]) * scaleFactor;
        dimT.textContent = lenM.toFixed(2) + '\u202fm';
        const title = dimG.querySelector(':scope > title');
        if (title) title.textContent = 'L' + (eIdx + 1) + ': ' + lenM.toFixed(3) + ' m（点击修改边长）';
        dimG.classList.remove('is-active');
      }
    }
  };

  const moveCircle = (el: SVGCircleElement | null, [x, y]: Point2D) => {
    el?.setAttribute('cx', String(x));
    el?.setAttribute('cy', String(y));
  };

  const paintFloor = (id: string, room: ReturnType<typeof projectRoom>) => {
    polygonRefs.current[id]?.setAttribute('points', room.primary);
    secondaryPolyRefs.current[id]?.setAttribute('points', room.secondary);
    spliceLineRefs.current[id]?.setAttribute('d', room.seamPath);
    for (const ref of [spliceHandleRefs, spliceHitRefs]) {
      const el = ref.current[id];
      if (el) el.style.display = room.handle ? '' : 'none';
      if (room.handle) moveCircle(el, room.handle);
    }
  };

  const pageRings = (): Record<string, Point2D[]> => Object.fromEntries(matching.map(z => [z.id, getRoomPoints(z)]));
  const pageConstraints = (base: Record<string, Point2D[]>) =>
    constraints.filter(c => 'a' in c ? Object.hasOwn(base, c.a.zoneId) && Object.hasOwn(base, c.b.zoneId) : Object.hasOwn(base, c.zoneId));
  const pageScales = (base: Record<string, Point2D[]>) => Object.fromEntries(Object.keys(base).map(id => [id, geometryScale ?? 0]));
  const autoLink = !!authoring?.editableGeometry && cascade;
  const solve = (id: string, points: Point2D[], editKind: 'vertex' | 'edge_length' | 'edge_offset',
    indices: number[], vd?: VertexDragState) => {
    const base = vd?.base ?? pageRings();
    const result = solveGeometryConstraints({
      baseZonesById: base, editedZoneId: id, editedPoints: points, editKind,
      editedIndices: indices, constraints: pageConstraints(base), scaleByZone: pageScales(base),
      autoSharedWallCascade: autoLink, detected: vd?.links,
    });
    if (!authoring?.editableGeometry && result.ok) {
      const wall = getWallPoints(matching.find(z => z.id === id)!);
      if (points.some(p => norm(sub(p, clampPointToPolygon(p, wall, 0).point)) > 1e-7)) {
        throw new Error('尺寸超出墙体硬边界。');
      }
    }
    return result;
  };
  const changedRings = (result: SolveResult) =>
    Object.fromEntries(result.movedZoneIds.map(id => [id, result.zonesById[id]]));

  const paintRoom = (id: string, points: Point2D[], factor: number, active: boolean) => {
    const room = projectRoom(points, toView, roomSplices?.[id]);
    paintFloor(id, room);
    if (authoring?.editableGeometry) {
      for (const ref of [wallBoundaryRefs, wallBandRefs, clipRefs, gridRefs]) {
        ref.current[id]?.setAttribute('points', room.perimeter);
      }
    }
    const n = points.length - 1;
    for (let i = 0; i < n; i++) {
      moveCircle(vertexRefs.current[id + ':' + i], room.view[i]);
      moveCircle(hitVertexRefs.current[id + ':' + i], room.view[i]);
    }
    labelRefs.current[id]?.setAttribute('transform', 'translate(' + room.anchor.join(' ') + ')');
    const area = areaRefs.current[id];
    if (area) area.textContent = '图形 ' + fmtArea(polygonAreaM2(points, factor));
    updateEdgeVisualsDom(id, points, factor, signedViewArea(room.view) >= 0 ? 1 : -1, dimOffset);
    const vd = vertexDrag.current;
    if (active && vd?.zoneId === id) {
      const i = vd.vertexIndex;
      for (const j of [(i + n - 1) % n, i, ...(vd.edge ? [(i + 1) % n] : [])]) {
        dimGroupRefs.current[id + ':' + j]?.classList.add('is-active');
      }
    }
  };

  function paintPreview(vd: VertexDragState, next: Record<string, Point2D[]>, active: boolean) {
    for (const id of new Set([...Object.keys(vd.preview), ...Object.keys(next)])) {
      paintRoom(id, next[id] ?? vd.base[id], vd.activeScaleFactor, active);
    }
    vd.preview = next;
    wallBoundaryRefs.current[vd.zoneId]?.classList.toggle('ds-wall-boundary-hit', active && vd.clampedToWall);
  }

  function paintSnap(res?: SnapResolution) {
    const group = snapOverlay.current;
    if (!group) return;
    group.style.display = res && res.kind !== 'none' ? '' : 'none';
    if (!res || res.kind === 'none') return;
    group.children[0].setAttribute('d', res.guides.map(g => 'M' + toView(g.from) + 'L' + toView(g.to)).join(' '));
    const marker = group.children[1];
    marker.setAttribute('transform', 'translate(' + toView(res.targetPoint ?? res.point) + ') scale(' + (1 / (screenScale || 1)) + ')');
    marker.setAttribute('d', ({
      endpoint: 'M-5 -5H5V5H-5Z', midpoint: 'M0 -6L6 5H-6Z', intersection: 'M-5 -5L5 5M-5 5L5 -5',
      perpendicular: 'M-6 4H6M0 4V-6M0 0H4V4', alignment: 'M-6 0H6M0 -6V6',
      grid: 'M-5 0H5M0 -5V5', ortho: 'M-5 -5V5H5', polar45: 'M-5 5L5 -5',
    })[res.kind]);
  }

  function markConflict(id?: string, edge?: number, constraintId?: string) {
    canvasRef.current?.querySelectorAll('.ds-conflict').forEach(el => el.classList.remove('ds-conflict'));
    if (!id) return;
    const c = constraints.find(item => item.id === constraintId);
    const refs = c && 'a' in c ? [c.a, c.b] : c?.kind === 'edge_length' ? [c] : [{ zoneId: id, edgeIndex: edge }];
    for (const ref of refs) {
      const key = ref.zoneId + ':' + ref.edgeIndex;
      (edgeInk.current[key] ?? wallBoundaryRefs.current[ref.zoneId])?.classList.add('ds-conflict');
      dimGroupRefs.current[key]?.classList.add('ds-conflict');
    }
  }

  const flushVertexFrame = () => {
    vertexRaf.current = null;
    const vd = vertexDrag.current;
    if (!vd || !bounds) return;
    const { zoneId, original, vertexIndex: i, activeScaleFactor: factor, invMatrix: m, anchor } = vd;
    const n = original.length - 1;
    const dx = vd.latestClientX - vd.startX, dy = vd.latestClientY - vd.startY;
    const delta: Point2D = [m.a * dx + m.c * dy, (bounds.coordinate_system === 'source_xy_y_up' ? -1 : 1) * (m.b * dx + m.d * dy)];
    const raw = along(anchor, delta, 1);
    const res = resolveSnap({ point: raw, anchor, index: vd.index, settings: snap,
      direction: vd.direction, altKey: vd.altKey, shiftKey: vd.shiftKey, viewScale: 1 / Math.hypot(m.a, m.b),
      grid: { ...grid, origin: vd.wallOrigin, stepUnits: vd.gridStepUnits } });
    let p = res.point;
    if (vd.direction) p = along(anchor, vd.direction, dot(sub(p, anchor), vd.direction));
    const clamped = authoring?.editableGeometry || vd.edge ? { point: p, clamped: false }
      : clampPointToPolygon(p, vd.wallPoly, vd.altKey ? 0 : vd.snapTol);
    vd.clampedToWall = clamped.clamped;
    vd.delta = sub(clamped.point, anchor);
    if (!norm(vd.delta)) vd.delta = vd.direction ? along([0, 0], vd.direction, dot(delta, vd.direction)) : delta;
    const multi = (multiZones: Record<string, Point2D[]>) => {
      vd.points = multiZones[zoneId] ?? original;
      paintPreview(vd, multiZones, true);
      const areaM2 = polygonAreaM2(vd.points, factor);
      onLiveGeometryFrame?.({ kind: 'vertex', zoneId, multiZones, points: vd.points, areaM2,
        scaleFactor: factor, clampedToWall: vd.clampedToWall });
      return areaM2;
    };
    const hud = liveHudRef.current;
    if (hud) hud.hidden = false;
    let conflictId: string | undefined;
    try {
      const points = vd.direction
        ? driveEdgeOffset(original, i, dot(sub(clamped.point, anchor), vd.direction))
        : moveVertex(original, i, clamped.point);
      const result = solve(zoneId, points, vd.edge ? 'edge_offset' : 'vertex', vd.edge ? [i, (i + 1) % n] : [i], vd);
      if (!result.ok) {
        conflictId = result.conflicts[0].constraintId;
        throw new Error(result.conflicts[0].message);
      }
      if (vd.conflict) markConflict();
      vd.conflict = undefined;
      const area = multi(changedRings(result));
      paintSnap(clamped.clamped ? undefined : res);
      if (hud) {
        hud.classList.toggle('is-warm', clamped.clamped);
        const length = (k: number) => (norm(sub(vd.points[k + 1], vd.points[k])) * factor).toFixed(2) + 'm';
        const label = clamped.clamped ? '已贴合墙体硬边界' : res.label;
        const sizes = vd.edge ? [length(i), length((i+n-1)%n), length((i+1)%n)] : [length((i+n-1)%n), length(i)];
        const offset = vd.direction && factor ? '位移 ' + (dot(sub(p, anchor), vd.direction) * factor).toFixed(3) + 'm' : '';
        hud.textContent = [vd.zoneName.split(' · ')[0], label, offset, factor ? sizes.join(' / ') : '底图待校准',
          factor ? fmtArea(area) : ''].filter(Boolean).join(' · ');
      }
    } catch (err) {
      vd.conflict = (err as Error).message;
      multi({});
      paintSnap();
      markConflict(zoneId, i, conflictId);
      if (hud) { hud.classList.add('is-warm'); hud.textContent = vd.conflict; }
    }
  };

  const flushSpliceFrame = () => {
    spliceRaf.current = null;
    const sd = spliceDrag.current;
    if (!sd || !bounds) return;

    const rawVx = sd.invMatrix.a * sd.latestClientX + sd.invMatrix.c * sd.latestClientY + sd.invMatrix.e;
    const rawVy = sd.invMatrix.b * sd.latestClientX + sd.invMatrix.d * sd.latestClientY + sd.invMatrix.f;
    const [sx, sy] = fromView([rawVx, rawVy]);
    let coord = sd.axis === 'x' ? sx : sy;

    // Snap splice cut line to architectural grid too!
    if (grid.snapEnabled && !sd.altKey && metrics.stepUnits > 0) {
      const start = origin[sd.axis === 'x' ? 0 : 1];
      coord = start + Math.round((coord - start) / metrics.stepUnits) * metrics.stepUnits;
    }

    const span = sd.boundsMax - sd.boundsMin;
    const ratio = span > 1e-6 ? Math.max(0.12, Math.min(0.88, (coord - sd.boundsMin) / span)) : 0.5;
    sd.ratio = ratio;

    const room = projectRoom(sd.wallPoly, toView, { axis: sd.axis, ratio, enabled: true });
    paintFloor(sd.zoneId, room);
    const split = room.split!;

    const primaryAreaM2 = polygonAreaM2(split.primary, sd.activeScaleFactor);
    const secondaryAreaM2 = polygonAreaM2(split.secondary, sd.activeScaleFactor);
    const seamLengthM = split.seamLengthUnits * sd.activeScaleFactor;
    if (liveHudRef.current) {
      liveHudRef.current.hidden = false;
      liveHudRef.current.classList.add('is-warm');
      liveHudRef.current.textContent = `${sd.zoneName.split(' · ')[0]} 拼接 · 主 ${primaryAreaM2.toFixed(2)} + 副 ${secondaryAreaM2.toFixed(2)} m² · ${sd.detailCode} ${seamLengthM.toFixed(2)} m`;
    }

    onLiveGeometryFrame?.({
      kind: 'splice',
      zoneId: sd.zoneId,
      axis: sd.axis,
      ratio,
      primaryAreaM2,
      secondaryAreaM2,
      seamLengthM,
      scaleFactor: sd.activeScaleFactor,
    });
  };

  const computeScaleAreas = (nextScaleFactor: number): Record<string, number> => {
    const map: Record<string, number> = {};
    for (const z of matching) {
      map[z.id] = polygonAreaM2(getRoomPoints(z), nextScaleFactor);
    }
    return map;
  };

  const flushScaleFrame = () => {
    scaleRaf.current = null;
    const mult = pendingScaleMult.current;
    if (mult === null || !drawingScaleNum) return;
    const nextFactor = drawingScaleNum * mult;
    if (scaleReadoutRef.current) {
      scaleReadoutRef.current.textContent = `${mult.toFixed(2)}×`;
      scaleReadoutRef.current.title = `1 源单位 = ${nextFactor.toFixed(4)} m`;
    }
    // Live update Revit edge dimensions on the selected zone during scale drag!
    if (selectedZone && !roomSplices?.[selectedZone.id]?.enabled && bounds) {
      const pts = getRoomPoints(selectedZone);
      const viewPts = pts.map(p => toView(p));
      const inwardSign = signedViewArea(viewPts) >= 0 ? 1 : -1;
      const dimOffset = Math.max(bounds.width, bounds.height) / 34 / scale;
      updateEdgeVisualsDom(selectedZone.id, pts, nextFactor, inwardSign, dimOffset);
    }
    const areasByZone = computeScaleAreas(nextFactor);
    const sumArea = Object.values(areasByZone).reduce((a, b) => a + b, 0);
    if (liveHudRef.current) {
      liveHudRef.current.hidden = false;
      liveHudRef.current.classList.remove('is-warm');
      liveHudRef.current.textContent = `比例尺 ${mult.toFixed(2)}× · 地面主材总计 ${sumArea.toFixed(2)} m²`;
    }
    onLiveGeometryFrame?.({
      kind: 'scale',
      scaleMultiplier: mult,
      scaleFactor: nextFactor,
      areasByZone,
    });
  };

  const commitLiveGeometry = (commit: LiveGeometryCommit) => {
    onLiveGeometryEnd?.();
    onLiveGeometryCommit?.(commit);
  };

  const cancelPointerGeometry = (pointerId: number) => {
    if (drag.current?.id === pointerId) drag.current = null;
    const vd = vertexDrag.current, sd = spliceDrag.current;
    if (vd?.pointerId !== pointerId && sd?.pointerId !== pointerId) return;
    vertexDrag.current = spliceDrag.current = null;
    lastVertexTap.current = null;
    if (vertexRaf.current !== null) { cancelAnimationFrame(vertexRaf.current); vertexRaf.current = null; }
    if (spliceRaf.current !== null) { cancelAnimationFrame(spliceRaf.current); spliceRaf.current = null; }
    if (vd) {
      paintPreview(vd, {}, false);
      paintSnap();
      markConflict();
      showDirect('');
      if (textViewport?.hasPointerCapture(pointerId)) textViewport.releasePointerCapture(pointerId);
    }
    if (sd) paintFloor(sd.zoneId, projectRoom(sd.wallPoly, toView, roomSplices?.[sd.zoneId]));
    if (liveHudRef.current) { liveHudRef.current.hidden = true; liveHudRef.current.classList.remove('is-warm'); }
    onLiveGeometryEnd?.();
  };

  const deleteVertex = (zoneId: string, index: number) => {
    const zone = matching.find(z => z.id === zoneId);
    if (!zone || !liveEditEnabled || geometryScale === null || vertexDrag.current || spliceDrag.current) return;
    const ring = getRoomPoints(zone);
    lastVertexTap.current = null;
    if (constraints.some(c => involves(c, zoneId))) { onGeometryNotice?.('请先解除该分区的约束，再删除顶点。'); return; }
    setTarget(null);
    if (ring.length <= 4) { onGeometryNotice?.('分区至少需要 3 个顶点。'); return; }
    const points = removePolygonVertex(ring, index);
    if (!validRoomRing(points, geometryScale)) { onGeometryNotice?.('删除此点会形成无效分区。'); return; }
    commitLiveGeometry({ kind: 'vertex', zoneId, points, scaleFactor: geometryScale,
      areaM2: polygonAreaM2(points, geometryScale), clampedToWall: false, noteOverride: '删除控制点 V' + (index + 1) });
  };

  const commitScaleSlider = () => {
    if (!scaleDragging.current || !drawingScaleNum) return;
    scaleDragging.current = false;
    if (scaleRaf.current !== null) {
      cancelAnimationFrame(scaleRaf.current);
      scaleRaf.current = null;
    }
    if (liveHudRef.current) liveHudRef.current.hidden = true;
    const mult = pendingScaleMult.current ?? (scaleInputRef.current ? Number(scaleInputRef.current.value) : scaleMultiplier);
    pendingScaleMult.current = null;
    const nextFactor = drawingScaleNum * mult;
    const areasByZone = computeScaleAreas(nextFactor);
    commitLiveGeometry({
      kind: 'scale',
      scaleMultiplier: mult,
      scaleFactor: nextFactor,
      areasByZone,
    });
  };

  function showDirect(value: string) {
    directText.current = value;
    if (directHud.current) {
      directHud.current.hidden = !value;
      directHud.current.textContent = '输入尺寸/位移  ' + value + '　 Enter 应用 · Esc 取消';
    }
  }

  function smartAnchor(id: string, i: number, n: number): AnchorMode {
    const locked = (k: number) => constraints.some(c => c.active && (c.kind === 'edge_length'
      ? c.zoneId === id && c.edgeIndex === k
      : 'a' in c && [c.a, c.b].some(ref => ref.zoneId === id && ref.edgeIndex === k)));
    return locked((i + 1) % n) && !locked((i + n - 1) % n) ? 'end' : 'start';
  }

  function toggleLock(zoneId: string, edgeIndex?: number) {
    const zone = matching.find(z => z.id === zoneId);
    if (!zone || !authoring?.editableGeometry || !liveEditEnabled || geometryScale === null) return;
    const points = getRoomPoints(zone);
    const matches = (c: CanvasConstraint) => edgeIndex === undefined
      ? c.kind === 'orthogonal' && c.zoneId === zoneId && c.vertexIndex === undefined
      : c.kind === 'edge_length' && c.zoneId === zoneId && c.edgeIndex === edgeIndex;
    const next = constraints.filter(c => !matches(c));
    if (!constraints.some(c => c.active && matches(c))) {
      const id = crypto.randomUUID();
      const constraint: CanvasConstraint = edgeIndex === undefined
        ? { id, active: true, kind: 'orthogonal', zoneId }
        : { id, active: true, kind: 'edge_length', zoneId, edgeIndex,
            lengthM: edgeFrame(points, edgeIndex).length * geometryScale };
      if (!satisfied(constraint, { [zoneId]: points }, { [zoneId]: geometryScale })) {
        onGeometryNotice?.('请先将各墙角调整为直角，再锁定正交。');
        return;
      }
      next.push(constraint);
    }
    markConflict();
    setInlineDim(null);
    commitLiveGeometry({ kind: 'vertex', zoneId, points, constraints: next,
      areaM2: polygonAreaM2(points, geometryScale), scaleFactor: geometryScale, clampedToWall: false });
  }

  function applyNumber(selection: DraftTarget, value: string, anchor?: AnchorMode) {
    const { zoneId, edgeIndex: i } = selection;
    const zone = matching.find(z => z.id === zoneId);
    if (!liveEditEnabled || !zone || !activeScaleFactor) {
      onGeometryNotice?.('请先校准图纸比例。');
      return;
    }
    const vd = vertexDrag.current;
    const points = vd?.original ?? getRoomPoints(zone);
    const n = points.length - 1;
    if (i < 0 || i >= n) return;
    if (vd && vertexRaf.current !== null) {
      cancelAnimationFrame(vertexRaf.current);
      flushVertexFrame();
    }
    const factor = activeScaleFactor;
    let conflictId: string | undefined;
    try {
      const edge = edgeFrame(points, i);
      let candidate: Point2D[];
      let kind: 'vertex' | 'edge_offset' | 'edge_length';
      if (vd && (vd.moved || vd.edge)) {
        const { valueM, relative } = parseDimensionInput(value);
        kind = vd.edge ? 'edge_offset' : 'vertex';
        if (vd.edge) {
          const sign = !relative && dot(vd.delta, edge.normal) < 0 ? -1 : 1;
          candidate = driveEdgeOffset(points, i, sign * valueM, factor);
        } else {
          candidate = moveVertex(points, i, along(points[i], unitVector(vd.delta), valueM / factor));
        }
      } else {
        kind = 'edge_length';
        const { lengthM } = parseDimensionInput(value, edge.length * factor);
        candidate = driveEdgeLength(points, i, lengthM, factor,
          anchor ?? (selection.vertex ? 'end' : smartAnchor(zoneId, i, n)));
      }
      const result = solve(zoneId, candidate, kind, kind === 'vertex' ? [i] : [i, (i + 1) % n], vd ?? undefined);
      if (!result.ok) {
        conflictId = result.conflicts[0].constraintId;
        throw new Error(result.conflicts[0].message);
      }
      if (vd) cancelPointerGeometry(vd.pointerId);
      showDirect('');
      setInlineDim(null);
      markConflict();
      const next = result.zonesById[zoneId];
      if (result.movedZoneIds.length) commitLiveGeometry({ kind: 'vertex', zoneId, points: next,
        multiZones: changedRings(result), scaleFactor: factor, areaM2: polygonAreaM2(next, factor), clampedToWall: false });
    } catch (err) {
      if (conflictId) markConflict(zoneId, i, conflictId);
      onGeometryNotice?.((err as Error).message);
    }
  }

  const commitInlineDim = () => {
    if (inlineDim) applyNumber(inlineDim, inlineDim.value, inlineDim.anchor);
  };

  useEffect(() => {
    const vd = vertexDrag.current;
    if (!vd?.moved || vd.released) return;
    if (vertexRaf.current !== null) cancelAnimationFrame(vertexRaf.current);
    vertexRaf.current = requestAnimationFrame(flushVertexFrame);
  }, [snap]);

  useEffect(() => {
    function keys(e: KeyboardEvent) {
      if (!liveEditEnabled || e.ctrlKey || e.metaKey || e.isComposing ||
          (e.target instanceof Element && e.target.closest('input,select,textarea,[contenteditable=true]')) ||
          hasOpenOverlay()) return;
      const vd = vertexDrag.current;
      if (e.key === 'Shift' || e.key === 'Alt') {
        const sd = spliceDrag.current;
        if (sd && e.key === 'Alt') {
          sd.altKey = e.altKey;
          if (sd.moved && spliceRaf.current === null) spliceRaf.current = requestAnimationFrame(flushSpliceFrame);
        }
        if (vd) {
          vd.altKey = e.altKey;
          vd.shiftKey = e.shiftKey;
          if (vd.moved && !vd.released && vertexRaf.current === null) vertexRaf.current = requestAnimationFrame(flushVertexFrame);
        }
        return;
      }
      if (e.type === 'keyup') return;
      if (e.key === 'F3') {
        e.preventDefault();
        if (!e.repeat) setSnap(s => ({ ...s, enabled: !s.enabled }));
        return;
      }
      if (tool) {
        if (e.key === 'Escape') openTool(null);
        return;
      }
      if (e.key === 'Escape') {
        if (vd) cancelPointerGeometry(vd.pointerId);
        setTarget(null);
        setInlineDim(null);
        setPicking(false);
        showDirect('');
        markConflict();
        return;
      }
      const selection = vd ? { zoneId: vd.zoneId, edgeIndex: vd.vertexIndex, vertex: !vd.edge } : target;
      if (!selection || inlineDim || picking || !overlay || selection.zoneId !== selectedZone?.id) return;
      const text = directText.current;
      if (/^[0-9.+-]$/.test(e.key) || (text && /^[mc]$/i.test(e.key))) showDirect((text + e.key).slice(0, 32));
      else if (text && e.key === 'Backspace') {
        showDirect(text.slice(0, -1));
        if (vd?.released && text.length === 1) cancelPointerGeometry(vd.pointerId);
      }
      else if (text && e.key === 'Enter') applyNumber(selection, text);
      else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    }
    window.addEventListener('keydown', keys, true);
    window.addEventListener('keyup', keys, true);
    return () => {
      window.removeEventListener('keydown', keys, true);
      window.removeEventListener('keyup', keys, true);
    };
  });

  const regionList = (
    <div className="ds-region-list">
      {board.zones.map(z => (
        <button key={z.id} className={selected.includes(z.id) ? 'selected' : ''} onClick={() => onSelect(z.id)}>
          {z.name}
          <span>{board.finishes.find(f => f.id === z.finish_id)?.code || '待编号'}</span>
          {!z.drawing_id && <small>未绑定图纸</small>}
        </button>
      ))}
    </div>
  );

  if (!drawing) {
    const canDirectImport = typeof authoring?.onImportFloorplan === 'function';
    return (
      <div className="ds-empty">
        <FileUp size={30} />
        <h2>从建筑图纸开始</h2>
        <p>导入 PDF、DXF 或平面图片，保留墙线、门窗与文字，再校准比例并叠加材料区域。</p>
        {((!fixedStudy && !authoring) || canDirectImport) && <button
          onClick={() => (canDirectImport ? authoring.onImportFloorplan?.() : ctx.navigate('projects'))}
        >
          {canDirectImport ? '导入底图（PDF / DXF / 图片）' : '去项目导入图纸'}
        </button>}
        <small>DWG 请先从 CAD 软件导出 PDF / DXF，或直接拖拽底图到画布。</small>
        {unbound.length > 0 && <details><summary>已有 {unbound.length} 个材料区域 · 尚未绑定图纸</summary>{regionList}</details>}
      </div>
    );
  }

  const preview =
    authoring?.preview ??
    (isGuestModeActive() && bounds
      ? buildGuestFloorplanPreviewUrl(drawing, bounds)
      : url(`drawings/${drawing.id}/preview?page=${page}&expected_revision=${drawing.revision}`, ctx.workspace));
  const available = !!bounds && bounds.width > 0 && bounds.height > 0 && view?.preview_supported;
  const maxSpan = bounds ? Math.max(bounds.width, bounds.height) : 1000;
  const vertexRadius = Math.max(maxSpan / 260 / scale, screenScale ? 2.8 / screenScale : 0);
  const wallSnapTol = maxSpan / 150 / scale;
  const selectedBounds = selectedZone?.points?.length ? polygonBounds(getRoomPoints(selectedZone)) : null;
  const compact = liveEditEnabled && showDims && !!selectedBounds && screenScale > 0 &&
    Math.min(selectedBounds.maxX - selectedBounds.minX, selectedBounds.maxY - selectedBounds.minY) * screenScale < 90;
  const dimOffset = compact ? -25 / screenScale : Math.max(maxSpan / 32 / scale, screenScale ? 23 / screenScale : 0);
  const dimFontSize = screenScale ? 11 / screenScale : maxSpan / 52 / scale;
  const dimPillW = dimFontSize * (compact ? 4.4 : 5);
  const dimPillH = dimFontSize * 1.7;
  const plan = { drawing_id: drawing.id, drawing_revision: drawing.revision, page };
  const sourcePoint = (clientX: number, clientY: number): Point2D | null => {
    const ctm = rotGroupRef.current?.getScreenCTM();
    if (!ctm || !bounds) return null;
    const p = new DOMPoint(clientX, clientY).matrixTransform(ctm.inverse());
    if (p.x < 0 || p.x > bounds.width || p.y < 0 || p.y > bounds.height) return null;
    return fromView([p.x, p.y]).map((v) => Number(v.toFixed(8))) as Point2D;
  };
  const nearMark = (a: Point2D, b: Point2D, pixels: number): boolean => {
    const ctm = rotGroupRef.current?.getScreenCTM();
    return !!ctm && Math.hypot(a[0] - b[0], a[1] - b[1]) * Math.hypot(ctm.a, ctm.b) <= pixels;
  };
  const finishDrawing = () => {
    if (!authoring || authoring.disabled || marks.length < 3) return;
    const closed = [...marks, marks[0]];
    if (!validRoomRing(closed, geometryScale ?? 0)) { setToolError('分区须有面积，边界不可交叉。'); return; }
    if (authoring.addRoom(closed, plan)) openTool(null);
  };
  const addMark = (event: MouseEvent<SVGSVGElement>) => {
    if (panGesture.current || !tool || !authoring || authoring.disabled || !loaded) return;
    if (tool === 'magic') {
      if (magicBusy || !authoring.magicPick) return;
      const pt = sourcePoint(event.clientX, event.clientY);
      if (!pt) { setToolError('请在底图范围内点击房间内部。'); return; }
      const reqSeq = ++magicSeqRef.current;
      const planSnapshot = { ...plan };
      setToolError('');
      setPendingMagic(null);
      setMagicBusy(true);
      void authoring.magicPick(pt).then(({ data, error: pickErr }) => {
        if (reqSeq !== magicSeqRef.current) return;
        const latestAuth = authoringRef.current;
        setMagicBusy(false);
        if (!latestAuth || latestAuth.disabled) return;
        if (!data || pickErr) {
          const msg = pickErr || '未识别出闭合房间，可切换“强力”档或点“补封口线”封住门洞缺口。';
          setToolError(msg);
          onGeometryNotice?.(msg);
          return;
        }
        if (data.requires_review || data.touches_border) {
          setPendingMagic(data);
          setToolError(data.warnings?.[0] || '该轮廓存在缺口或面积重叠提示，请确认采纳或改用封口线。');
          return;
        }
        const ok = latestAuth.addRoom(data.points, planSnapshot, data.name);
        if (ok) {
          const ms = data.elapsed_ms != null ? `（${Math.round(data.elapsed_ms)}ms）` : '';
          onGeometryNotice?.(`已一键识房添加分区${ms} · 可继续点击下一间或按 Ctrl+Z 撤销`);
        }
      });
      return;
    }
    if (tool === 'seal') {
      const pt = sourcePoint(event.clientX, event.clientY);
      if (!pt) { setToolError('请在底图范围内放置封口线端点。'); return; }
      if (marks.length === 0) {
        setToolError('');
        setMarks([pt]);
      } else {
        authoring.onAddSeal?.([marks[0], pt]);
        setMarks([]);
        setToolError('');
        setTool('magic');
        onGeometryNotice?.('已添加临时封口线 · 现在可直接点击房间内部识房');
      }
      return;
    }
    if (tool === 'calibrate' && marks.length >= 2) return;
    const raw = sourcePoint(event.clientX, event.clientY);
    const point = raw && tool === 'draw' ? draftSnap(raw, event).point : raw;
    if (!point) { setToolError('请在底图范围内选点。'); return; }
    const last = marks.at(-1);
    if (tool === 'draw' && marks.length >= 3 && (event.detail > 1 || nearMark(point, marks[0], 10))) {
      finishDrawing();
      return;
    }
    if (last && nearMark(last, point, 2)) {
      setToolError('请与上一点拉开距离。');
      return;
    }
    if (marks.length >= EDIT_VERTEX_LIMIT) { setToolError('最多可绘制 59 个顶点。'); return; }
    setToolError('');
    setMarks([...marks, point]);
  };
  const applyCalibration = () => {
    if (!authoring || authoring.disabled || marks.length !== 2) return;
    const parsed = /^(\d+(?:\.\d{1,12})?)\s*(mm|m)$/i.exec(knownLength.trim());
    const length = parsed ? Number(parsed[1]) / (parsed[2].toLowerCase() === 'mm' ? 1000 : 1) : 0;
    if (!parsed || length <= 0 || length > 1e6) { setToolError('请输入有效的毫米或米长度，如 3600mm。'); return; }
    const [whole, fraction = ''] = parsed[1].split('.');
    const digits = whole + fraction;
    const decimals = fraction.length + (parsed[2].toLowerCase() === 'mm' ? 3 : 0);
    const padded = digits.padStart(decimals + 1, '0');
    const lengthM = decimals ? padded.slice(0, -decimals) + '.' + padded.slice(-decimals) : padded;
    if (authoring.calibrate({ points: [marks[0], marks[1]], length_m: lengthM, drawing_id: plan.drawing_id, page })) openTool(null);
  };
  const guide = tool ? [...marks, ...(pointer && marks.length && (tool === 'draw' || marks.length === 1) ? [pointer] : [])].map(toView) : [];
  const dimensionMid = guide.length === 2 ? [(guide[0][0] + guide[1][0]) / 2, (guide[0][1] + guide[1][1]) / 2] : null;

  const selectedWallPts = selectedZone ? getWallPoints(selectedZone) : [];
  const origin = vertexDrag.current?.wallOrigin ?? resolveGridOrigin(grid, selectedWallPts, bounds);
  const metrics = computeGridOverlayMetrics(grid, origin, geometryScale ?? 0, toView);
  const draftSnap = (p: Point2D, event: { shiftKey: boolean; altKey: boolean }) =>
    resolveSnap({ point: p, anchor: marks.at(-1), index: buildSnapIndex({ ...pageRings(),
      ...(marks.length ? { draft: [...marks, marks[0]] } : {}) }), settings: snap, viewScale: screenScale || 1,
      shiftKey: event.shiftKey, altKey: event.altKey, grid: { ...grid, origin, stepUnits: metrics.stepUnits } });

  const prompt = tool && (
    <form className="ds-author-prompt" onSubmit={(event) => { event.preventDefault(); if (tool === 'calibrate') applyCalibration(); else if (tool === 'draw') finishDrawing(); }}>
      {tool === 'magic' ? (
        <>
          <span role="status">
            {magicBusy ? '正在极速识房…' : pendingMagic ? '候选轮廓待复核（可能存在门洞缺口）' : '魔棒识房：点击任意房间空白处一键成区'}
          </span>
          {pendingMagic && (
            <>
              <button type="button" className="dt-primary" onClick={() => { if (authoring?.addRoom(pendingMagic.points, plan, pendingMagic.name)) { setPendingMagic(null); setToolError(''); } }}>
                确认采纳
              </button>
              <button type="button" onClick={() => { setPendingMagic(null); setMarks([]); setTool('seal'); }}>
                改用封口线
              </button>
            </>
          )}
          <button type="button" onClick={() => { setPendingMagic(null); setMarks([]); setTool('seal'); }}>
            补封口线{authoring?.manualSeals?.length ? ` (${authoring.manualSeals.length})` : ''}
          </button>
        </>
      ) : tool === 'seal' ? (
        <span role="status">封口线：在门洞或墙体缺口两端依次点选 2 点（{marks.length}/2），完成后自动返回魔棒识房</span>
      ) : tool === 'calibrate' && marks.length === 2 ? (
        <>
          <input autoFocus aria-label="实际长度" placeholder="3600mm 或 3.6m" maxLength={32} value={knownLength} onChange={(e) => setKnownLength(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') openTool(null); }} />
          <button type="submit" disabled={authoring?.disabled}>应用比例</button>
        </>
      ) : (
        <>
          <span role="status">{tool === 'draw' ? `点击顶点 · ${marks.length} 点` : `在底图上选点 ${marks.length === 0 ? 'A' : 'B'}`}</span>
          {tool === 'draw' && <button type="submit" disabled={marks.length < 3 || authoring?.disabled}>完成绘制</button>}
        </>
      )}
      <button type="button" onClick={() => { setPendingMagic(null); openTool(null); }}>{tool === 'magic' || tool === 'seal' ? '结束' : '取消'}</button>
      {toolError && <span role="alert">{toolError}</span>}
    </form>
  );
  const primary = authoring?.primary;
  const draftHint = error || (!loaded ? '正在载入图纸' : authoring?.disabled ? '请先完成当前输入或等待同步' : undefined);
  return (
    <div className="drawing-surface">
      <div className="ds-toolbar">
        {fixedStudy && (imported || drawings.length === 1) ? (
          <span className="ds-filename" title={drawing.filename}>{drawing.filename}</span>
        ) : (
          <select aria-label="底图文件" value={drawing.id} onChange={e => { setDrawingId(e.target.value); setPage(1); }}>
            {drawings.map(d => <option key={d.id} value={d.id}>{d.filename}</option>)}
          </select>
        )}
        {(view?.pages.length ?? 0) > 1 && (
          <select aria-label="底图页码" value={page} onChange={e => setPage(Number(e.target.value))}>
            {view?.pages.map(p => <option key={p.page} value={p.page}>第 {p.page} 页</option>)}
          </select>
        )}
        {Boolean(drawing.document_id) && <a href={url(`documents/${drawing.document_id}/file`, ctx.workspace)} target="_blank" rel="noreferrer">原文件</a>}
        <span className="ds-version">v{drawing.revision}</span>
        {matching.length > 0 && canAdopt && (
          <>
            {drawing.format.toLowerCase() === 'dxf' && (
              <select aria-label="DXF 导出模式" title="独立叠加适用于旧版 DXF；原图副本要求 R2004 及以上" value={exportMode} onChange={e => setExportMode(e.target.value as 'overlay' | 'source_copy')}>
                <option value="overlay">独立叠加</option>
                <option value="source_copy">原图副本 · R2004+</option>
              </select>
            )}
            <a
              className="ds-export"
              aria-label="导出 Hatch DXF"
              title={drawing.format.toLowerCase() === 'pdf' ? '独立区域叠加，使用 PDF 页点坐标，未换算 CAD 单位；原文件保留' : exportMode === 'source_copy' ? '原图副本要求 R2004 及以上；旧版请选择独立叠加，原文件保留' : '独立区域叠加，不含原图；原文件保留'}
              href={url(`workbenches/${board.id}/drawing-export?drawing_id=${drawing.id}&page=${page}&mode=${drawing.format.toLowerCase() === 'dxf' ? exportMode : 'overlay'}&expected_revision=${board.revision}&expected_drawing_revision=${drawing.revision}`, ctx.workspace)}
            >
              <Download size={14} />DXF
            </a>
          </>
        )}
      </div>

      {primary && (tool ? prompt : (
        <div className="ds-plan-actions" role="group" aria-label="平面绘制">
          {primary.contours}
          {authoring?.magicPick && (
            <button type="button" disabled={!!draftHint} title={draftHint || '点击任意房间空白处一键提取闭合分区'} onClick={() => openTool('magic')}>
              <Wand2 size={14} />魔棒识房
            </button>
          )}
          <button type="button" disabled={!!draftHint} title={draftHint} onClick={() => openTool('calibrate')}>
            <Ruler size={14} />校准比例{baseScaleFactor && <span>✓ 已校准</span>}
          </button>
          <button type="button" disabled={!!draftHint} title={draftHint} onClick={() => openTool('draw')}>
            <Plus size={14} />{primary.empty ? '手绘分区' : '新增分区'}
          </button>
        </div>
      ))}
      <div className="ds-tools">
        {canAdopt && (
          <button className={boundaryMode ? 'active' : ''} aria-label="选择候选边界" aria-pressed={boundaryMode} onClick={() => { setBoundaryMode(!boundaryMode); setSourceRegionId(''); }}>
            <ScanLine size={16} /><span>边界</span>
          </button>
        )}
        {authoring && <label><input type="checkbox" checked={showUnderlay} onChange={e => setShowUnderlay(e.target.checked)} />底图</label>}
        <label htmlFor="ds-overlay-toggle"><input id="ds-overlay-toggle" name="ds_overlay" type="checkbox" checked={overlay} onChange={e => setOverlay(e.target.checked)} />地面</label>
        {liveEditEnabled && (
          <>
            <label htmlFor="ds-walls-toggle" className="ds-wall-toggle"><input id="ds-walls-toggle" name="ds_walls" type="checkbox" checked={showWalls} onChange={e => setShowWalls(e.target.checked)} />墙面</label>
            <label htmlFor="ds-dims-toggle"><input id="ds-dims-toggle" name="ds_dims" type="checkbox" checked={showDims} onChange={e => setShowDims(e.target.checked)} />标注</label>
            <div className="ds-grid-snap ds-drafting">
              <label><input type="checkbox" checked={grid.visible} onChange={e => setGrid({ ...grid, visible: e.target.checked })} /><Grid3X3 size={11} />网格显示</label>
              <label><input type="checkbox" checked={grid.snapEnabled} onChange={e => setGrid({ ...grid, snapEnabled: e.target.checked })} />网格捕捉</label>
              <select aria-label="网格捕捉步长" value={grid.stepM} onChange={e => setGrid({ ...grid, stepM: Number(e.target.value) })}>
                {GRID_STEPS.map(s => <option key={s} value={s}>{s * 1000}mm</option>)}
              </select>
              <select aria-label="网格原点" value={grid.originMode} onChange={e => {
                const originMode = e.target.value as GridSettings['originMode'];
                setGrid({ ...grid, originMode });
                if (originMode === 'custom' && !grid.customOrigin) openTool(null);
                setPicking(originMode === 'custom' && !grid.customOrigin);
              }}>
                <option value="room">房间角点</option><option value="drawing">图纸原点</option><option value="custom">自定义原点</option>
              </select>
              <button type="button" aria-pressed={picking} onClick={() => { openTool(null); setPicking(!picking); }}>拾取原点</button>
              <label title="Alt 暂停捕捉"><input type="checkbox" checked={snap.enabled} onChange={e => setSnap({ ...snap, enabled: e.target.checked })} />对象捕捉 F3</label>
              <select aria-label="方向约束" value={snap.polarMode} onChange={e => setSnap({ ...snap, polarMode: e.target.value as SnapSettings['polarMode'] })}>
                <option value="off">自由方向</option><option value="ortho">正交</option><option value="polar45">极轴 45°</option>
              </select>
              {authoring?.editableGeometry && <>
                <label><input type="checkbox" checked={cascade} onChange={e => setCascade(e.target.checked)} />共享墙联动</label>
                <label><input type="checkbox" disabled={!selectedWallPts.length}
                  checked={constraints.some(c => c.active && c.kind === 'orthogonal' && c.zoneId === selectedZone?.id && c.vertexIndex === undefined)}
                  onChange={() => selectedZone && toggleLock(selectedZone.id)} />正交锁定</label>
              </>}
            </div>
          </>
        )}

        {liveEditEnabled && drawingScaleNum && !authoring?.editableGeometry && (
          <div className="ds-live-scale" title="实时微调图纸比例尺（60fps 本地算量，松手后自动对齐后端 Decimal）">
            <label htmlFor="ds-scale-slider">比例尺</label>
            <input
              ref={scaleInputRef}
              id="ds-scale-slider"
              aria-label="实时调整图纸比例尺"
              type="range"
              min="0.5"
              max="2.0"
              step="0.005"
              defaultValue={scaleMultiplier}
              disabled={!available || !!error}
              onPointerDown={() => { scaleDragging.current = true; setInlineDim(null); }}
              onInput={e => {
                scaleDragging.current = true;
                pendingScaleMult.current = Number(e.currentTarget.value);
                if (scaleRaf.current === null) {
                  scaleRaf.current = requestAnimationFrame(flushScaleFrame);
                }
              }}
              onPointerUp={commitScaleSlider}
              onKeyUp={commitScaleSlider}
              onBlur={commitScaleSlider}
            />
            <span ref={scaleReadoutRef} className="ds-scale-readout tabular-nums" title={`1 源单位 = ${(drawingScaleNum * scaleMultiplier).toFixed(4)} m`}>
              {scaleMultiplier.toFixed(2)}×
            </span>
            {hasGeometryEdits && onResetGeometry && (
              <button
                type="button"
                className="ds-reset-geo"
                title="复位拖拽顶点、控制点、拼接与比例尺到原始图纸边界"
                onClick={() => { setInlineDim(null); onResetGeometry(); }}
              >
                <RotateCw size={12} />复位
              </button>
            )}
          </div>
        )}

        {authoring && !primary && (
          <div className="ds-author-tools">
            <button type="button" aria-pressed={tool === 'calibrate'} disabled={!loaded || authoring.disabled} onClick={() => openTool(tool === 'calibrate' ? null : 'calibrate')}>
              <Ruler size={13} />校准比例
            </button>
            <button type="button" aria-pressed={tool === 'draw'} disabled={!loaded || authoring.disabled} onClick={() => openTool(tool === 'draw' ? null : 'draw')}>
              <Plus size={13} />新增分区
            </button>
          </div>
        )}

        <div>
          <button aria-label="逆时针旋转图纸" title="逆时针旋转，仅改变观看方向" disabled={!available || !!error} onClick={() => { setRotation(r => (r + 270) % 360); fit(); }}><RotateCcw size={15} /></button>
          {!fixedScreenType && <>
            <button aria-label="缩小图纸" disabled={!available || !!error} onClick={() => zoomBy(1 / 1.5)}><Minus size={15} /></button>
            <button aria-label="适合图面" disabled={!available || !!error} onClick={fit}><Maximize size={15} /><span>{Math.round(scale * 100)}%</span></button>
            <button aria-label="放大图纸" disabled={!available || !!error} onClick={() => zoomBy(1.5)}><Plus size={15} /></button>
          </>}
        </div>
      </div>

      {error ? (
        <div className="ds-failure" role="alert"><p>{error}</p><button onClick={() => { setError(''); setRetry(n => n + 1); }}><RefreshCw size={15} />重试预览</button></div>
      ) : !view ? (
        <div className="ds-loading" role="status">正在读取原图…</div>
      ) : !available ? (
        <div className="ds-failure">此图纸暂不能生成预览，请查看原文件或导出 PDF / DXF。</div>
      ) : (
        <div ref={canvasRef} className="ds-canvas" data-hand={panMode || spaceHeld || undefined}>
          {fixedScreenType && (
            <div className="ds-navigation" role="group" aria-label="图纸导航">
              <button type="button" aria-label="抓手" title="抓手 · 空格或中键拖动" aria-pressed={panMode}
                onClick={() => setPanMode(on => !on)}><Hand size={15} /></button>
              <button type="button" aria-label="缩小图纸" disabled={scale <= MIN_ZOOM} onClick={() => zoomBy(1 / 1.25)}><Minus size={14} /></button>
              <button type="button" className="ds-zoom-value" title="适合图面" onClick={fit}>{Math.round(scale * 100)}%</button>
              <button type="button" aria-label="放大图纸" disabled={scale >= MAX_ZOOM} onClick={() => zoomBy(1.25)}><Plus size={14} /></button>
              <button type="button" aria-label="适合图面" onClick={fit}>适合</button>
            </div>
          )}
          {!authoring?.primary && prompt}
          {!loaded && <div className="ds-loading" role="status">正在加载图纸…</div>}
          {liveEditEnabled && selectedWallPts.length - 1 > EDIT_VERTEX_LIMIT && (
            <div className="ds-live-hud" role="status">当前轮廓有 {selectedWallPts.length - 1} 个顶点，超过 {EDIT_VERTEX_LIMIT} 个的轮廓仅支持查看和拼接。</div>
          )}
          <div ref={liveHudRef} className="ds-live-hud tabular-nums" hidden aria-live="off" />
          <div ref={directHud} className="ds-live-hud ds-direct" hidden role="status" />
          {picking && <div className="ds-live-hud">点击图纸设置网格原点 · Esc 取消</div>}
          {/* Revit-style click-to-type floating edge dimension input */}
          {inlineDim && (
            <div
              className="ds-inline-dim-box"
              style={{ left: `${inlineDim.x}px`, top: `${inlineDim.y}px` }}
              onPointerDown={e => e.stopPropagation()}
              onMouseDown={e => e.stopPropagation()}
            >
              <label htmlFor="ds-inline-dim-input">L{inlineDim.edgeIndex + 1}</label>
              <input
                ref={inlineInputRef}
                id="ds-inline-dim-input"
                aria-label={`编辑边 L${inlineDim.edgeIndex + 1} 长度（米）`}
                className="tabular-nums"
                inputMode="decimal"
                value={inlineDim.value}
                onChange={e => setInlineDim({ ...inlineDim, value: e.target.value })}
                onKeyDown={e => {
                  if (e.key === 'Enter') { e.preventDefault(); commitInlineDim(); }
                  if (e.key === 'Escape') { e.preventDefault(); setInlineDim(null); }
                }}
              />
              <select aria-label="边长锚点" value={inlineDim.anchor}
                onChange={e => setInlineDim({ ...inlineDim, anchor: e.target.value as AnchorMode })}>
                <option value="start">固定起点</option><option value="center">居中</option><option value="end">固定终点</option>
              </select>
              <button type="button" className="ds-inline-dim-ok" aria-label="确认边长" onClick={commitInlineDim}>
                <Check size={11} />
              </button>
            </div>
          )}

          <svg
            role="group"
            ref={setTextViewport}
            tabIndex={fixedStudy ? 0 : undefined}
            onClick={addMark}
            onAuxClick={e => { if (e.button === 1) e.preventDefault(); }}
            onPointerLeave={() => { if (tool) { setPointer(null); paintSnap(); } }}
            onKeyDown={e => {
              if (hasOpenOverlay()) return;
              if (e.key === 'Escape' && (vertexDrag.current || spliceDrag.current)) {
                cancelPointerGeometry((vertexDrag.current ?? spliceDrag.current)!.pointerId);
                e.preventDefault();
                return;
              }
              if (!fixedStudy || e.altKey || e.metaKey || e.ctrlKey || inlineDim) return;
              if (tool && (e.key === 'Escape' || e.key === 'Enter')) {
                e.preventDefault();
                e.stopPropagation();
                if (e.key === 'Escape') openTool(null);
                else if (tool === 'draw') finishDrawing();
                return;
              }
              const step = (e.shiftKey ? .24 : .08) / scale;
              if (e.key === 'Home') { e.preventDefault(); fit(); }
              else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
                e.preventDefault();
                const view = latestView.current;
                const [x, y] = view.pan;
                updateView({ ...view, pan: [
                  x + (e.key === 'ArrowLeft' ? 1 : e.key === 'ArrowRight' ? -1 : 0) * displayWidth * step,
                  y + (e.key === 'ArrowUp' ? 1 : e.key === 'ArrowDown' ? -1 : 0) * displayHeight * step,
                ] });
              }
            }}
            aria-label={`${drawing.filename} 建筑图纸`}
            className={loaded ? (tool || picking ? 'ds-authoring' : '') : 'ds-not-loaded'}
            viewBox={computeViewBox(displayWidth, displayHeight, scale, pan).join(' ')}
            onPointerDown={e => {
              if (e.button === 1) e.preventDefault();
              if (vertexDrag.current?.released) cancelPointerGeometry(vertexDrag.current.pointerId);
              if (vertexDrag.current || spliceDrag.current || drag.current) return;
              panGesture.current = e.button === 1 || (e.button === 0 && (panMode || spaceHeld));
              if (panGesture.current) {
                e.preventDefault();
                setPointer(null);
                paintSnap();
                startPan(e);
                return;
              }
              if (e.button !== 0) return;
              showDirect('');
              markConflict();
              if (picking) {
                const picked = sourcePoint(e.clientX, e.clientY);
                if (picked) { setGrid({ ...grid, originMode: 'custom', customOrigin: picked }); setPicking(false); }
                return;
              }
              if (tool) { e.currentTarget.focus({ preventScroll: true }); return; }
              const target = e.target as Element;
              if (!target.closest('[data-vertex-index]')) lastVertexTap.current = null;

              // 0a. Click on a Revit dimension pill -> open inline typing box!
              const dimEl = liveEditEnabled && activeScaleFactor !== null ? target.closest('[data-dim-edge]') : null;
              if (dimEl && canvasRef.current && activeScaleFactor !== null) {
                const dZoneId = dimEl.getAttribute('data-dim-zone');
                const dEdgeIdx = Number(dimEl.getAttribute('data-dim-edge'));
                const targetZone = matching.find(z => z.id === dZoneId);
                if (targetZone && Number.isInteger(dEdgeIdx)) {
                  e.preventDefault();
                  e.stopPropagation();
                  const pts = getRoomPoints(targetZone);
                  const n = pts.length - 1;
                  const a = pts[dEdgeIdx];
                  const b = pts[(dEdgeIdx + 1) % n];
                  const curLenM = Math.hypot(b[0] - a[0], b[1] - a[1]) * activeScaleFactor;
                  const cRect = canvasRef.current.getBoundingClientRect();
                  const pRect = dimEl.getBoundingClientRect();
                  const x = Math.max(120, Math.min(cRect.width - 120, pRect.left - cRect.left + pRect.width * 0.5));
                  const y = Math.max(26, Math.min(cRect.height - (fixedScreenType ? 72 : 26), pRect.top - cRect.top + pRect.height * 0.5));
                  setTarget({ zoneId: targetZone.id, edgeIndex: dEdgeIdx });
                  if (target.closest('[data-dim-lock]')) { toggleLock(targetZone.id, dEdgeIdx); return; }
                  setInlineDim({ zoneId: targetZone.id, edgeIndex: dEdgeIdx, value: Number(curLenM.toFixed(6)) + 'm',
                    anchor: smartAnchor(targetZone.id, dEdgeIdx, n), x, y, openedAt: Date.now() });
                  return;
                }
              }

              // The insert button sits off centre to leave the midpoint available for a push.
              const addEl = liveEditEnabled && geometryScale !== null ? target.closest('[data-add-vertex-edge]') : null;
              if (addEl && geometryScale !== null) {
                const aZoneId = addEl.getAttribute('data-add-vertex-zone');
                const aEdgeIdx = Number(addEl.getAttribute('data-add-vertex-edge'));
                const targetZone = matching.find(z => z.id === aZoneId);
                if (targetZone && Number.isInteger(aEdgeIdx)) {
                  e.stopPropagation();
                  setInlineDim(null);
                  setTarget(null);
                  if (constraints.some(c => involves(c, targetZone.id))) { onGeometryNotice?.('请先解除该分区的约束，再添加顶点。'); return; }
                  const currentPts = getRoomPoints(targetZone);
                  const nextPts = insertPolygonVertex(currentPts, aEdgeIdx);
                  if (!validRoomRing(nextPts, geometryScale)) { onGeometryNotice?.('无法在此边添加控制点。'); return; }
                  const areaM2 = polygonAreaM2(nextPts, geometryScale);
                  commitLiveGeometry({
                    kind: 'vertex',
                    zoneId: targetZone.id,
                    points: nextPts,
                    areaM2,
                    scaleFactor: geometryScale,
                    clampedToWall: false,
                    noteOverride: `在边 L${aEdgeIdx + 1} 添加控制点（当前 ${nextPts.length - 1} 顶点）`,
                  });
                  onGeometryNotice?.(`已在 L${aEdgeIdx + 1} 中点添加控制点（共 ${nextPts.length - 1} 个控制点；拖动可按网格捕捉，双击顶点可删除）。`);
                  return;
                }
              }

              setInlineDim(null);

              // 1. Splice divider handle drag (60fps strictly inside room walls)
              const spliceEl = liveEditEnabled && activeScaleFactor !== null ? target.closest('[data-splice-zone]') : null;
              if (spliceEl && rotGroupRef.current && activeScaleFactor !== null) {
                const sZoneId = spliceEl.getAttribute('data-splice-zone');
                const targetZone = matching.find(z => z.id === sZoneId);
                const spliceCfg = sZoneId ? roomSplices?.[sZoneId] : undefined;
                const invMatrix = rotGroupRef.current.getScreenCTM()?.inverse();
                if (targetZone && spliceCfg?.enabled && invMatrix) {
                  e.stopPropagation();
                  const wallPoly = getWallPoints(targetZone);
                  const wb = polygonBounds(wallPoly);
                  spliceDrag.current = {
                    altKey: e.altKey,
                    pointerId: e.pointerId,
                    zoneId: targetZone.id,
                    zoneName: targetZone.name,
                    axis: spliceCfg.axis,
                    detailCode: getDetailAssembly(spliceCfg.detailId).code,
                    wallPoly,
                    boundsMin: spliceCfg.axis === 'x' ? wb.minX : wb.minY,
                    boundsMax: spliceCfg.axis === 'x' ? wb.maxX : wb.maxY,
                    invMatrix,
                    activeScaleFactor,
                    latestClientX: e.clientX,
                    latestClientY: e.clientY,
                    ratio: spliceCfg.ratio,
                    moved: false,
                  };
                  e.currentTarget.setPointerCapture(e.pointerId);
                  return;
                }
              }

              // Freeze the grid origin and transform until this gesture ends.
              const vertexEl = liveEditEnabled && geometryScale !== null ? target.closest('[data-vertex-index],[data-push-edge]') : null;
              if (vertexEl && rotGroupRef.current && geometryScale !== null) {
                const edge = vertexEl.hasAttribute('data-push-edge');
                const vZoneId = vertexEl.getAttribute('data-vertex-zone');
                const vIndex = Number(vertexEl.getAttribute(edge ? 'data-push-edge' : 'data-vertex-index'));
                const targetZone = matching.find(z => z.id === vZoneId);
                const invMatrix = rotGroupRef.current.getScreenCTM()?.inverse();
                if (targetZone && Number.isInteger(vIndex) && invMatrix) {
                  e.stopPropagation();
                  const wallPoly = getWallPoints(targetZone).map(([x, y]) => [x, y] as Point2D);
                  const base = pageRings();
                  setTarget({ zoneId: targetZone.id, edgeIndex: vIndex, vertex: !edge });
                  e.preventDefault();
                  if (edge) e.currentTarget.focus({ preventScroll: true });
                  else (vertexEl as SVGCircleElement).focus({ preventScroll: true });
                  const original = getRoomPoints(targetZone);
                  const cloned: Point2D[] = original.map(([x, y]) => [x, y]);
                  const f = edge ? edgeFrame(original, vIndex) : null;
                  const indices = edge ? [vIndex, (vIndex + 1) % (original.length - 1)] : [vIndex];
                  vertexDrag.current = {
                    edge, base, anchor: f?.mid ?? original[vIndex], direction: f?.normal,
                    delta: [0, 0], altKey: e.altKey, shiftKey: e.shiftKey,
                    index: buildSnapIndex(base, targetZone.id, indices),
                    links: autoLink ? detectSharedWallDependencies(base, pageScales(base)) : [], preview: {},
                    pointerId: e.pointerId,
                    zoneId: targetZone.id,
                    zoneName: targetZone.name,
                    vertexIndex: vIndex,
                    points: cloned,
                    original,
                    startX: e.clientX,
                    startY: e.clientY,
                    wallPoly,
                    wallOrigin: origin,
                    gridStepUnits: metrics.stepUnits,
                    snapTol: wallSnapTol,
                    invMatrix,
                    activeScaleFactor: geometryScale,
                    latestClientX: e.clientX,
                    latestClientY: e.clientY,
                    moved: false,
                    clampedToWall: false,
                  };
                  e.currentTarget.setPointerCapture(e.pointerId);
                  return;
                }
              }

              setTarget(null);
              // Only a select-mode click may select a zone or source region.
              startPan(e, target.closest('[data-zone-id]')?.getAttribute('data-zone-id') ?? undefined,
                target.closest('[data-region-id]')?.getAttribute('data-region-id') ?? undefined);
            }}
            onPointerMove={e => {
              const current = drag.current;
              if (current?.id === e.pointerId) {
                const dx = e.clientX - current.x, dy = e.clientY - current.y;
                if (!current.moved && Math.hypot(dx, dy) <= 4) return;
                const matrix = e.currentTarget.getScreenCTM()?.inverse();
                if (!matrix) return;
                // Use incremental deltas so a wheel event during a pan cannot reset the anchor.
                const view = latestView.current;
                const ratio = renderedView.current.scale / view.scale;
                updateView({ ...view, pan: [
                  view.pan[0] + (matrix.a * dx + matrix.c * dy) * ratio,
                  view.pan[1] + (matrix.b * dx + matrix.d * dy) * ratio,
                ] });
                current.x = e.clientX;
                current.y = e.clientY;
                current.moved = true;
                return;
              }
              if (tool) {
                if (tool === 'draw' || marks.length === 1) {
                  const p = sourcePoint(e.clientX, e.clientY);
                  const resolution = p && tool === 'draw' ? draftSnap(p, e) : undefined;
                  paintSnap(resolution);
                  setPointer(resolution?.point ?? p);
                }
                return;
              }
              const sd = spliceDrag.current;
              if (sd && sd.pointerId === e.pointerId) {
                  sd.altKey = e.altKey;
                  sd.latestClientX = e.clientX;
                sd.latestClientY = e.clientY;
                sd.moved = true;
                if (spliceRaf.current === null) {
                  spliceRaf.current = requestAnimationFrame(flushSpliceFrame);
                }
                return;
              }
              const vd = vertexDrag.current;
              if (vd && !vd.released && vd.pointerId === e.pointerId) {
                if (!vd.moved && !passedDragThreshold(e.clientX, e.clientY, vd.startX, vd.startY)) return;
                vd.altKey = e.altKey;
                vd.shiftKey = e.shiftKey;
                vd.latestClientX = e.clientX;
                vd.latestClientY = e.clientY;
                vd.moved = true;
                if (vertexRaf.current === null) {
                  vertexRaf.current = requestAnimationFrame(flushVertexFrame);
                }
                return;
              }
            }}
            onPointerUp={e => {
              const sd = spliceDrag.current;
              if (sd && sd.pointerId === e.pointerId) {
                if (spliceRaf.current !== null) {
                  cancelAnimationFrame(spliceRaf.current);
                  flushSpliceFrame();
                }
                spliceDrag.current = null;
                if (liveHudRef.current) { liveHudRef.current.hidden = true; liveHudRef.current.classList.remove('is-warm'); }
                if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
                if (sd.moved) {
                  const split = clipPolygonByAxis(sd.wallPoly, sd.axis, sd.ratio);
                  commitLiveGeometry({
                    kind: 'splice',
                    zoneId: sd.zoneId,
                    axis: sd.axis,
                    ratio: sd.ratio,
                    primaryAreaM2: polygonAreaM2(split.primary, sd.activeScaleFactor),
                    secondaryAreaM2: polygonAreaM2(split.secondary, sd.activeScaleFactor),
                    seamLengthM: split.seamLengthUnits * sd.activeScaleFactor,
                    scaleFactor: sd.activeScaleFactor,
                  });
                }
                return;
              }

              const vd = vertexDrag.current;
              if (vd && vd.pointerId === e.pointerId) {
                const needsFlush = vertexRaf.current !== null || vd.latestClientX !== e.clientX || vd.latestClientY !== e.clientY ||
                  vd.altKey !== e.altKey || vd.shiftKey !== e.shiftKey;
                vd.altKey = e.altKey;
                vd.shiftKey = e.shiftKey;
                if (vertexRaf.current !== null) {
                  cancelAnimationFrame(vertexRaf.current);
                  vertexRaf.current = null;
                }
                if (needsFlush && (vd.moved || passedDragThreshold(e.clientX, e.clientY, vd.startX, vd.startY))) {
                  vd.moved = true;
                  vd.latestClientX = e.clientX;
                  vd.latestClientY = e.clientY;
                  flushVertexFrame();
                }
                // Direct entry retains the frozen direction until Enter or Esc.
                paintSnap();
                if (directText.current) {
                  vd.released = true;
                  if (liveHudRef.current) liveHudRef.current.hidden = true;
                  return;
                }
                vertexDrag.current = null;
                if (liveHudRef.current) { liveHudRef.current.hidden = true; liveHudRef.current.classList.remove('is-warm'); }
                if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
                const at = performance.now();
                const last = lastVertexTap.current;
                lastVertexTap.current = vd.moved || vd.edge ? null : { zoneId: vd.zoneId, index: vd.vertexIndex, at };
                if (!vd.moved) {
                  if (!vd.edge && last?.zoneId === vd.zoneId && last.index === vd.vertexIndex && at - last.at < 450) {
                    deleteVertex(vd.zoneId, vd.vertexIndex);
                  }
                  return;
                }
                const accepted = liveEditEnabled && !vd.conflict && Object.keys(vd.preview).length > 0;
                paintPreview(vd, accepted ? vd.preview : {}, false);
                if (!accepted) {
                  onLiveGeometryEnd?.();
                  if (vd.conflict) onGeometryNotice?.(vd.conflict);
                  return;
                }
                commitLiveGeometry({ kind: 'vertex', zoneId: vd.zoneId, points: vd.points, multiZones: vd.preview,
                  areaM2: polygonAreaM2(vd.points, vd.activeScaleFactor), scaleFactor: vd.activeScaleFactor,
                  clampedToWall: vd.clampedToWall });
                return;
              }
              const current = drag.current;
              if (current?.id !== e.pointerId) return;
              if (!current.moved && current.zone) onSelect(current.zone);
              if (!current.moved && current.region) setSourceRegionId(current.region);
              drag.current = null;
              if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
            }}
            onPointerCancel={event => cancelPointerGeometry(event.pointerId)}
            onLostPointerCapture={event => {
              setSpaceHeld(false);
              if (!directText.current || vertexDrag.current?.pointerId !== event.pointerId) cancelPointerGeometry(event.pointerId);
            }}
          >
            <defs>
              {liveEditEnabled && grid.visible && metrics.minor > 0 && (
                <pattern id="ds-room-grid" patternUnits="userSpaceOnUse"
                  x={metrics.phase[0]} y={metrics.phase[1]} width={metrics.major} height={metrics.major}>
                  {Array.from({ length: grid.majorEvery + 1 }, (_, k) => {
                    const t = k * metrics.minor;
                    const major = k % grid.majorEvery === 0;
                    // Suppress sub-pixel aliases without changing the snap spacing or phase.
                    const pitch = (major ? metrics.major : metrics.minor) * screenScale;
                    const fade = Math.min(1, Math.max(0, (pitch - 1) / 3));
                    return <path key={k} d={'M' + t + ' 0V' + metrics.major + 'M0 ' + t + 'H' + metrics.major}
                      stroke="var(--hud-signal, #46637F)" fill="none" strokeOpacity={fade * (major ? .32 : .14)}
                      strokeWidth={(major ? 1 : .65) / (screenScale || 1)} />;
                  })}
                </pattern>
              )}

              {matching.map(z => {
                const size = Math.max(bounds!.width, bounds!.height) / 100;
                const color = toneColor(z.hatch_color) || palette[Math.max(0, board.finishes.findIndex(f => f.id === z.finish_id)) % palette.length];
                const splice = roomSplices?.[z.id];
                const secMat = splice?.enabled ? floorCandidates.find(c => c.id === splice.secondaryMaterialId) : undefined;
                const secColor = secMat?.color || '#D9844E';
                const wallPtsStr = getWallPoints(z).map(p => toView(p).join(',')).join(' ');
                return (
                  <g key={z.id}>
                    <clipPath id={`wall-clip-${z.id}`}>
                      <polygon ref={el => { clipRefs.current[z.id] = el; }} points={wallPtsStr} />
                    </clipPath>
                    <pattern id={`hatch-${z.id}`} patternUnits="userSpaceOnUse" width={size} height={size}>
                      {z.hatch_pattern === 'dots' ? (
                        <circle cx={size / 2} cy={size / 2} r={size * .12} fill={color} />
                      ) : (
                        <>
                          <path d={`M 0 ${size} L ${size} 0`} stroke={color} strokeWidth={size * .085} />
                          {z.hatch_pattern === 'cross' && <path d={`M 0 0 L ${size} ${size}`} stroke={color} strokeWidth={size * .085} />}
                        </>
                      )}
                    </pattern>
                    {splice?.enabled && (
                      <pattern id={`hatch-sec-${z.id}`} patternUnits="userSpaceOnUse" width={size} height={size}>
                        <path d={`M 0 0 L ${size} ${size}`} stroke={secColor} strokeWidth={size * .1} />
                        <path d={`M ${size * .5} 0 L ${size} ${size * .5}`} stroke="#D9844E" strokeWidth={size * .055} strokeOpacity="0.55" />
                      </pattern>
                    )}
                  </g>
                );
              })}
            </defs>
            <g ref={rotGroupRef} transform={rotationTransform}>
              <image
                key={`${preview}-${retry}`}
                className={drawing.format.toLowerCase() === 'dxf' ? 'ds-vector-preview' : 'ds-raster-preview'}
                href={preview}
                style={authoring ? { opacity: showUnderlay ? (authoring.editableGeometry && overlay && matching.length ? .45 : 1) : 0 } : undefined}
                pointerEvents="none"
                x={0}
                y={0}
                width={bounds!.width}
                height={bounds!.height}
                preserveAspectRatio="none"
                onLoad={() => setLoaded(true)}
                onError={() => { setLoaded(false); setError('原图加载失败，请重试或重新导入底图。'); }}
              />

              {liveEditEnabled && grid.visible && metrics.minor > 0 && <rect width={bounds!.width} height={bounds!.height}
                fill="url(#ds-room-grid)" pointerEvents="none" opacity={.68} />}
              {/* Architectural Room Layers */}
              {loaded && paintOrder.map(z => {
                const wallPts = getWallPoints(z);
                const wallViewPts = wallPts.map(p => toView(p).join(',')).join(' ');
                const splice = roomSplices?.[z.id];
                const roomPts = getRoomPoints(z);
                const room = projectRoom(roomPts, toView, splice);
                const { split, view: roomView, handle: seamMid } = room;
                const inwardSign = signedViewArea(roomView) >= 0 ? 1 : -1;
                const index = board.finishes.findIndex(f => f.id === z.finish_id);
                const state = computed?.compliance[z.id]?.status ?? 'not_configured';
                const fill = mode === 'checks'
                  ? ({ meets: '#46637F', fails: '#b43f40', insufficient: '#D9844E', conflict: '#815488', not_configured: '#82919c' })[state]
                  : mode === 'cost'
                    ? amounts[z.id] == null ? '#82919c' : `hsl(210 38% ${76 - 40 * Number(amounts[z.id]) / maxCost}%)`
                    : toneColor(z.hatch_color) || palette[Math.max(index, 0) % palette.length];
                const isSelected = selected.includes(z.id);

                const wallCfg = roomWalls?.[z.id];
                const wallSpec = wallCfg?.enabled && wallCfg.materialId !== 'wall-none' ? getWallMaterial(wallCfg.materialId) : null;
                const perimM = activeScaleFactor ? polygonPerimeterM(wallPts, activeScaleFactor) : 0;
                const netWallM2 = wallCfg && wallSpec ? Math.max(0, perimM * wallCfg.heightM - wallCfg.openingDeductionM2) : 0;

                const detailInfo = splice?.enabled ? getDetailAssembly(splice.detailId) : null;
                const seamMeters = split && activeScaleFactor ? split.seamLengthUnits * activeScaleFactor : 0;
                const numEdges = Math.max(0, roomPts.length - 1);
                const editableRing = numEdges <= EDIT_VERTEX_LIMIT && (!splice?.enabled || authoring?.editableGeometry);

                return (
                  <g
                    key={z.id}
                    data-zone-id={z.id}
                    role="button"
                    tabIndex={0}
                    aria-label={`${z.name} ${board.finishes[index]?.code ?? ''} ${mode === 'checks' ? statusText[state] : ''}`}
                    aria-pressed={isSelected}
                    onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(z.id); } }}
                  >
                    {liveEditEnabled && grid.visible && metrics.minor > 0 && (
                      <polygon
                        ref={el => { gridRefs.current[z.id] = el; }}
                        points={wallViewPts}
                        fill="url(#ds-room-grid)" opacity={.45}
                        pointerEvents="none"
                      />
                    )}

                    {/* 1. Primary Floor Material Patch */}
                    {overlay && (
                      <polygon
                        ref={el => { polygonRefs.current[z.id] = el; }}
                        className="ds-floor-patch"
                        points={room.primary}
                        fill={mode === 'material' && (z.hatch_pattern || 'diagonal') !== 'solid' ? `url(#hatch-${z.id})` : fill}
                        fillOpacity={mode === 'material' && (z.hatch_pattern || 'diagonal') !== 'solid' ? (isSelected ? .44 : .22) : isSelected ? .22 : .10}
                        stroke={split ? 'none' : isSelected ? 'var(--hud-signal, #46637F)' : fill}
                        strokeWidth={isSelected ? 2.4 : 1.1}
                        vectorEffect="non-scaling-stroke"
                      />
                    )}

                    {/* 2. Secondary Floor Splice Patch */}
                    {overlay && split && split.secondary.length >= 4 && (
                      <polygon
                        ref={el => { secondaryPolyRefs.current[z.id] = el; }}
                        points={room.secondary}
                        fill={`url(#hatch-sec-${z.id})`}
                        fillOpacity={0.72}
                        stroke="none"
                        vectorEffect="non-scaling-stroke"
                      />
                    )}

                    {/* 3. Architectural Wall Finish Inward Band */}
                    {showWalls && wallSpec && (
                      <polygon
                        ref={el => { wallBandRefs.current[z.id] = el; }}
                        className="ds-wall-finish-band"
                        points={wallViewPts}
                        fill="none"
                        stroke={wallSpec.bandAccent}
                        strokeOpacity={isSelected ? 0.82 : 0.48}
                        strokeWidth={isSelected ? 10 : 7}
                        clipPath={`url(#wall-clip-${z.id})`}
                        vectorEffect="non-scaling-stroke"
                      >
                        <title>{`${z.name} 墙面：${wallSpec.name} · 周长 ${perimM.toFixed(1)}m × 层高 ${wallCfg?.heightM}m ≈ 净面积 ${netWallM2.toFixed(1)}m²`}</title>
                      </polygon>
                    )}

                    {/* 4. Architectural room perimeter */}
                    <polygon
                      ref={el => { wallBoundaryRefs.current[z.id] = el; }}
                      className={`ds-wall-boundary ${isSelected ? 'is-selected' : ''}`}
                      points={wallViewPts}
                      fill="none"
                      stroke={isSelected ? 'var(--hud-signal, #46637F)' : 'var(--muted, #8596A8)'}
                      strokeWidth={isSelected ? 2.4 : 1}
                      strokeDasharray={isSelected ? '7 3' : undefined}
                      vectorEffect="non-scaling-stroke"
                    />

                    {/* 5. Draggable Warm-Orange Splice Seam & Handle */}
                    {overlay && split && seamMid && (
                      <g className="ds-splice-seam-group">
                        <path
                          ref={el => { spliceLineRefs.current[z.id] = el; }}
                          d={room.seamPath}
                          fill="none"
                          stroke="var(--orange, #D9844E)"
                          strokeWidth={isSelected ? 3.2 : 2.2}
                          strokeDasharray="6 3"
                          vectorEffect="non-scaling-stroke"
                        />
                        {isSelected && liveEditEnabled && (
                          <>
                            <circle
                              ref={el => { spliceHandleRefs.current[z.id] = el; }}
                              className="ds-splice-dot"
                              cx={seamMid[0]}
                              cy={seamMid[1]}
                              r={vertexRadius * 1.35}
                              fill="var(--orange, #D9844E)"
                              stroke="var(--paper, #FFFFFF)"
                              strokeWidth="2"
                              vectorEffect="non-scaling-stroke"
                            />
                            <circle
                              ref={el => { spliceHitRefs.current[z.id] = el; }}
                              className={`ds-splice-handle axis-${splice!.axis}`}
                              data-splice-zone={z.id}
                              cx={seamMid[0]}
                              cy={seamMid[1]}
                              r={vertexRadius * 3.2}
                              fill="transparent"
                            >
                              <title>{`拖动调整拼接比例 · ${detailInfo?.code ?? ''} ${detailInfo?.name ?? ''} (${seamMeters.toFixed(2)} m)`}</title>
                            </circle>
                          </>
                        )}
                      </g>
                    )}

                    {/* 5b. Whole-room label, independent of finish split */}
                    {showDims && overlay && (!compact || isSelected) && roomView.length >= 3 && (() => {
                      const [lx, ly] = room.anchor;
                      let label = z.name.split(' · ')[0];
                      if (fixedScreenType && screenScale) {
                        // Keep text inside the room at fit zoom. The full name remains
                        // available in the inspector, ledger and polygon title.
                        const box = polygonBounds(roomView);
                        const width = Math.min(lx - box.minX, box.maxX - lx) * 2 * screenScale;
                        const height = Math.min(ly - box.minY, box.maxY - ly) * 2 * screenScale;
                        const inset = isSelected && activeScaleFactor && liveEditEnabled && !compact;
                        const space = width - (inset ? 104 : 8);
                        if (space < 76 || height < (inset ? 100 : 40)) return null;
                        let used = 0;
                        const visible = [];
                        for (const char of label) {
                          used += char.charCodeAt(0) < 128 ? 10 : 16;
                          if (used > space) {
                            label = visible.slice(0, -2).join('') + '…';
                            break;
                          }
                          visible.push(char);
                        }
                      }
                      const areaVal = activeScaleFactor != null ? polygonAreaM2(roomPts, activeScaleFactor) : null;
                      return (
                        <g
                          ref={el => { labelRefs.current[z.id] = el; }}
                          className={`ds-zone-label ${isSelected ? 'is-on' : ''}`}
                          transform={`translate(${lx} ${ly})`}
                          pointerEvents="none"
                          aria-hidden="true"
                        >
                          <text textAnchor="middle" fontSize={screenScale ? 16 / screenScale : dimFontSize * 1.12} dy={areaVal != null ? -dimFontSize * 0.3 : 0}>
                            {label}
                          </text>
                          {areaVal != null && (
                            <text ref={el => { areaRefs.current[z.id] = el; }} className="ds-zone-label-area" textAnchor="middle" fontSize={screenScale ? 12 / screenScale : dimFontSize * 0.94} dy={screenScale ? 14 / screenScale : dimFontSize * 1.08}>
                              {`图形 ${fmtArea(areaVal)}`}
                            </text>
                          )}
                        </g>
                      );
                    })()}

                    {/* 6. Revit-Style Click-to-Type Edge Dimensions & "+" Add-Control-Point Midpoint Handles */}
                    {overlay && isSelected && liveEditEnabled && editableRing && geometryScale !== null && Array.from({ length: numEdges }, (_, eIdx) => {
                      const pa = roomPts[eIdx];
                      const pb = roomPts[(eIdx + 1) % numEdges];
                      const va = roomView[eIdx];
                      const vb = roomView[(eIdx + 1) % numEdges];
                      const viewLen = Math.hypot(vb[0] - va[0], vb[1] - va[1]);
                      const realLenM = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]) * (activeScaleFactor ?? 0);
                      const mx = (va[0] + vb[0]) * 0.5;
                      const my = (va[1] + vb[1]) * 0.5;
                      const [dx, dy] = dimensionPosition(va, vb, inwardSign, dimOffset);
                      const eKey = `${z.id}:${eIdx}`;
                      const active = selectedEdge?.zoneId === z.id && selectedEdge.edgeIndex === eIdx;
                      const listening = selectedEdge?.zoneId === z.id &&
                        [eIdx, (eIdx + 1) % numEdges, (eIdx + numEdges - 1) % numEdges].includes(selectedEdge.edgeIndex);
                      const locked = constraints.some(c => c.active && c.kind === 'edge_length' && c.zoneId === z.id && c.edgeIndex === eIdx);
                      return (
                        <g key={eKey}>
                          <line ref={el => { edgeRefs.current[eKey] = el; }}
                            className={'ds-edge' + (active ? ' is-selected' : '')}
                            x1={va[0]} y1={va[1]} x2={vb[0]} y2={vb[1]}
                            data-vertex-zone={z.id} data-push-edge={eIdx} vectorEffect="non-scaling-stroke"
                            tabIndex={0} role="button" aria-label={'选择边 L' + (eIdx + 1)} aria-pressed={active}
                            onKeyDown={event => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault();
                                event.stopPropagation();
                                setTarget({ zoneId: z.id, edgeIndex: eIdx });
                              }
                            }} />
                          <line className="ds-edge-ink" ref={el => { edgeInk.current[eKey] = el; }}
                            x1={va[0]} y1={va[1]} x2={vb[0]} y2={vb[1]} vectorEffect="non-scaling-stroke" />
                          {active ? (
                            <g ref={el => { addMidGroupRefs.current[eKey] = el; }}
                              className="ds-push-grip" transform={'translate(' + mx + ' ' + my + ')'}
                              data-vertex-zone={z.id} data-push-edge={eIdx}>
                              <circle r={dimFontSize * .9} fill="transparent" />
                              <rect x={-dimFontSize * .48} y={-dimFontSize * .48} width={dimFontSize * .96} height={dimFontSize * .96}
                                vectorEffect="non-scaling-stroke" transform="rotate(45)" />
                              <title>拖动平移墙边 · 输入精确位移</title>
                            </g>
                          ) : numEdges < EDIT_VERTEX_LIMIT && (
                            <g
                              ref={el => { addMidGroupRefs.current[eKey] = el; }}
                              style={{ display: viewLen > vertexRadius * 4.5 ? '' : 'none' }}
                              className="ds-add-vertex"
                              data-add-vertex-zone={z.id}
                              data-add-vertex-edge={eIdx}
                              transform={'translate(' + along(va, sub(vb, va), .34) + ')'}
                            >
                              <circle r={vertexRadius * 1.9} fill="transparent" />
                              <circle r={vertexRadius * 0.88} fill="#FCF1E8" stroke="#D9844E" strokeWidth="1.4" vectorEffect="non-scaling-stroke" />
                              <path
                                d={`M ${-vertexRadius * 0.42} 0 H ${vertexRadius * 0.42} M 0 ${-vertexRadius * 0.42} V ${vertexRadius * 0.42}`}
                                stroke="#BD6A36"
                                strokeWidth="1.4"
                                vectorEffect="non-scaling-stroke"
                              />
                              <title>{`点击在 L${eIdx + 1} 中点添加控制点`}</title>
                            </g>
                          )}

                          {/* Revit-style clickable edge length pill */}
                          {showDims && activeScaleFactor !== null && (
                            <g
                              ref={el => { dimGroupRefs.current[eKey] = el; }}
                              style={{ display: viewLen > dimFontSize * 2.2 ? '' : 'none' }}
                              className={'ds-dim-pill' + (listening ? ' is-listening' : '') + (locked ? ' is-locked' : '')}
                              data-dim-zone={z.id}
                              data-dim-edge={eIdx}
                              transform={`translate(${dx} ${dy})`}
                            >
                              <rect
                                x={-dimPillW * 0.5}
                                y={-dimPillH * 0.5}
                                width={dimPillW}
                                height={dimPillH}
                                rx={dimFontSize * 0.25}
                              />
                              <text
                                ref={el => { dimTextRefs.current[eKey] = el; }}
                                textAnchor="middle"
                                dominantBaseline="central"
                                fontSize={dimFontSize}
                              >
                                {`${realLenM.toFixed(2)}\u202Fm`}
                              </text>
                              {authoring?.editableGeometry && (
                                <g data-dim-lock="" className="ds-lock" role="button" aria-pressed={locked} aria-label={locked ? '解锁边长' : '锁定边长'}
                                  tabIndex={0} onKeyDown={event => {
                                    if (event.key === 'Enter' || event.key === ' ') {
                                      event.preventDefault();
                                      event.stopPropagation();
                                      toggleLock(z.id, eIdx);
                                    }
                                  }}
                                  transform={'translate(' + ((compact && dx < mx ? -1 : 1) * (dimPillW / 2 + dimFontSize * .72)) + ' 0) scale(' + dimFontSize / 14 + ')'}>
                                  <rect x="-10" y="-11" width="20" height="22" rx="3" />
                                  <path fill="none" stroke="currentColor" strokeWidth="1.6" d={locked
                                    ? 'M-5 -1H5V6H-5ZM-3 -1V-4A3 3 0 0 1 3 -4V-1M0 1V4'
                                    : 'M-5 -1H5V6H-5ZM-3 -1V-4A3 3 0 0 1 3 -4'} />
                                  <title>{locked ? '解除尺寸锁定' : '锁定当前边长'}</title>
                                </g>
                              )}
                              <title>{`L${eIdx + 1}: ${realLenM.toFixed(3)} m（点击修改边长）`}</title>
                            </g>
                          )}
                        </g>
                      );
                    })}

                    {/* 7. Draggable Vertex Control Points (double-click to delete when > 3 vertices) */}
                    {overlay && isSelected && editableRing && roomView.slice(0, numEdges).map((p, i) => {
                      const vKey = `${z.id}:${i}`;
                      const prev = roomView[(i + numEdges - 1) % numEdges];
                      const next = roomView[(i + 1) % numEdges];
                      const tight = fixedScreenType && liveEditEnabled &&
                        Math.max(Math.hypot(prev[0] - p[0], prev[1] - p[1]),
                          Math.hypot(next[0] - p[0], next[1] - p[1])) < vertexRadius * 3;
                      return (
                        <g key={i}>
                          <circle
                            ref={el => { vertexRefs.current[vKey] = el; }}
                            data-dense={tight || undefined}
                            className={liveEditEnabled ? 'ds-vertex-dot' + (target?.vertex && target.zoneId === z.id && target.edgeIndex === i ? ' is-selected' : '') : undefined}
                            cx={p[0]}
                            cy={p[1]}
                            r={liveEditEnabled ? vertexRadius : Math.max(bounds!.width, bounds!.height) / 350 / scale}
                            fill="#FFFFFF"
                            stroke="#46637F"
                            strokeWidth={liveEditEnabled ? '2' : '1.5'}
                            vectorEffect="non-scaling-stroke"
                          />
                          {liveEditEnabled && (
                            <circle
                              ref={el => { hitVertexRefs.current[vKey] = el; }}
                              className="ds-vertex-handle"
                              tabIndex={0}
                              onFocus={() => { setInlineDim(null); setTarget({ zoneId: z.id, edgeIndex: i, vertex: true }); }}
                              aria-label={'控制点 V' + (i + 1) + '，按 Delete 或退格键删除'}
                              onKeyDown={event => {
                                if (event.key !== 'Delete' && event.key !== 'Backspace') return;
                                event.preventDefault();
                                event.stopPropagation();
                                if (!event.repeat) deleteVertex(z.id, i);
                              }}
                              data-vertex-zone={z.id}
                              data-vertex-index={i}
                              cx={p[0]}
                              cy={p[1]}
                              r={vertexRadius * 2.5}
                              fill="transparent"
                            >
                              <title>{`拖动控制点 V${i + 1}${numEdges > 3 ? '，双击删除' : ''}`}</title>
                            </circle>
                          )}
                        </g>
                      );
                    })}

                    <title>
                      {`${z.name} · ${board.finishes[index]?.code ?? ''}${wallSpec ? ` · 墙面: ${wallSpec.name} (${netWallM2.toFixed(1)}m²)` : ''}${splice?.enabled ? ` · 已开启拼接 (${detailInfo?.code} ${seamMeters.toFixed(2)}m)` : ''}`}
                    </title>
                  </g>
                );
              })}
              <g ref={snapOverlay} className="ds-snap-overlay" pointerEvents="none" aria-hidden="true">
                <path strokeDasharray="5 4" vectorEffect="non-scaling-stroke" />
                <path vectorEffect="non-scaling-stroke" />
              </g>
              {authoring?.manualSeals && authoring.manualSeals.length > 0 && (
                <g className="ds-manual-seals" aria-hidden="true" pointerEvents="none">
                  {authoring.manualSeals.map(([a, b], idx) => {
                    const va = toView(a);
                    const vb = toView(b);
                    return <line key={idx} x1={va[0]} y1={va[1]} x2={vb[0]} y2={vb[1]} vectorEffect="non-scaling-stroke" />;
                  })}
                </g>
              )}
              {pendingMagic && pendingMagic.points.length >= 3 && (
                <g className="ds-magic-candidate" aria-hidden="true" pointerEvents="none">
                  <polygon points={pendingMagic.points.map((p) => toView(p).join(',')).join(' ')} vectorEffect="non-scaling-stroke" />
                </g>
              )}
              {tool && guide.length > 0 && (
                <g className="ds-author-guide" aria-hidden="true" pointerEvents="none">
                  <polyline points={guide.map((p) => p.join(',')).join(' ')} fill="none" vectorEffect="non-scaling-stroke" />
                  {marks.map((p, index) => {
                    const [x, y] = toView(p);
                    return <g key={index}><circle cx={x} cy={y} r={vertexRadius * 1.4} vectorEffect="non-scaling-stroke" />
                      {tool === 'calibrate' && <text x={x} y={y - dimFontSize} fontSize={dimFontSize}>{index === 0 ? 'A' : 'B'}</text>}</g>;
                  })}
                  {tool === 'calibrate' && marks.length === 2 && dimensionMid && knownLength && (
                    <text x={dimensionMid[0]} y={dimensionMid[1] - dimFontSize} fontSize={dimFontSize}>{knownLength}</text>
                  )}
                </g>
              )}

              {canAdopt && loaded && boundaryMode && candidates.map(r => (
                <g key={r.id} data-region-id={r.id} role="button" tabIndex={0} aria-label={`边界 ${r.name}${r.confirmed ? ' 已确认' : ' 待确认'}`} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSourceRegionId(r.id); } }}>
                  <polygon points={r.points.map(p => toView(p).join(',')).join(' ')} fill={sourceRegionId === r.id ? '#46637F' : '#8b9bb8'} fillOpacity={sourceRegionId === r.id ? .18 : .03} stroke={sourceRegionId === r.id ? '#46637F' : '#8491ad'} strokeDasharray={r.confirmed ? undefined : '5 4'} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
                  <title>{r.name} · {r.confirmed ? '已确认' : '待复核'}</title>
                </g>
              ))}
            </g>
          </svg>
        </div>
      )}

      {canAdopt && boundaryMode && (
        <div className="ds-boundary-action">
          {sourceRegion ? (
            <>
              <ScanLine size={18} />
              <div><strong>{sourceRegion.name}</strong><small>{sourceRegion.confirmed && drawing.scale_confirmed ? `${sourceRegion.area} m²` : '边界或尺度待确认'}</small></div>
              <button disabled={!sourceRegion.confirmed || !drawing.scale_confirmed} onClick={() => void onAdoptRegion(drawing.id, drawing.revision, sourceRegion.id)}><Check size={14} />采用边界</button>
            </>
          ) : (
            <>
              <ScanLine size={17} /><span>{candidates.length ? `点击候选边界 · ${candidates.length} 个` : '当前没有可采用边界'}</span>
              <button onClick={() => ctx.navigate('projects')}><Plus size={14} />定义边界</button>
            </>
          )}
        </div>
      )}

      {!fixedStudy && loaded && overlay && matching.length > 0 && (
        <div className="ds-legend" aria-label="图纸叠加图例">
          {mode === 'material' ? matching.map(z => {
            const index = board.finishes.findIndex(f => f.id === z.finish_id);
            const finish = board.finishes[index];
            return <span key={z.id} title={`${finish?.code || '待编号'} · ${finish?.name || '待选饰面'} · ${z.name}`}><i style={{ background: toneColor(z.hatch_color) || palette[Math.max(index, 0) % palette.length] }} />{finish?.code || '待编号'} · {z.name}</span>;
          }) : mode === 'cost' ? (
            <span>{lines.some(l => l.amount != null) ? `颜色越深，分摊费用越高 · ¥0 – ¥${Math.max(0, ...lines.map(l => Number(l.amount ?? 0))).toLocaleString('zh-CN', { maximumFractionDigits: 2 })}` : '尚无可计费用'} · 灰色为待计价</span>
          ) : Object.entries(statusText).filter(([state]) => matching.some(z => (computed?.compliance[z.id]?.status ?? 'not_configured') === state)).map(([state, text]) => (
            <span key={state}><i style={{ background: ({ meets: '#46637F', fails: '#b43f40', insufficient: '#D9844E', conflict: '#815488', not_configured: '#82919c' })[state] }} />{text}</span>
          ))}
        </div>
      )}

      <div className="ds-caption">
        {fixedStudy ? (
          <>
            <span className="ds-legend-inline">
              <i className="sw-slate" />灰蓝·地面与网格
              <i className="sw-warm" />淡橙·加点(+)与墙面/拼接
            </span>
            <span>{liveEditEnabled ? '点 + 加控制点 · 双击顶点删除 · 点尺寸数字直接打字改边长' : '方向键 / 拖动平移 · Home 复位'}</span>
          </>
        ) : (
          <>
            <span>{drawing.format.toUpperCase()} 原文件预览 · {drawing.scale_confirmed ? '尺度已确认' : '尺度未确认，不能据此计量'}</span>
            <span>拖动平移 · 按钮缩放</span>
          </>
        )}
      </div>
      {stale.length > 0 && <p className="ds-warning">{stale.length} 个区域版本或几何失效，已停止叠加；请回到源项目复核。</p>}
      {canAdopt && !boundaryMode && matching.length === 0 && <div className="ds-note"><ScanLine size={16} /><span>尚未分配区域</span><button onClick={() => setBoundaryMode(true)}>选择边界</button><button onClick={() => ctx.navigate('projects')}>校准 / 描区</button></div>}
      {!fixedStudy && ((view?.warnings.length ?? 0) > 0 || board.zones.length > 0) && <details className="ds-detail"><summary>图纸与区域说明{view?.warnings.length ? ` · ${view.warnings.length} 条` : ''}</summary>{view?.warnings.map((w, i) => <p key={i}>{w}</p>)}{regionList}</details>}
    </div>
  );
}
