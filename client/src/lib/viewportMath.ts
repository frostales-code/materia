import type { Point2D } from '../fastCalc';

export const MIN_ZOOM = 0.25;
export const MAX_ZOOM = 12;

export type Viewport = { scale: number; pan: Point2D };
export const fitViewport = (): Viewport => ({ scale: 1, pan: [0, 0] });

export function normalizeWheelDelta(deltaY: number, deltaMode: number, ctrlKey: boolean) {
  const pixels = deltaY * (deltaMode === 1 ? 16 : deltaMode === 2 ? 800 : 1);
  // Pinch gestures arrive as small Ctrl+wheel deltas. Bound individual device jumps.
  return Math.max(-240, Math.min(240, pixels * (ctrlKey ? 5 : 1)));
}

export function computeViewBox(width: number, height: number, scale: number, pan: Point2D) {
  return [width * (1 - 1 / scale) / 2 - pan[0], height * (1 - 1 / scale) / 2 - pan[1],
    width / scale, height / scale];
}

// q is already in the outer SVG display coordinates, after rotation and any Y flip.
// Keep scale * (q - center + pan) constant on each axis.
export function computePointerZoom(scale: number, pan: Point2D, width: number, height: number,
  q: Point2D, nextScale: number): Viewport {
  const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, nextScale));
  const delta = scale / next - 1;
  return { scale: next, pan: [
    pan[0] + (q[0] - width / 2 + pan[0]) * delta,
    pan[1] + (q[1] - height / 2 + pan[1]) * delta,
  ] };
}
