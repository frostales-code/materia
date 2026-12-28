import type { Point2D } from '../fastCalc';

export type AnchorMode = 'start' | 'center' | 'end';
export type EdgeRef = { zoneId: string; edgeIndex: number };

export function parseDimensionInput(input: string, currentLengthM?: number) {
  const match = /^([+-]?)(\d+(?:\.\d*)?|\.\d+)\s*(mm|cm|m)?$/i.exec(input.trim());
  if (!match) throw new Error('请输入尺寸，如 4.5m、450cm、4500mm 或 +250mm。');
  const magnitude = Number(match[2]);
  const unit = match[3]?.toLowerCase() ?? (magnitude >= 100 ? 'mm' : 'm');
  const valueM = (match[1] === '-' ? -magnitude : magnitude) / (unit === 'mm' ? 1000 : unit === 'cm' ? 100 : 1);
  const relative = !!match[1];
  const lengthM = relative && currentLengthM !== undefined ? currentLengthM + valueM : valueM;
  if (!Number.isFinite(lengthM) || !valueM || ((!relative || currentLengthM !== undefined) && lengthM <= 0)) {
    throw new Error('尺寸必须有效，位移不能为零，结果边长必须大于零。');
  }
  return { relative, valueM, lengthM };
}

export const sub = (a: Point2D, b: Point2D): Point2D => [a[0] - b[0], a[1] - b[1]];
export const along = (a: Point2D, u: Point2D, t: number): Point2D => [a[0] + u[0] * t, a[1] + u[1] * t];
export const dot = (a: Point2D, b: Point2D) => a[0] * b[0] + a[1] * b[1];
export const cross = (a: Point2D, b: Point2D) => a[0] * b[1] - a[1] * b[0];
export const norm = (a: Point2D) => Math.hypot(a[0], a[1]);
export const unitVector = (v: Point2D): Point2D => {
  const length = norm(v);
  if (!length) throw new Error('边长不能为零。');
  return [v[0] / length, v[1] / length];
};

export function winding(points: Point2D[]) {
  let twice = 0;
  for (let i = 1; i < points.length - 1; i++) {
    twice += cross(sub(points[i], points[0]), sub(points[i + 1], points[0]));
  }
  return Math.sign(twice);
}

export function edgeFrame(points: Point2D[], index: number) {
  const a = points[index], b = points[index + 1];
  const u = unitVector(sub(b, a));
  const normal: Point2D = [u[1] * winding(points), -u[0] * winding(points)];
  return { a, b, u, normal, mid: along(a, sub(b, a), .5), length: norm(sub(b, a)) };
}

export function moveVertex(points: Point2D[], index: number, point: Point2D) {
  const next = points.slice();
  next[index % (points.length - 1)] = point;
  next[next.length - 1] = next[0];
  return next;
}

// Intersect the replacement wall with the *lines* of its neighbours so
// mitres survive both skew and right-angle pushes.
export function placeEdge(points: Point2D[], index: number, origin: Point2D, direction: Point2D) {
  const n = points.length - 1;
  const corner = (p: Point2D, other: Point2D) => {
    const d = sub(other, p), det = cross(d, direction);
    if (Math.abs(det) <= 1e-10 * norm(d)) {
      if (Math.abs(cross(sub(p, origin), direction)) < 1e-9) return p;
      throw new Error('相邻边平行，无法确定墙角。');
    }
    return along(p, d, cross(sub(origin, p), direction) / det);
  };
  const a = corner(points[index], points[(index + n - 1) % n]);
  const b = corner(points[index + 1], points[(index + 2) % n]);
  return moveVertex(moveVertex(points, index, a), index + 1, b);
}

export function driveEdgeOffset(points: Point2D[], index: number, offsetM: number, scaleFactor = 1) {
  if (!(scaleFactor > 0) || !Number.isFinite(offsetM)) throw new Error('请检查位移与图纸比例。');
  const { a, u, normal } = edgeFrame(points, index);
  return placeEdge(points, index, along(a, normal, offsetM / scaleFactor), u);
}

export function driveEdgeLength(points: Point2D[], index: number, lengthM: number,
  scaleFactor = 1, anchor: AnchorMode = 'start') {
  if (!(scaleFactor > 0 && lengthM > 0 && Number.isFinite(lengthM))) throw new Error('请输入正边长并确认比例。');
  const { a, b, length, u } = edgeFrame(points, index);
  const delta = lengthM / scaleFactor - length;
  const fraction = anchor === 'start' ? 0 : anchor === 'center' ? .5 : 1;
  const n = points.length - 1;
  let next = points;
  function shift(vertex: number, adjacent: number, p: Point2D, distance: number) {
    if (!distance) return;
    next = moveVertex(next, vertex, along(p, u, distance));
    const side = sub(points[adjacent], p);
    if (n >= 4 && Math.abs(dot(side, u)) <= 1e-9 * norm(side)) {
      next = moveVertex(next, adjacent, along(points[adjacent], u, distance));
    }
  }
  shift(index, (index + n - 1) % n, a, -fraction * delta);
  shift(index + 1, (index + 2) % n, b, (1 - fraction) * delta);
  return next;
}
