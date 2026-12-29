import type { PageBounds } from '@/DrawingSurface';
import { ceilPacks, type Point2D } from '@/fastCalc';
import { spatialPolygonArea } from '@/spatialCost';
import type { WorkbenchZone } from '@/workbenchTypes';
import { sameChanges } from '@/pocChanges';
import type { Changes } from './useAuroraEngine';
import { satisfied, type CanvasConstraint } from '../lib/constraintSolver';
import type { DetectedCadOpening, Spatial3D, UnitCandidate, UnitOverride } from '@/spatial3d/types';

export type PlanPage = { drawing_id: string; drawing_revision: number; page: number };
export type CanvasZone = PlanPage & { id: string; name: string; points: Point2D[] | null };
export type Calibration = Pick<PlanPage, 'drawing_id' | 'page'> & { points: [Point2D, Point2D]; length_m: string };
export type { CanvasConstraint, DetectedCadOpening, Spatial3D, UnitCandidate, UnitOverride };
export type StudyCanvas = {
  zones: CanvasZone[];
  calibration: Calibration | null;
  constraints?: CanvasConstraint[];
  spatial3d?: Spatial3D | null;
};
export type CadCleanupReport = {
  warnings?: { code: string; message: string }[];
  truncation?: Record<string, number>;
  scaleProvenance?: 'declared' | 'calibrated' | 'inferred' | 'manual_override';
  scaleConfirmed?: boolean;
  activeUnit?: string;
  inferredUnit?: string;
  evidenceSummary?: string;
  unitCandidates?: UnitCandidate[];
  detectedOpeningCount?: number;
  excludedVoids?: number;
  excludedReview?: number;
  excludedNoise?: number;
  rawCount: number;
  cleanedCount: number;
  removedInvalid: number;
  removedNoise: number;
  removedFrames: number;
  removedDuplicates: number;
  namedFromText: number;
  bridgedOpenings?: number;
  skippedNoiseBlocks?: number;
  sourcesUsed: string[];
  unit: string;
  suggestedScaleFactor: string | null;
};
export type CadLayerInfo = {
  name: string;
  entityCount: number;
  recommended: boolean;
  selected?: boolean;
};
export type CadPreviewContour = {
  id: string;
  name: string;
  layer: string;
  sourceKind: string;
  sourceLayers?: string[];
  existingZoneId?: string;
  vertexCount: number;
  centroid: Point2D;
  areaRaw: number;
  areaM2: number | null;
  previewAreaM2?: number | null;
  points: Point2D[];
};
export type CadPreviewResult = {
  bounds: PageBounds;
  contours: CadPreviewContour[];
  openings?: DetectedCadOpening[];
  layers: CadLayerInfo[];
  report: CadCleanupReport;
};
export type Floorplan = {
  id: string;
  filename: string;
  format: string;
  bounds: PageBounds;
  warnings: string[];
  cleanup_report?: CadCleanupReport;
  extracted_contour_count?: number;
  page_index?: number;
  page_count?: number;
  rollback_revision?: number;
};

export type CadOptions = {
  include_layers?: string[] | null;
  page_index?: number;
  bridge_openings?: boolean;
  include_blocks?: boolean;
  min_area_ratio?: number;
  unit_override?: UnitOverride | null;
};

export function cadOptions(opts: CadOptions, activePage = 0) {
  return {
    page_index: opts.page_index ?? activePage,
    include_lines: true,
    bridge_openings: opts.bridge_openings ?? true,
    include_blocks: opts.include_blocks ?? true,
    include_layers: opts.include_layers ?? null,
    ...(opts.unit_override ? { unit_override: opts.unit_override } : {}),
    ...(opts.min_area_ratio != null ? { min_area_ratio: opts.min_area_ratio } : {}),
  };
}

export function cadSelection(contours: CadPreviewContour[], selected: string[], names: Record<string, string>) {
  // New contours start selected. Preserve an explicit deselection or a
  // partially edited name when a filter leaves the same geometry in view.
  return {
    selected: contours.filter(c => !(c.id in names) || selected.includes(c.id)).map(c => c.id),
    names: Object.fromEntries(contours.map(c => [c.id, names[c.id] ?? c.name])),
  };
}

export function cadLayers(layers: CadLayerInfo[]) {
  return layers.filter(layer => layer.selected ?? layer.recommended).map(layer => layer.name);
}

export function cadRegistration(bounds: PageBounds) {
  const { width, height, x_min, y_min, coordinate_system } = bounds;
  return {
    viewBox: [0, 0, width, height].join(' '),
    project: ([x, y]: Point2D): Point2D =>
      [x - x_min, coordinate_system === 'source_xy_y_up' ? height - (y - y_min) : y - y_min],
  };
}

export function cadFeedback(report: CadCleanupReport) {
  const scale = report.scaleProvenance === 'calibrated' ? '已手动校准'
    : report.scaleProvenance === 'declared' ? `声明单位 ${report.unit} · ${report.scaleConfirmed ? '已应用' : '比例待核对'}`
    : report.scaleConfirmed ? '已确认推测比例' : '比例未确认 · 请两点校准';
  const limits: Record<string, string> = { rooms: '房间', segments: '线段', vertices: '顶点' };
  const cuts = Object.entries(report.truncation ?? {}).map(([key, n]) => `${limits[key] ?? key}超限 ${n}`);
  const warnings = [...new Set(report.warnings?.map(w => w.message))];
  const excluded = (report.excludedNoise ?? 0) + (report.removedNoise ?? 0);
  return [scale, ...cuts, excluded && `已过滤 ${excluded} 处干扰图元`,
    report.excludedVoids && `已排除 ${report.excludedVoids} 个孔洞`,
    report.excludedReview && `${report.excludedReview} 个边界待复核`,
    report.bridgedOpenings && `已桥接 ${report.bridgedOpenings} 处缺口，请核对`, ...warnings]
    .filter((s): s is string => typeof s === 'string' && !!s);
}

export function cadDimensions(contour: CadPreviewContour, report: CadCleanupReport) {
  const scale = Number(report.suggestedScaleFactor);
  if (!(scale > 0)) return '';
  const span = (axis: number) => {
    const values = contour.points.map(p => p[axis]);
    return ((Math.max(...values) - Math.min(...values)) * scale).toFixed(2);
  };
  const estimated = !report.scaleConfirmed;
  return `${estimated ? '推测 ' : ''}${span(0)} × ${span(1)} m · ${(contour.areaRaw * scale * scale).toFixed(2)} m²`;
}

export function cadAdoption(canvas: StudyCanvas | undefined, result: CadPreviewResult | undefined,
  selected: string[], names: Record<string, string>, pageChanged: boolean) {
  const chosen = result?.contours.filter(c => selected.includes(c.id)) ?? [];
  const kept = new Set(chosen.map(c => c.existingZoneId).filter(Boolean));
  const removed = canvas?.zones.filter(z => !kept.has(z.id)).length ?? 0;
  const losesCalibration = pageChanged && !!canvas?.calibration;
  return {
    added: chosen.length - kept.size, retained: kept.size, removed, losesCalibration,
    needsConfirmation: !!removed || losesCalibration,
    selected_ids: chosen.map(c => c.id),
    name_overrides: Object.fromEntries(chosen.map(c => [c.id, names[c.id]?.trim() || c.name])),
  };
}

export function authoringZones(zones: WorkbenchZone[], edits: StudyCanvas): WorkbenchZone[] {
  const byId = new Map(zones.map((z) => [z.id, z]));
  return edits.zones.map((z) => ({
    ...(byId.get(z.id) ?? {
      surface_type: 'floor' as const,
      unit: 'm2' as const,
      waste_rate: '0',
      quantity: null,
      locked: false,
      region_id: z.id,
      finish_id: 'canvas-finish-' + z.id,
    }),
    ...z,
    points: z.points ?? undefined,
  }));
}

export function startCanvas(zones: WorkbenchZone[], pointsByZone: Record<string, Point2D[]>): StudyCanvas {
  return {
    calibration: null, constraints: [],
    zones: zones.flatMap((z) => z.drawing_id && z.drawing_revision ? [{
      id: z.id, name: z.name, drawing_id: z.drawing_id, drawing_revision: z.drawing_revision,
      page: z.page ?? 1, points: pointsByZone[z.id] ?? z.points ?? null,
    }] : []),
  };
}

export function crateShare(total: number, area: number | null | undefined, packSize: number | null | undefined,
                           waste: number) {
  const boxes = area != null && packSize ? ceilPacks(area * (1 + waste), packSize) : 0;
  const dots = total > 0 && boxes > 0 ? Math.max(1, Math.round(boxes * 24 / Math.max(total, boxes))) : 0;
  return { boxes, dots };
}

export function scaleFromCalibration(calibration: Calibration): number {
  const [a, b] = calibration.points;
  return Number(calibration.length_m) / Math.hypot(b[0] - a[0], b[1] - a[1]);
}

export function updateCanvas(draft: Changes, canvas: StudyCanvas, previous: StudyCanvas,
                             scaleForZone: (zone: CanvasZone) => string | number | null,
                             assignments: Changes['assignments'], selected: string): Changes {
  const measurements: Changes['measurements'] = {};
  const byId = new Map(previous.zones.map((z) => [z.id, z]));
  const calibrationOnPage = (value: StudyCanvas, zone: CanvasZone) => {
    const calibration = value.calibration;
    return calibration?.drawing_id === zone.drawing_id && calibration.page === zone.page ? calibration : null;
  };
  const nextAssignments: Changes['assignments'] = {};
  for (const z of canvas.zones) {
    nextAssignments[z.id] = assignments[z.id];
    const old = byId.get(z.id);
    if (old && sameChanges(old.points, z.points) && sameChanges(calibrationOnPage(previous, z), calibrationOnPage(canvas, z))) {
      measurements[z.id] = draft.measurements[z.id];
      continue;
    }
    const scale = scaleForZone(z);
    const quantity = z.points?.length && scale ? spatialPolygonArea(z.points, scale) : null;
    measurements[z.id] = { quantity, confirmed: quantity !== null, note: quantity === null ? '待校准或确认边界' : '按底图比例与分区边界计算' };
  }
  return { ...draft, canvas, measurements, assignments: nextAssignments,
    selected_zone: selected in nextAssignments ? selected : canvas.zones[0]?.id ?? '' };
}

export function canPromote(zones: WorkbenchZone[]) {
  // startCanvas cannot represent unbound rows. Never drop them on first edit.
  return zones.length > 0 && zones.length <= 100 &&
    zones.every(z => z.drawing_id && z.drawing_revision && (!z.points || z.points.length <= 501));
}

export function editRooms(canvas: StudyCanvas, changes: Record<string, Point2D[]>,
  constraints = canvas.constraints ?? []): StudyCanvas {
  return { ...canvas, constraints, zones: canvas.zones.map(z =>
    Object.hasOwn(changes, z.id) ? { ...z, points: changes[z.id] } : z) };
}

export function editRoom(canvas: StudyCanvas, id: string, points: Point2D[]): StudyCanvas {
  return editRooms(canvas, { [id]: points });
}

// Guest receives JSON (including restored sessions), not trusted TS values.
export function validateCanvasConstraints(canvas: StudyCanvas, scales: Record<string, number>) {
  const constraints = canvas.constraints === undefined ? [] : canvas.constraints;
  if (!Array.isArray(constraints) || constraints.length > 2000) throw new Error('约束列表无效。');
  if (!constraints.length) return;
  const ids = new Set<string>();
  const rows = new Map(canvas.zones.map(z => [z.id, z]));
  const rings = Object.fromEntries(canvas.zones.flatMap(z => z.points ? [[z.id, z.points]] : []));
  const validRef = (id: string, i: number) => Number.isInteger(i) && i >= 0 && i < (rows.get(id)?.points?.length ?? 0) - 1;
  for (const c of constraints) {
    if (!c || typeof c.id !== 'string' || !c.id || c.id.length > 200 || ids.has(c.id) || typeof c.active !== 'boolean') {
      throw new Error('约束编号或状态无效。');
    }
    ids.add(c.id);
    let valid = false;
    if (c.kind === 'edge_length') {
      valid = validRef(c.zoneId, c.edgeIndex) && Number.isFinite(c.lengthM) && c.lengthM > 0;
    } else if (c.kind === 'orthogonal') {
      valid = validRef(c.zoneId, c.vertexIndex ?? 0);
    } else if (['shared_edge', 'parallel', 'collinear', 'equal_length'].includes(c.kind) && c.a && c.b) {
      const a = rows.get(c.a.zoneId), b = rows.get(c.b.zoneId);
      valid = validRef(c.a.zoneId, c.a.edgeIndex) && validRef(c.b.zoneId, c.b.edgeIndex) &&
        (a !== b || c.a.edgeIndex !== c.b.edgeIndex) && a?.drawing_id === b?.drawing_id &&
        a?.drawing_revision === b?.drawing_revision && a?.page === b?.page &&
        (c.kind !== 'shared_edge' || (['coincident', 'offset'].includes(c.mode) && Number.isFinite(c.offsetM ?? 0)));
    }
    if (!valid || !satisfied(c, rings, scales)) throw new Error('请检查约束引用、锁定尺寸和关联边。');
  }
}

type GeometryState = Changes & { canvas: StudyCanvas };
type GeometryStep = { before: GeometryState; after: GeometryState };

// Immutable draft snapshots are shared. Replay only geometry, its measurements
// and dependencies of restored rooms, preserving later material/budget edits.
export function geometryHistory(limit = 40) {
  const past: GeometryStep[] = [], future: GeometryStep[] = [];
  return {
    clear() { past.length = future.length = 0; },
    get hasRedo() { return future.length > 0; },
    record(before: GeometryState, after: GeometryState) {
      if (sameChanges(before.canvas, after.canvas) &&
          sameChanges(before.spatial_config?.splices, after.spatial_config?.splices)) return;
      past.push({ before, after });
      if (past.length > limit) past.shift();
      future.length = 0;
    },
    step(current: Changes, redo = false): GeometryState | null {
      const from = redo ? future : past, to = redo ? past : future;
      const entry = from.pop();
      if (!entry) return null;
      to.push(entry);
      const target = redo ? entry.after : entry.before;
      const origin = redo ? entry.before : entry.after;
      const existing = new Map(current.canvas?.zones.map(z => [z.id, z]));
      const prior = new Map(origin.canvas.zones.map(z => [z.id, z]));
      const canvas = { ...target.canvas, zones: target.canvas.zones.map(z => {
        const live = existing.get(z.id);
        return live && prior.get(z.id)?.name === z.name ? { ...z, name: live.name } : z;
      }) };
      const restore = <T,>(now: Record<string, T>, then: Record<string, T>) =>
        Object.fromEntries(canvas.zones.flatMap(({ id }) =>
          id in now || id in then ? [[id, now[id] ?? then[id]]] : [])) as Record<string, T>;
      const assignments = restore(current.assignments, target.assignments);
      const cfg = current.spatial_config;
      let spatial_config = cfg;
      if (cfg && target.spatial_config) {
        const saved = target.spatial_config;
        const splices = restore(cfg.splices, saved.splices);
        for (const [id, splice] of Object.entries(splices)) {
          const ratio = saved.splices[id]?.ratio;
          if (ratio != null && ratio !== origin.spatial_config?.splices[id]?.ratio) splices[id] = { ...splice, ratio };
        }
        spatial_config = { ...cfg, splices, walls: restore(cfg.walls, saved.walls), ceilings: restore(cfg.ceilings, saved.ceilings) };
      }
      return { ...current, canvas, measurements: target.measurements, assignments, spatial_config,
        selected_zone: target.selected_zone in assignments ? target.selected_zone : canvas.zones[0]?.id ?? '' };
    },
  };
}
