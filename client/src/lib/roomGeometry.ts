import type { Point2D, RoomSpliceConfig } from '../fastCalc';
import { splitRoom, validRoomRing } from '../spatialCost';

export { validRoomRing };
export const EDIT_VERTEX_LIMIT = 59;

export function passedDragThreshold(x: number, y: number, startX: number, startY: number) {
  return Math.hypot(x - startX, y - startY) >= 4;
}

export function vertexDrop(original: Point2D[], candidate: Point2D[], scale: number, cancelled = false) {
  const accepted = !cancelled && validRoomRing(candidate, scale);
  return { accepted, points: accepted ? candidate : original };
}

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

// A room has one control ring. A splice divides only its finish, never its
// perimeter, area label, or control handles.
export function projectRoom(points: Point2D[], toView: (p: Point2D) => Point2D,
                            splice?: Pick<RoomSpliceConfig, 'enabled' | 'axis' | 'ratio'>) {
  const split = splice?.enabled ? splitRoom(points, splice.axis, splice.ratio) : null;
  const view = points.map(toView);
  const serialize = (pts: Point2D[]) => pts.map(p => p.join(',')).join(' ');
  const perimeter = serialize(view);
  const seamPath = split?.seams.map(([a, b]) => 'M' + toView(a).join(',') + 'L' + toView(b).join(',')).join(' ') ?? '';
  const seam = split?.seam;
  const handle = seam ? toView([(seam[0][0] + seam[1][0]) / 2, (seam[0][1] + seam[1][1]) / 2]) : null;
  return { view, perimeter, split, seamPath, handle, anchor: labelAnchor(view),
    primary: split ? serialize(split.primary.map(toView)) : perimeter,
    secondary: split ? serialize(split.secondary.map(toView)) : '' };
}
