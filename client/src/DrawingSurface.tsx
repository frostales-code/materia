import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { FileUp, Maximize, Minus, RefreshCw, RotateCcw, ScanLine, Download, Plus, Check, RotateCw, Grid3X3, Ruler } from 'lucide-react';
import type { Context } from './types';
import type { WorkbenchBoard, WorkbenchComputed } from './workbenchTypes';
import { request, url } from './api';
import { getDetailAssembly, getWallMaterial } from './detailLibrary';
import {
  clampPointToPolygon,
  clipPolygonByAxis,
  insertPolygonVertex,
  isPolygonSelfIntersecting,
  polygonAreaM2,
  polygonBounds,
  polygonPerimeterM,
  removePolygonVertex,
  resizePolygonEdge,
  snapPointToRoomGrid,
  type FloorCandidateRef,
  type Point2D,
  type RoomSpliceConfig,
  type RoomWallConfig,
} from './fastCalc';
import type { Calibration, Floorplan, PlanPage } from './editions/studyCanvas';
import { fmtArea } from './editions/fmt';
import { buildGuestFloorplanPreviewUrl, isGuestModeActive } from './editions/guestProvider';
import './drawingSurface.css';

function labelAnchor(pts: number[][]): [number, number] {
  let a = 0;
  let cx = 0;
  let cy = 0;
  const n = pts.length;
  if (n === 0) return [0, 0];
  for (let i = 0; i < n; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[(i + 1) % n];
    const f = x0 * y1 - x1 * y0;
    a += f;
    cx += (x0 + x1) * f;
    cy += (y0 + y1) * f;
  }
  if (Math.abs(a) < 1e-9) return pts[0] as [number, number];
  const c: [number, number] = [cx / (3 * a), cy / (3 * a)];
  const xs: number[] = [];
  for (let i = 0; i < n; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[(i + 1) % n];
    if ((y0 > c[1]) !== (y1 > c[1])) {
      xs.push(x0 + ((c[1] - y0) * (x1 - x0)) / (y1 - y0));
    }
  }
  xs.sort((p, q) => p - q);
  let best: [number, number] | null = null;
  for (let k = 0; k + 1 < xs.length; k += 2) {
    if (!best || xs[k + 1] - xs[k] > best[1] - best[0]) best = [xs[k], xs[k + 1]];
  }
  if (best && (c[0] < best[0] || c[0] > best[1])) return [(best[0] + best[1]) / 2, c[1]];
  return c;
}

export type PageBounds = { page: number; x_min: number; y_min: number; width: number; height: number; coordinate_system: 'source_xy_y_up' | 'page_xy_y_down' };
export type DrawingView = { drawing_id: string; revision: number; filename: string; format: string; document_id: string; pages: PageBounds[]; warnings: string[]; preview_supported: boolean };

export type LiveGeometryFrame =
  | { kind: 'vertex'; zoneId: string; points: Point2D[]; areaM2: number; scaleFactor: number; clampedToWall: boolean }
  | { kind: 'splice'; zoneId: string; axis: 'x' | 'y'; ratio: number; primaryAreaM2: number; secondaryAreaM2: number; seamLengthM: number; scaleFactor: number }
  | { kind: 'scale'; scaleMultiplier: number; scaleFactor: number; areasByZone: Record<string, number> };

export type LiveGeometryCommit = LiveGeometryFrame & { noteOverride?: string };

type Authoring = {
  floorplan?: Floorplan | null;
  preview?: string;
  defaultDrawingId?: string | null;
  editableGeometry: boolean;
  disabled: boolean;
  addRoom: (points: Point2D[], plan: PlanPage) => void;
  calibrate: (calibration: Calibration) => void;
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

type VertexDragState = {
  pointerId: number;
  zoneId: string;
  zoneName: string;
  vertexIndex: number;
  points: Point2D[];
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
  inwardSign: number;
  dimOffset: number;
};

type SpliceDragState = {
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
  const [geometryRevision, setGeometryRevision] = useState(0);
  const [overlay, setOverlay] = useState(true);
  const [showWalls, setShowWalls] = useState(true);
  const [snapEnabled, setSnapEnabled] = useState(!authoring?.floorplan);
  const [gridStepM, setGridStepM] = useState(0.1);
  const [showDims, setShowDims] = useState(true);
  const [inlineDim, setInlineDim] = useState<InlineDimEdit | null>(null);
  const [exportMode, setExportMode] = useState<'overlay' | 'source_copy'>('overlay');
  const [boundaryMode, setBoundaryMode] = useState(false);
  const [sourceRegionId, setSourceRegionId] = useState('');
  const [scale, setScale] = useState(1);
  const [rotation, setRotation] = useState(0);
  const [pan, setPan] = useState<[number, number]>([0, 0]);
  const [tool, setTool] = useState<'draw' | 'calibrate' | null>(null);
  const [marks, setMarks] = useState<Point2D[]>([]);
  const [pointer, setPointer] = useState<Point2D | null>(null);
  const [knownLength, setKnownLength] = useState('');
  const [toolError, setToolError] = useState('');

  const drag = useRef<{ id: number; x: number; y: number; start: [number, number]; matrix: DOMMatrix; zone?: string; region?: string } | null>(null);
  const vertexDrag = useRef<VertexDragState | null>(null);
  const lastVertexTap = useRef<{ zoneId: string; index: number; at: number } | null>(null);
  const spliceDrag = useRef<SpliceDragState | null>(null);
  const vertexRaf = useRef<number | null>(null);
  const spliceRaf = useRef<number | null>(null);
  const scaleRaf = useRef<number | null>(null);
  const pendingScaleMult = useRef<number | null>(null);
  const scaleDragging = useRef(false);
  const moved = useRef(false);

  // Direct DOM refs for 60fps zero-re-render vertex, splice, dimension & HUD updates
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const rotGroupRef = useRef<SVGGElement | null>(null);
  const polygonRefs = useRef<Record<string, SVGPolygonElement | null>>({});
  const secondaryPolyRefs = useRef<Record<string, SVGPolygonElement | null>>({});
  const wallBoundaryRefs = useRef<Record<string, SVGPolygonElement | null>>({});
  const spliceLineRefs = useRef<Record<string, SVGLineElement | null>>({});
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
  const selectedZone = board.zones.find(z => selected.includes(z.id));

  const drawingScaleNum = baseScaleFactor && baseScaleFactor > 0
    ? baseScaleFactor
    : drawing?.scale_factor && Number(drawing.scale_factor) > 0
      ? Number(drawing.scale_factor)
      : null;
  const activeScaleFactor = drawingScaleNum ? drawingScaleNum * scaleMultiplier : null;
  const geometryScale = activeScaleFactor ?? (authoring?.editableGeometry ? 0 : null);

  function openTool(next: typeof tool) {
    setTool(next);
    setMarks([]);
    setPointer(null);
    setKnownLength('');
    setToolError('');
    setInlineDim(null);
    lastVertexTap.current = null;
  }

  useEffect(() => {
    if (selectedZone?.drawing_id && drawings.some(d => d.id === selectedZone.drawing_id)) {
      setDrawingId(selectedZone.drawing_id);
      setPage(selectedZone.page ?? 1);
    }
    setInlineDim(null);
  }, [selectedZone?.id, selectedZone?.drawing_id]);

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
    setScale(1);
    setPan([0, 0]);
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
    setScale(1);
    setPan([0, 0]);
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
      onLiveGeometryEnd?.();
    };
  }, [onLiveGeometryEnd]);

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
  const rotationTransform =
    rotation === 90 ? `translate(${bounds?.height} 0) rotate(90)`
      : rotation === 180 ? `translate(${bounds?.width} ${bounds?.height}) rotate(180)`
        : rotation === 270 ? `translate(0 ${bounds?.width}) rotate(270)`
          : undefined;

  const matching = board.zones.filter(
    z => z.drawing_id === drawing?.id && z.drawing_revision === drawing?.revision && (z.page ?? 1) === page && z.points?.length && z.points.every(p => p.every(Number.isFinite)),
  );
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

  const getWallPoints = (z: WorkbenchBoard['zones'][number]): Point2D[] =>
    (z.points ?? []) as Point2D[];

  const getPrimaryFloorPoints = (z: WorkbenchBoard['zones'][number]): Point2D[] => {
    const wallPts = getWallPoints(z);
    const splice = roomSplices?.[z.id];
    if (splice?.enabled && wallPts.length >= 4) {
      return clipPolygonByAxis(wallPts, splice.axis, splice.ratio).primary;
    }
    return (pointsByZone?.[z.id] ?? wallPts) as Point2D[];
  };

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
  const updateEdgeVisualsDom = (zoneId: string, pts: Point2D[], scaleFactor: number, inwardSign: number, dimOffset: number, activeEdges?: Set<number>) => {
    const n = pts.length - 1;
    for (let eIdx = 0; eIdx < n; eIdx++) {
      const a = pts[eIdx];
      const b = pts[(eIdx + 1) % n];
      const va = toView(a);
      const vb = toView(b);
      const key = `${zoneId}:${eIdx}`;

      const midG = addMidGroupRefs.current[key];
      if (midG) {
        midG.setAttribute('transform', `translate(${(va[0] + vb[0]) * 0.5} ${(va[1] + vb[1]) * 0.5})`);
      }

      const dimG = dimGroupRefs.current[key];
      const dimT = dimTextRefs.current[key];
      if (dimG && dimT) {
        const [dx, dy] = edgeDimPosition(va, vb, inwardSign, dimOffset);
        dimG.setAttribute('transform', `translate(${dx} ${dy})`);
        const lenM = Math.hypot(b[0] - a[0], b[1] - a[1]) * scaleFactor;
        dimT.textContent = `${lenM.toFixed(2)}m`;
        if (activeEdges) dimG.classList.toggle('is-active', activeEdges.has(eIdx));
      }
    }
  };

  const flushVertexFrame = () => {
    vertexRaf.current = null;
    const vd = vertexDrag.current;
    if (!vd || !bounds) return;

    const rawVx = vd.invMatrix.a * vd.latestClientX + vd.invMatrix.c * vd.latestClientY + vd.invMatrix.e;
    const rawVy = vd.invMatrix.b * vd.latestClientX + vd.invMatrix.d * vd.latestClientY + vd.invMatrix.f;
    let candidateSource = fromView([rawVx, rawVy]);

    // 1. Snap to room-anchored architectural grid (Revit-style module snap)
    if (vd.gridStepUnits > 0) {
      candidateSource = snapPointToRoomGrid(candidateSource, vd.wallOrigin, vd.gridStepUnits);
    }

    const clamped = authoring?.editableGeometry
      ? { point: candidateSource, clamped: false }
      : clampPointToPolygon(candidateSource, vd.wallPoly, vd.snapTol);
    const [sx, sy] = clamped.point;
    const [vx, vy] = toView(clamped.point);
    vd.clampedToWall = clamped.clamped;

    vd.points[vd.vertexIndex] = [sx, sy];
    if (vd.vertexIndex === 0 && vd.points.length > 1) {
      vd.points[vd.points.length - 1] = [sx, sy];
    }

    // Direct SVG DOM updates: zero React re-render, zero <image> redraw
    const polyEl = polygonRefs.current[vd.zoneId];
    if (polyEl) {
      polyEl.setAttribute('points', vd.points.map(p => toView(p).join(',')).join(' '));
      polyEl.classList.toggle('ds-poly-warning', isPolygonSelfIntersecting(vd.points));
    }
    const wallEl = wallBoundaryRefs.current[vd.zoneId];
    if (wallEl) {
      wallEl.classList.toggle('ds-wall-boundary-hit', clamped.clamped);
    }

    const vKey = `${vd.zoneId}:${vd.vertexIndex}`;
    const circleEl = vertexRefs.current[vKey];
    if (circleEl) {
      circleEl.setAttribute('cx', String(vx));
      circleEl.setAttribute('cy', String(vy));
    }
    const hitEl = hitVertexRefs.current[vKey];
    if (hitEl) {
      hitEl.setAttribute('cx', String(vx));
      hitEl.setAttribute('cy', String(vy));
    }

    const n = vd.points.length - 1;
    const prevEdge = (vd.vertexIndex - 1 + n) % n;
    const nextEdge = vd.vertexIndex % n;
    updateEdgeVisualsDom(vd.zoneId, vd.points, vd.activeScaleFactor, vd.inwardSign, vd.dimOffset, new Set([prevEdge, nextEdge]));

    const areaM2 = polygonAreaM2(vd.points, vd.activeScaleFactor);
    const prevLenM = Math.hypot(vd.points[vd.vertexIndex][0] - vd.points[prevEdge][0], vd.points[vd.vertexIndex][1] - vd.points[prevEdge][1]) * vd.activeScaleFactor;
    const nextLenM = Math.hypot(vd.points[(nextEdge + 1) % n][0] - vd.points[vd.vertexIndex][0], vd.points[(nextEdge + 1) % n][1] - vd.points[vd.vertexIndex][1]) * vd.activeScaleFactor;

    if (liveHudRef.current) {
      liveHudRef.current.hidden = false;
      liveHudRef.current.classList.toggle('is-warm', clamped.clamped);
      const gridTag = vd.gridStepUnits > 0 ? ` · 捕捉 ${gridStepM}m` : '';
      liveHudRef.current.textContent = vd.activeScaleFactor === 0 ? `${vd.zoneName} · 底图待校准` : clamped.clamped
        ? `${vd.zoneName.split(' · ')[0]} · 已贴合墙体硬边界 · 边 ${prevLenM.toFixed(2)}m / ${nextLenM.toFixed(2)}m · ${areaM2.toFixed(2)} m²`
        : `${vd.zoneName.split(' · ')[0]} · 边 ${prevLenM.toFixed(2)}m / ${nextLenM.toFixed(2)}m · ${areaM2.toFixed(2)} m²${gridTag}`;
    }

    onLiveGeometryFrame?.({
      kind: 'vertex',
      zoneId: vd.zoneId,
      points: vd.points,
      areaM2,
      scaleFactor: vd.activeScaleFactor,
      clampedToWall: clamped.clamped,
    });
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
    if (snapEnabled && gridStepM > 0 && sd.activeScaleFactor > 0) {
      const stepUnits = gridStepM / sd.activeScaleFactor;
      coord = sd.boundsMin + Math.round((coord - sd.boundsMin) / stepUnits) * stepUnits;
    }

    const span = sd.boundsMax - sd.boundsMin;
    const ratio = span > 1e-6 ? Math.max(0.12, Math.min(0.88, (coord - sd.boundsMin) / span)) : 0.5;
    sd.ratio = ratio;

    const split = clipPolygonByAxis(sd.wallPoly, sd.axis, ratio);
    const primEl = polygonRefs.current[sd.zoneId];
    if (primEl && split.primary.length >= 4) {
      primEl.setAttribute('points', split.primary.map(p => toView(p).join(',')).join(' '));
    }
    const secEl = secondaryPolyRefs.current[sd.zoneId];
    if (secEl && split.secondary.length >= 4) {
      secEl.setAttribute('points', split.secondary.map(p => toView(p).join(',')).join(' '));
    }
    if (split.seam) {
      const p1 = toView(split.seam[0]);
      const p2 = toView(split.seam[1]);
      const midX = (p1[0] + p2[0]) * 0.5;
      const midY = (p1[1] + p2[1]) * 0.5;
      const lineEl = spliceLineRefs.current[sd.zoneId];
      if (lineEl) {
        lineEl.setAttribute('x1', String(p1[0]));
        lineEl.setAttribute('y1', String(p1[1]));
        lineEl.setAttribute('x2', String(p2[0]));
        lineEl.setAttribute('y2', String(p2[1]));
      }
      const handleEl = spliceHandleRefs.current[sd.zoneId];
      if (handleEl) {
        handleEl.setAttribute('cx', String(midX));
        handleEl.setAttribute('cy', String(midY));
      }
      const hitEl = spliceHitRefs.current[sd.zoneId];
      if (hitEl) {
        hitEl.setAttribute('cx', String(midX));
        hitEl.setAttribute('cy', String(midY));
      }
    }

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
      map[z.id] = polygonAreaM2(getPrimaryFloorPoints(z), nextScaleFactor);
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
      const pts = getPrimaryFloorPoints(selectedZone);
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

  const cancelPointerGeometry = () => {
    if (vertexRaf.current !== null) { cancelAnimationFrame(vertexRaf.current); vertexRaf.current = null; }
    if (spliceRaf.current !== null) { cancelAnimationFrame(spliceRaf.current); spliceRaf.current = null; }
    if (vertexDrag.current || (onLiveGeometryEnd && spliceDrag.current)) setGeometryRevision((n) => n + 1);
    vertexDrag.current = null;
    spliceDrag.current = null;
    if (liveHudRef.current) { liveHudRef.current.hidden = true; liveHudRef.current.classList.remove('is-warm'); }
    drag.current = null;
    onLiveGeometryEnd?.();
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

  // Revit-style inline dimension typing commit
  const commitInlineDim = () => {
    if (!inlineDim || !activeScaleFactor) { setInlineDim(null); return; }
    const targetZone = matching.find(z => z.id === inlineDim.zoneId);
    const val = Number(inlineDim.value.trim());
    setInlineDim(null);
    if (!targetZone || !Number.isFinite(val) || val <= 0.05) return;

    const currentPts = getPrimaryFloorPoints(targetZone);
    const wallPoly = getWallPoints(targetZone);
    const res = resizePolygonEdge(currentPts, wallPoly, inlineDim.edgeIndex, val, activeScaleFactor);
    const nextArea = polygonAreaM2(res.points, activeScaleFactor);
    commitLiveGeometry({
      kind: 'vertex',
      zoneId: targetZone.id,
      points: res.points,
      areaM2: nextArea,
      scaleFactor: activeScaleFactor,
      clampedToWall: res.clampedToWall,
      noteOverride: `精准输入边长 L${inlineDim.edgeIndex + 1} = ${res.actualLengthM.toFixed(2)}m（墙界锁定）`,
    });
    if (res.clampedToWall) {
      onGeometryNotice?.(`L${inlineDim.edgeIndex + 1} 已达房间墙体硬边界，最大可设为 ${res.actualLengthM.toFixed(2)} m。`);
    } else {
      onGeometryNotice?.(`已将 L${inlineDim.edgeIndex + 1} 精确调整为 ${res.actualLengthM.toFixed(2)} m（面积 ${nextArea.toFixed(2)} m²）。`);
    }
  };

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
        <button
          disabled={canDirectImport ? authoring.disabled : false}
          onClick={() => (canDirectImport ? authoring.onImportFloorplan?.() : ctx.navigate('projects'))}
        >
          {canDirectImport ? '导入底图（PDF / DXF / 图片）' : '去项目导入图纸'}
        </button>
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
  const vertexRadius = maxSpan / 260 / scale;
  const wallSnapTol = maxSpan / 150 / scale;
  const dimOffset = maxSpan / 32 / scale;
  const dimFontSize = screenScale ? 11 / screenScale : maxSpan / 52 / scale;
  const dimPillW = dimFontSize * 5.0;
  const dimPillH = dimFontSize * 1.7;
  const gridStepUnits = activeScaleFactor && activeScaleFactor > 0 ? gridStepM / activeScaleFactor : 0;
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
  const validPolygon = (pts: Point2D[]) => {
    const unique = new Set(pts.slice(0, -1).map((p) => p.join(',')));
    return unique.size === pts.length - 1 && unique.size >= 3 && polygonAreaM2(pts, 1) > 0 && !isPolygonSelfIntersecting(pts, true);
  };
  const finishDrawing = () => {
    if (!authoring || authoring.disabled || marks.length < 3) return;
    const closed = [...marks, marks[0]];
    if (!validPolygon(closed)) { setToolError('分区须有面积，边界不可交叉。'); return; }
    authoring.addRoom(closed, plan);
    openTool(null);
  };
  const addMark = (event: MouseEvent<SVGSVGElement>) => {
    if (!tool || !authoring || authoring.disabled || !loaded) return;
    if (tool === 'calibrate' && marks.length >= 2) return;
    const point = sourcePoint(event.clientX, event.clientY);
    if (!point) return;
    const last = marks.at(-1);
    if (tool === 'draw' && marks.length >= 3 && (event.detail > 1 || nearMark(point, marks[0], 10))) {
      finishDrawing();
      return;
    }
    if (last && nearMark(last, point, 2)) return;
    if (marks.length >= 59) { setToolError('最多可绘制 59 个顶点。'); return; }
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
    authoring.calibrate({ points: [marks[0], marks[1]], length_m: lengthM, drawing_id: plan.drawing_id, page });
    openTool(null);
  };
  const guide = tool ? [...marks, ...(pointer && marks.length && (tool === 'draw' || marks.length === 1) ? [pointer] : [])].map(toView) : [];
  const dimensionMid = guide.length === 2 ? [(guide[0][0] + guide[1][0]) / 2, (guide[0][1] + guide[1][1]) / 2] : null;

  // Room-anchored grid pattern origin for the selected room
  const selectedWallPts = selectedZone ? getWallPoints(selectedZone) : [];
  const selectedWallBounds = selectedWallPts.length >= 4 ? polygonBounds(selectedWallPts) : null;
  const gridOriginView = selectedWallBounds && bounds
    ? toView([selectedWallBounds.minX, selectedWallBounds.minY])
    : [0, 0] as Point2D;

  return (
    <div className="drawing-surface">
      <div className="ds-toolbar">
        {fixedStudy && drawings.length === 1 ? (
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
        <a href={url(`documents/${drawing.document_id}/file`, ctx.workspace)} target="_blank" rel="noreferrer">原文件</a>
        <span className="ds-version">v{drawing.revision}</span>
        {matching.length > 0 && !adoptionDisabled && (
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

      <div className="ds-tools">
        {!fixedStudy && (
          <button className={boundaryMode ? 'active' : ''} aria-label="选择候选边界" aria-pressed={boundaryMode} onClick={() => { setBoundaryMode(!boundaryMode); setSourceRegionId(''); }}>
            <ScanLine size={16} /><span>边界</span>
          </button>
        )}
        <label htmlFor="ds-overlay-toggle"><input id="ds-overlay-toggle" name="ds_overlay" type="checkbox" checked={overlay} onChange={e => setOverlay(e.target.checked)} />地面</label>
        {liveEditEnabled && (
          <>
            <label htmlFor="ds-walls-toggle" className="ds-wall-toggle"><input id="ds-walls-toggle" name="ds_walls" type="checkbox" checked={showWalls} onChange={e => setShowWalls(e.target.checked)} />墙面</label>
            <label htmlFor="ds-dims-toggle"><input id="ds-dims-toggle" name="ds_dims" type="checkbox" checked={showDims} onChange={e => setShowDims(e.target.checked)} />标注</label>
            <div className="ds-grid-snap" title="类似 Revit 建筑模数网格捕捉（以当前房间墙角为 0.00m 原点）">
              <label htmlFor="ds-snap-toggle">
                <input id="ds-snap-toggle" name="ds_snap" type="checkbox" checked={snapEnabled} onChange={e => setSnapEnabled(e.target.checked)} />
                <Grid3X3 size={11} />捕捉
              </label>
              <select
                id="ds-snap-step"
                name="ds_snap_step"
                aria-label="网格捕捉步长"
                value={gridStepM}
                disabled={!snapEnabled}
                onChange={e => setGridStepM(Number(e.target.value))}
              >
                <option value={0.05}>50mm</option>
                <option value={0.1}>0.1m</option>
                <option value={0.3}>0.3m</option>
                <option value={0.6}>0.6m 砖模</option>
              </select>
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

        {authoring && (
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
          <button aria-label="逆时针旋转图纸" title="逆时针旋转，仅改变观看方向" disabled={!available || !!error} onClick={() => { setRotation(r => (r + 270) % 360); setScale(1); setPan([0, 0]); setInlineDim(null); }}><RotateCcw size={15} /></button>
          <button aria-label="缩小图纸" disabled={!available || !!error} onClick={() => { setScale(s => Math.max(1, s / 1.5)); setInlineDim(null); }}><Minus size={15} /></button>
          <button aria-label="适合图面" disabled={!available || !!error} onClick={() => { setScale(1); setPan([0, 0]); setInlineDim(null); }}><Maximize size={15} /><span>{Math.round(scale * 100)}%</span></button>
          <button aria-label="放大图纸" disabled={!available || !!error} onClick={() => { setScale(s => Math.min(12, s * 1.5)); setInlineDim(null); }}><Plus size={15} /></button>
        </div>
      </div>

      {error ? (
        <div className="ds-failure" role="alert"><p>{error}</p><button onClick={() => { setError(''); setRetry(n => n + 1); }}><RefreshCw size={15} />重试预览</button></div>
      ) : !view ? (
        <div className="ds-loading" role="status">正在读取原图…</div>
      ) : !available ? (
        <div className="ds-failure">此图纸暂不能生成预览，请查看原文件或导出 PDF / DXF。</div>
      ) : (
        <div ref={canvasRef} className="ds-canvas">
          {tool && (
            <form className="ds-author-prompt" onSubmit={(event) => { event.preventDefault(); if (tool === 'calibrate') applyCalibration(); else finishDrawing(); }}>
              {tool === 'calibrate' && marks.length === 2 ? (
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
              <button type="button" onClick={() => openTool(null)}>取消</button>
              {toolError && <span role="alert">{toolError}</span>}
            </form>
          )}
          {!loaded && <div className="ds-loading" role="status">正在加载图纸…</div>}
          <div ref={liveHudRef} className="ds-live-hud tabular-nums" hidden aria-live="off" />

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
                onBlur={() => {
                  if (Date.now() - inlineDim.openedAt < 180) return;
                  commitInlineDim();
                }}
              />
              <span>m</span>
              <button
                type="button"
                className="ds-inline-dim-ok"
                aria-label="确认边长"
                onMouseDown={e => { e.preventDefault(); commitInlineDim(); }}
              >
                <Check size={11} />
              </button>
            </div>
          )}

          <svg
            role="group"
            ref={fixedScreenType ? setTextViewport : undefined}
            tabIndex={fixedStudy ? 0 : undefined}
            key={geometryRevision}
            onClick={addMark}
            onPointerLeave={() => { if (tool) setPointer(null); }}
            onKeyDown={e => {
              if (!fixedStudy || e.altKey || e.metaKey || e.ctrlKey || inlineDim) return;
              if (tool && (e.key === 'Escape' || e.key === 'Enter')) {
                e.preventDefault();
                e.stopPropagation();
                if (e.key === 'Escape') openTool(null);
                else if (tool === 'draw') finishDrawing();
                return;
              }
              const step = (e.shiftKey ? .24 : .08) / scale;
              if (e.key === 'Home') { e.preventDefault(); setScale(1); setPan([0, 0]); }
              else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
                e.preventDefault();
                setPan(([x, y]) => [
                  x + (e.key === 'ArrowLeft' ? 1 : e.key === 'ArrowRight' ? -1 : 0) * displayWidth * step,
                  y + (e.key === 'ArrowUp' ? 1 : e.key === 'ArrowDown' ? -1 : 0) * displayHeight * step,
                ]);
              }
            }}
            aria-label={`${drawing.filename} 建筑图纸`}
            className={loaded ? (tool ? 'ds-authoring' : '') : 'ds-not-loaded'}
            viewBox={`${displayWidth * (1 - 1 / scale) / 2 - pan[0]} ${displayHeight * (1 - 1 / scale) / 2 - pan[1]} ${displayWidth / scale} ${displayHeight / scale}`}
            onPointerDown={e => {
              if (e.button !== 0) return;
              if (tool) { e.currentTarget.focus({ preventScroll: true }); return; }
              const target = e.target as Element;

              // 0a. Click on a Revit dimension pill -> open inline typing box!
              const dimEl = !authoring?.editableGeometry && liveEditEnabled && activeScaleFactor !== null ? target.closest('[data-dim-edge]') : null;
              if (dimEl && canvasRef.current && activeScaleFactor !== null) {
                const dZoneId = dimEl.getAttribute('data-dim-zone');
                const dEdgeIdx = Number(dimEl.getAttribute('data-dim-edge'));
                const targetZone = matching.find(z => z.id === dZoneId);
                if (targetZone && Number.isInteger(dEdgeIdx)) {
                  e.preventDefault();
                  e.stopPropagation();
                  const pts = getPrimaryFloorPoints(targetZone);
                  const n = pts.length - 1;
                  const a = pts[dEdgeIdx];
                  const b = pts[(dEdgeIdx + 1) % n];
                  const curLenM = Math.hypot(b[0] - a[0], b[1] - a[1]) * activeScaleFactor;
                  const cRect = canvasRef.current.getBoundingClientRect();
                  const pRect = dimEl.getBoundingClientRect();
                  const x = Math.max(82, Math.min(cRect.width - 82, pRect.left - cRect.left + pRect.width * 0.5));
                  const y = Math.max(26, Math.min(cRect.height - 26, pRect.top - cRect.top + pRect.height * 0.5));
                  setInlineDim({ zoneId: targetZone.id, edgeIndex: dEdgeIdx, value: curLenM.toFixed(2), x, y, openedAt: Date.now() });
                  return;
                }
              }

              // 0b. Click on an edge midpoint "+" handle -> insert a new control point!
              const addEl = liveEditEnabled && geometryScale !== null ? target.closest('[data-add-vertex-edge]') : null;
              if (addEl && geometryScale !== null) {
                const aZoneId = addEl.getAttribute('data-add-vertex-zone');
                const aEdgeIdx = Number(addEl.getAttribute('data-add-vertex-edge'));
                const targetZone = matching.find(z => z.id === aZoneId);
                if (targetZone && Number.isInteger(aEdgeIdx)) {
                  e.stopPropagation();
                  setInlineDim(null);
                  const currentPts = getPrimaryFloorPoints(targetZone);
                  const nextPts = insertPolygonVertex(currentPts, aEdgeIdx);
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

              // 2. Floor vertex handle drag (grid-snapped + strictly clamped INSIDE room walls!)
              const vertexEl = liveEditEnabled && geometryScale !== null ? target.closest('[data-vertex-index]') : null;
              if (vertexEl && rotGroupRef.current && geometryScale !== null) {
                const vZoneId = vertexEl.getAttribute('data-vertex-zone');
                const vIndex = Number(vertexEl.getAttribute('data-vertex-index'));
                const targetZone = matching.find(z => z.id === vZoneId);
                const invMatrix = rotGroupRef.current.getScreenCTM()?.inverse();
                if (targetZone && Number.isInteger(vIndex) && invMatrix) {
                  e.stopPropagation();
                  const wallPoly = getWallPoints(targetZone).map(([x, y]) => [x, y] as Point2D);
                  const wb = polygonBounds(wallPoly);
                  const cloned: Point2D[] = getPrimaryFloorPoints(targetZone).map(([x, y]) => [x, y]);
                  const viewPts = cloned.map(p => toView(p));
                  const inwardSign = signedViewArea(viewPts) >= 0 ? 1 : -1;
                  vertexDrag.current = {
                    pointerId: e.pointerId,
                    zoneId: targetZone.id,
                    zoneName: targetZone.name,
                    vertexIndex: vIndex,
                    points: cloned,
                    wallPoly,
                    wallOrigin: [wb.minX, wb.minY],
                    gridStepUnits: snapEnabled ? gridStepUnits : 0,
                    snapTol: wallSnapTol,
                    invMatrix,
                    activeScaleFactor: geometryScale,
                    latestClientX: e.clientX,
                    latestClientY: e.clientY,
                    moved: false,
                    clampedToWall: false,
                    inwardSign,
                    dimOffset,
                  };
                  e.currentTarget.setPointerCapture(e.pointerId);
                  return;
                }
              }

              // 3. Canvas pan / zone selection
              const matrix = e.currentTarget.getScreenCTM()?.inverse();
              if (!matrix) return;
              const zone = target.closest('[data-zone-id]')?.getAttribute('data-zone-id') ?? undefined;
              const region = target.closest('[data-region-id]')?.getAttribute('data-region-id') ?? undefined;
              drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, start: [...pan], matrix, zone, region };
              moved.current = false;
              e.currentTarget.setPointerCapture(e.pointerId);
            }}
            onPointerMove={e => {
              if (tool) {
                if (marks.length && (tool === 'draw' || marks.length === 1)) setPointer(sourcePoint(e.clientX, e.clientY));
                return;
              }
              const sd = spliceDrag.current;
              if (sd && sd.pointerId === e.pointerId) {
                sd.latestClientX = e.clientX;
                sd.latestClientY = e.clientY;
                sd.moved = true;
                if (spliceRaf.current === null) {
                  spliceRaf.current = requestAnimationFrame(flushSpliceFrame);
                }
                return;
              }
              const vd = vertexDrag.current;
              if (vd && vd.pointerId === e.pointerId) {
                vd.latestClientX = e.clientX;
                vd.latestClientY = e.clientY;
                vd.moved = true;
                if (vertexRaf.current === null) {
                  vertexRaf.current = requestAnimationFrame(flushVertexFrame);
                }
                return;
              }
              const current = drag.current;
              if (!current || current.id !== e.pointerId) return;
              const dx = e.clientX - current.x;
              const dy = e.clientY - current.y;
              if (Math.hypot(dx, dy) > 4) moved.current = true;
              if (moved.current) {
                setPan([
                  current.start[0] + current.matrix.a * dx + current.matrix.c * dy,
                  current.start[1] + current.matrix.b * dx + current.matrix.d * dy,
                ]);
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
                if (vertexRaf.current !== null) {
                  cancelAnimationFrame(vertexRaf.current);
                  flushVertexFrame();
                }
                const wallEl = wallBoundaryRefs.current[vd.zoneId];
                if (wallEl) wallEl.classList.remove('ds-wall-boundary-hit');
                const n = vd.points.length - 1;
                for (let ei = 0; ei < n; ei++) {
                  dimGroupRefs.current[`${vd.zoneId}:${ei}`]?.classList.remove('is-active');
                }
                vertexDrag.current = null;
                if (liveHudRef.current) { liveHudRef.current.hidden = true; liveHudRef.current.classList.remove('is-warm'); }
                if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
                const at = performance.now();
                const last = lastVertexTap.current;
                lastVertexTap.current = vd.moved ? null : { zoneId: vd.zoneId, index: vd.vertexIndex, at };
                if (!vd.moved && last?.zoneId === vd.zoneId && last.index === vd.vertexIndex && at - last.at < 450) {
                  lastVertexTap.current = null;
                  if (vd.points.length <= 4) return;
                  const points = removePolygonVertex(vd.points, vd.vertexIndex);
                  if (authoring?.editableGeometry && !validPolygon(points)) {
                    onGeometryNotice?.('删除此点会形成无效分区。');
                    return;
                  }
                  commitLiveGeometry({ kind: 'vertex', zoneId: vd.zoneId, points, scaleFactor: vd.activeScaleFactor,
                    areaM2: polygonAreaM2(points, vd.activeScaleFactor), clampedToWall: false,
                    noteOverride: `删除控制点 V${vd.vertexIndex + 1}` });
                } else if (vd.moved) {
                  if (authoring?.editableGeometry && !validPolygon(vd.points)) {
                    const original = matching.find((z) => z.id === vd.zoneId);
                    if (original) {
                      const points = getPrimaryFloorPoints(original);
                      onLiveGeometryFrame?.({ kind: 'vertex', zoneId: vd.zoneId, points,
                        areaM2: polygonAreaM2(points, vd.activeScaleFactor), scaleFactor: vd.activeScaleFactor, clampedToWall: false });
                    }
                    onLiveGeometryEnd?.();
                    onGeometryNotice?.('分区边界无效，已恢复上一次几何。');
                    setGeometryRevision((n) => n + 1);
                    return;
                  }
                  const finalArea = polygonAreaM2(vd.points, vd.activeScaleFactor);
                  commitLiveGeometry({
                    kind: 'vertex',
                    zoneId: vd.zoneId,
                    points: vd.points.map(([x, y]) => [x, y] as Point2D),
                    areaM2: finalArea,
                    scaleFactor: vd.activeScaleFactor,
                    clampedToWall: vd.clampedToWall,
                  });
                }
                return;
              }
              const current = drag.current;
              if (current?.id === e.pointerId && !moved.current && current.zone) onSelect(current.zone);
              if (current?.id === e.pointerId && !moved.current && current.region) setSourceRegionId(current.region);
              drag.current = null;
              if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
            }}
            onPointerCancel={cancelPointerGeometry}
            onLostPointerCapture={onLiveGeometryEnd ? (event) => {
              if (vertexDrag.current?.pointerId === event.pointerId || spliceDrag.current?.pointerId === event.pointerId) {
                cancelPointerGeometry();
              }
            } : undefined}
          >
            <defs>
              {/* Room-anchored Revit drafting snap grid */}
              {liveEditEnabled && snapEnabled && gridStepUnits > 1 && (
                <pattern
                  id="ds-room-grid"
                  patternUnits="userSpaceOnUse"
                  x={gridOriginView[0]}
                  y={gridOriginView[1]}
                  width={gridStepUnits}
                  height={gridStepUnits}
                >
                  <path
                    d={`M ${gridStepUnits} 0 L 0 0 0 ${gridStepUnits}`}
                    fill="none"
                    stroke="#46637F"
                    strokeOpacity="0.16"
                    strokeWidth={Math.max(0.5, maxSpan / 900 / scale)}
                  />
                  <circle
                    cx={0}
                    cy={0}
                    r={Math.max(0.6, maxSpan / 620 / scale)}
                    fill="#46637F"
                    fillOpacity="0.34"
                  />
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
                      <polygon points={wallPtsStr} />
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
                x={0}
                y={0}
                width={bounds!.width}
                height={bounds!.height}
                preserveAspectRatio="none"
                onLoad={() => setLoaded(true)}
                onError={() => { setLoaded(false); setError('原图加载失败。未显示材料叠加，请重试或查看原文件。'); }}
              />

              {/* Architectural Room Layers */}
              {loaded && matching.map(z => {
                const wallPts = getWallPoints(z);
                const wallViewPts = wallPts.map(p => toView(p).join(',')).join(' ');
                const splice = roomSplices?.[z.id];
                const split = splice?.enabled ? clipPolygonByAxis(wallPts, splice.axis, splice.ratio) : null;
                const primaryPts = split ? split.primary : getPrimaryFloorPoints(z);
                const primaryViewPts = primaryPts.map(p => toView(p));
                const inwardSign = signedViewArea(primaryViewPts) >= 0 ? 1 : -1;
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

                const seamView = split?.seam ? [toView(split.seam[0]), toView(split.seam[1])] as [Point2D, Point2D] : null;
                const seamMid = seamView ? [(seamView[0][0] + seamView[1][0]) * 0.5, (seamView[0][1] + seamView[1][1]) * 0.5] as Point2D : null;
                const detailInfo = splice?.enabled ? getDetailAssembly(splice.detailId) : null;
                const seamMeters = split && activeScaleFactor ? split.seamLengthUnits * activeScaleFactor : 0;
                const numEdges = Math.max(0, primaryPts.length - 1);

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
                    {/* 0. Subtle room-anchored snap grid inside the selected room */}
                    {isSelected && liveEditEnabled && snapEnabled && gridStepUnits > 1 && (
                      <polygon
                        points={wallViewPts}
                        fill="url(#ds-room-grid)"
                        pointerEvents="none"
                      />
                    )}

                    {/* 1. Primary Floor Material Patch */}
                    {overlay && (
                      <polygon
                        ref={el => { polygonRefs.current[z.id] = el; }}
                        className="ds-floor-patch"
                        points={primaryViewPts.map(p => p.join(',')).join(' ')}
                        fill={mode === 'material' && (z.hatch_pattern || 'diagonal') !== 'solid' ? `url(#hatch-${z.id})` : fill}
                        fillOpacity={mode === 'material' && (z.hatch_pattern || 'diagonal') !== 'solid' ? (isSelected ? .44 : .22) : isSelected ? .22 : .10}
                        stroke={isSelected ? 'var(--hud-signal, #46637F)' : fill}
                        strokeWidth={isSelected ? 2.4 : 1.1}
                        vectorEffect="non-scaling-stroke"
                      />
                    )}

                    {/* 2. Secondary Floor Splice Patch */}
                    {overlay && split && split.secondary.length >= 4 && (
                      <polygon
                        ref={el => { secondaryPolyRefs.current[z.id] = el; }}
                        points={split.secondary.map(p => toView(p).join(',')).join(' ')}
                        fill={`url(#hatch-sec-${z.id})`}
                        fillOpacity={0.72}
                        stroke="var(--orange, #D9844E)"
                        strokeWidth={isSelected ? 2 : 1.3}
                        vectorEffect="non-scaling-stroke"
                      />
                    )}

                    {/* 3. Architectural Wall Finish Inward Band */}
                    {showWalls && wallSpec && (
                      <polygon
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

                    {/* 4. Architectural Room Wall Hard Boundary Lock Frame */}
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
                    {overlay && seamView && seamMid && (
                      <g className="ds-splice-seam-group">
                        <line
                          ref={el => { spliceLineRefs.current[z.id] = el; }}
                          x1={seamView[0][0]}
                          y1={seamView[0][1]}
                          x2={seamView[1][0]}
                          y2={seamView[1][1]}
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

                    {/* 5b. Read-only Room Name & Area Label (never mutated during 60fps drag) */}
                    {showDims && overlay && primaryViewPts.length >= 3 && (() => {
                      const [lx, ly] = labelAnchor(primaryViewPts);
                      const areaVal = activeScaleFactor != null ? polygonAreaM2(primaryPts, activeScaleFactor) : null;
                      return (
                        <g
                          className={`ds-zone-label ${isSelected ? 'is-on' : ''}`}
                          transform={`translate(${lx} ${ly})`}
                          pointerEvents="none"
                          aria-hidden="true"
                        >
                          <text textAnchor="middle" fontSize={screenScale ? 16 / screenScale : dimFontSize * 1.12} dy={areaVal != null ? -dimFontSize * 0.3 : 0}>
                            {z.name.split(' · ')[0]}
                          </text>
                          {areaVal != null && (
                            <text className="ds-zone-label-area" textAnchor="middle" fontSize={screenScale ? 12 / screenScale : dimFontSize * 0.94} dy={screenScale ? 14 / screenScale : dimFontSize * 1.08}>
                              {`图形 ${fmtArea(areaVal)}`}
                            </text>
                          )}
                        </g>
                      );
                    })()}

                    {/* 6. Revit-Style Click-to-Type Edge Dimensions & "+" Add-Control-Point Midpoint Handles */}
                    {overlay && isSelected && liveEditEnabled && !splice?.enabled && geometryScale !== null && numEdges < 60 && Array.from({ length: numEdges }, (_, eIdx) => {
                      const pa = primaryPts[eIdx];
                      const pb = primaryPts[(eIdx + 1) % numEdges];
                      const va = primaryViewPts[eIdx];
                      const vb = primaryViewPts[(eIdx + 1) % numEdges];
                      const viewLen = Math.hypot(vb[0] - va[0], vb[1] - va[1]);
                      const realLenM = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]) * (activeScaleFactor ?? 0);
                      const mx = (va[0] + vb[0]) * 0.5;
                      const my = (va[1] + vb[1]) * 0.5;
                      const [dx, dy] = edgeDimPosition(va, vb, inwardSign, dimOffset);
                      const eKey = `${z.id}:${eIdx}`;

                      return (
                        <g key={eKey}>
                          {/* "+" Edge midpoint button to insert a new control point */}
                          {(numEdges < 59 || !authoring?.editableGeometry) && viewLen > vertexRadius * 4.5 && (
                            <g
                              ref={el => { addMidGroupRefs.current[eKey] = el; }}
                              className="ds-add-vertex"
                              data-add-vertex-zone={z.id}
                              data-add-vertex-edge={eIdx}
                              transform={`translate(${mx} ${my})`}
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
                          {showDims && activeScaleFactor !== null && viewLen > dimFontSize * 2.2 && (
                            <g
                              ref={el => { dimGroupRefs.current[eKey] = el; }}
                              className="ds-dim-pill"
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
                              <title>{`L${eIdx + 1}: ${realLenM.toFixed(3)} m${authoring?.editableGeometry ? '' : '（点击修改边长）'}`}</title>
                            </g>
                          )}
                        </g>
                      );
                    })}

                    {/* 7. Draggable Vertex Control Points (double-click to delete when > 3 vertices) */}
                    {overlay && isSelected && !splice?.enabled && numEdges < 60 && primaryViewPts.slice(0, numEdges).map((p, i) => {
                      const vKey = `${z.id}:${i}`;
                      return (
                        <g key={i}>
                          <circle
                            ref={el => { vertexRefs.current[vKey] = el; }}
                            className={liveEditEnabled ? 'ds-vertex-dot' : undefined}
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

              {loaded && boundaryMode && candidates.map(r => (
                <g key={r.id} data-region-id={r.id} role="button" tabIndex={0} aria-label={`边界 ${r.name}${r.confirmed ? ' 已确认' : ' 待确认'}`} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSourceRegionId(r.id); } }}>
                  <polygon points={r.points.map(p => toView(p).join(',')).join(' ')} fill={sourceRegionId === r.id ? '#46637F' : '#8b9bb8'} fillOpacity={sourceRegionId === r.id ? .18 : .03} stroke={sourceRegionId === r.id ? '#46637F' : '#8491ad'} strokeDasharray={r.confirmed ? undefined : '5 4'} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
                  <title>{r.name} · {r.confirmed ? '已确认' : '待复核'}</title>
                </g>
              ))}
            </g>
          </svg>
        </div>
      )}

      {boundaryMode && (
        <div className="ds-boundary-action">
          {sourceRegion ? (
            <>
              <ScanLine size={18} />
              <div><strong>{sourceRegion.name}</strong><small>{sourceRegion.confirmed && drawing.scale_confirmed ? `${sourceRegion.area} m²` : '边界或尺度待确认'}</small></div>
              <button disabled={adoptionDisabled || !sourceRegion.confirmed || !drawing.scale_confirmed} onClick={() => void onAdoptRegion(drawing.id, drawing.revision, sourceRegion.id)}><Check size={14} />采用边界</button>
            </>
          ) : (
            <>
              <ScanLine size={17} /><span>{candidates.length ? `点击候选边界 · ${candidates.length} 个` : '当前没有可采用边界'}</span>
              <button onClick={() => ctx.navigate('projects')}><Plus size={14} />定义边界</button>
            </>
          )}
          {adoptionDisabled && <small>先保存草稿，再采用边界</small>}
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
      {matching.length === 0 && <div className="ds-note"><ScanLine size={16} /><span>尚未分配区域</span><button onClick={() => setBoundaryMode(true)}>选择边界</button><button onClick={() => ctx.navigate('projects')}>校准 / 描区</button></div>}
      {!fixedStudy && ((view?.warnings.length ?? 0) > 0 || board.zones.length > 0) && <details className="ds-detail"><summary>图纸与区域说明{view?.warnings.length ? ` · ${view.warnings.length} 条` : ''}</summary>{view?.warnings.map((w, i) => <p key={i}>{w}</p>)}{regionList}</details>}
    </div>
  );
}
