import type { Point2D } from '../fastCalc';

export const GRID_STEPS = [0.05, 0.1, 0.2, 0.3, 0.5, 1] as const;
export type GridSettings = {
  visible: boolean;
  snapEnabled: boolean;
  stepM: number;
  majorEvery: number;
  originMode: 'room' | 'drawing' | 'custom';
  customOrigin?: Point2D;
};

export const DEFAULT_GRID: GridSettings = {
  visible: false, snapEnabled: false, stepM: .1, majorEvery: 5, originMode: 'room',
};

export function resolveGridOrigin(settings: GridSettings, points: readonly Point2D[],
  bounds?: { x_min: number; y_min: number }): Point2D {
  if (settings.originMode === 'custom' && settings.customOrigin) return [...settings.customOrigin];
  if (settings.originMode === 'room' && points.length) {
    return [Math.min(...points.map(p => p[0])), Math.min(...points.map(p => p[1]))];
  }
  return [bounds?.x_min ?? 0, bounds?.y_min ?? 0];
}

export function snapDeltaToGrid(delta: number, stepUnits: number): number {
  return stepUnits > 0 && Number.isFinite(stepUnits) ? Math.round(delta / stepUnits) * stepUnits || 0 : delta;
}

export function snapPointToGrid([x, y]: Point2D, [ox, oy]: Point2D, stepUnits: number): Point2D {
  return [ox + snapDeltaToGrid(x - ox, stepUnits), oy + snapDeltaToGrid(y - oy, stepUnits)];
}

// The view may include a quarter turn or Y reflection. SVG can also apply the
// outer zoom/rotation to both the pattern and the plan in one transform.
export function computeGridOverlayMetrics(settings: GridSettings, origin: Point2D, scaleFactor: number,
  toView: (p: Point2D) => Point2D) {
  const phase = toView(origin);
  const stepUnits = scaleFactor > 0 ? settings.stepM / scaleFactor : 0;
  const a = toView([0, 0]), b = toView([stepUnits, 0]);
  const minor = Math.hypot(b[0] - a[0], b[1] - a[1]);
  return { phase, minor, major: minor * settings.majorEvery, stepUnits };
}
