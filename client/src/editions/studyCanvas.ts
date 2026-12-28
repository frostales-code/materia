import type { PageBounds } from '@/DrawingSurface';
import { ceilPacks, type Point2D } from '@/fastCalc';
import { spatialPolygonArea } from '@/spatialCost';
import type { WorkbenchZone } from '@/workbenchTypes';
import { sameChanges } from '@/pocChanges';
import type { Changes } from './useAuroraEngine';

export type PlanPage = { drawing_id: string; drawing_revision: number; page: number };
export type CanvasZone = PlanPage & { id: string; name: string; points: Point2D[] | null };
export type Calibration = Pick<PlanPage, 'drawing_id' | 'page'> & { points: [Point2D, Point2D]; length_m: string };
export type StudyCanvas = { zones: CanvasZone[]; calibration: Calibration | null };
export type CadCleanupReport = {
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
};
export type CadPreviewContour = {
  id: string;
  name: string;
  layer: string;
  sourceKind: string;
  vertexCount: number;
  centroid: Point2D;
  areaRaw: number;
  areaM2: number | null;
  points: Point2D[];
};
export type CadPreviewResult = {
  contours: CadPreviewContour[];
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
};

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
    calibration: null,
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
