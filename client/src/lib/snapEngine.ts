import type { Point2D } from '../fastCalc';
import { along, cross, dot, norm, sub, type EdgeRef } from './edgeDrive';
import { snapPointToGrid } from './gridEngine';

export type SnapSettings = {
  enabled: boolean; endpoint: boolean; midpoint: boolean; perpendicular: boolean;
  intersection: boolean; alignment: boolean; polarMode: 'off' | 'ortho' | 'polar45';
};
export const DEFAULT_SNAP: SnapSettings = {
  enabled: true, endpoint: true, midpoint: true, perpendicular: true,
  intersection: true, alignment: true, polarMode: 'off',
};
type Guide = { from: Point2D; to: Point2D; kind: 'axis' | 'extension' | 'perp' };
export type SnapResolution = {
  point: Point2D;
  kind: 'endpoint' | 'midpoint' | 'intersection' | 'perpendicular' | 'alignment' | 'grid' | 'ortho' | 'polar45' | 'none';
  label: string; guides: Guide[]; targetPoint?: Point2D;
  referenceZoneId?: string; referenceEdgeIndex?: number;
};
type Target = EdgeRef & { p: Point2D };
type Line = Target & { u: Point2D; length: number };
export type SnapIndex = {
  vertices: Target[]; midpoints: Target[]; lines: Line[];
  perpendiculars: Line[]; pushSpan?: number;
};

// Freeze the references for a gesture. Never chase the preview of the moving wall.
export function buildSnapIndex(zones: Record<string, Point2D[]>, zoneId?: string, moving: number[] = []): SnapIndex {
  const vertices: Target[] = [], midpoints: Target[] = [], lines: Line[] = [], perpendiculars: Line[] = [];
  const own = zoneId && zones[zoneId];
  const pushSpan = own && moving.length === 2 ? norm(sub(own[moving[1]], own[moving[0]])) / 2 : undefined;
  for (const id of Object.keys(zones).sort()) {
    const ring = zones[id], n = ring.length - 1;
    for (let i = 0; i < n; i++) {
      const p = ring[i], d = sub(ring[i + 1], p), length = norm(d);
      if (!length || (id === zoneId && moving.includes(i))) continue;
      const target = { p, zoneId: id, edgeIndex: i };
      vertices.push(target);
      if (id === zoneId && moving.includes((i + 1) % n)) continue;
      midpoints.push({ ...target, p: along(p, d, .5) });
      const u: Point2D = [d[0] / length, d[1] / length];
      lines.push({ ...target, u, length });
      if (id === zoneId && moving.length === 1) {
        // The movable corner can form a right angle at either adjacent vertex.
        if ((i + n - 1) % n === moving[0]) perpendiculars.push({ ...target, u, length });
        if ((i + 2) % n === moving[0]) perpendiculars.push({ ...target, p: ring[i + 1], u, length });
      }
    }
  }
  return { vertices, midpoints, lines, perpendiculars, pushSpan };
}

type SnapRequest = {
  point: Point2D; index: SnapIndex; settings: SnapSettings; viewScale: number;
  anchor?: Point2D; direction?: Point2D; screenTolPx?: number; altKey?: boolean; shiftKey?: boolean;
  grid?: { snapEnabled: boolean; origin: Point2D; stepUnits: number; stepM: number };
};

export function resolveSnap({ point, index, settings, viewScale, anchor, direction, screenTolPx = 10,
  altKey, shiftKey, grid }: SnapRequest): SnapResolution {
  const free: SnapResolution = { point, kind: 'none', label: '', guides: [] };
  if (altKey) return free;
  const tol = screenTolPx / Math.max(viewScale, 1e-12);
  const mode = shiftKey ? 'ortho' : settings.polarMode;
  let axis = direction;
  if (!axis && anchor && mode !== 'off') {
    const [x, y] = sub(point, anchor);
    const angle = mode === 'ortho' ? Math.PI / 2 : Math.PI / 4;
    const theta = Math.round(Math.atan2(y, x) / angle) * angle;
    axis = [Math.cos(theta), Math.sin(theta)].map(t => Math.abs(t) < 1e-12 ? 0 : t) as Point2D;
  }
  const project = (p: Point2D) => anchor && axis ? along(anchor, axis, dot(sub(p, anchor), axis)) : p;
  const cursor = project(point);
  const distance = (p: Point2D) => Math.hypot(cursor[0] - p[0], cursor[1] - p[1]);
  const allowed = (p: Point2D) => !axis || !anchor || Math.abs(cross(sub(p, anchor), axis)) < 1e-7;
  const hit = (p: Point2D, kind: SnapResolution['kind'], label: string, ref?: Target, guides: Guide[] = []): SnapResolution =>
    ({ point: p, kind, label, guides, targetPoint: p, referenceZoneId: ref?.zoneId, referenceEdgeIndex: ref?.edgeIndex });

  if (settings.enabled) {
    const nearest = (targets: Target[], kind: 'endpoint' | 'midpoint', label: string) => {
      let best: Target | undefined, limit = tol;
      for (const t of targets) {
        // For a normal push the entire finite wall can align with a target.
        // Return the driven grip as point and the actual contact as targetPoint.
        const wall = direction && index.pushSpan;
        if (wall && Math.abs(cross(sub(t.p, cursor), direction!)) > wall + 1e-8) continue;
        const d = wall ? Math.abs(dot(sub(t.p, cursor), direction!)) : distance(t.p);
        if (d <= limit && (!best || d < limit) && (wall || allowed(t.p))) { best = t; limit = d; }
      }
      if (!best) return;
      const q = project(best.p);
      return { ...hit(q, kind, label, best), targetPoint: best.p };
    };
    const end = settings.endpoint && nearest(index.vertices, 'endpoint', '端点');
    if (end) return end;
    const mid = settings.midpoint && nearest(index.midpoints, 'midpoint', '中点');
    if (mid) return mid;

    const near: Line[] = [];
    let foot: SnapResolution | undefined, extension: SnapResolution | undefined;
    let footDist = Infinity, extDist = Infinity;
    for (const line of index.lines) {
      const v = sub(cursor, line.p);
      if (Math.abs(cross(v, line.u)) > tol) continue;
      const t = dot(v, line.u), q = along(line.p, line.u, t);
      const d = distance(q);
      if (settings.intersection) near.push(line);
      if (!allowed(q)) continue;
      if (settings.perpendicular && t >= 0 && t <= line.length && d < footDist) {
        footDist = d;
        foot = hit(q, 'perpendicular', '垂足', line, [{ from: cursor, to: q, kind: 'perp' }]);
      } else if (settings.alignment && (t < 0 || t > line.length) && d < extDist) {
        extDist = d;
        extension = hit(q, 'alignment', '对齐', line, [{ from: line.p, to: q, kind: 'extension' }]);
      }
    }
    // Intersect only lines whose infinite extensions enter the pick aperture.
    let intersection: SnapResolution | undefined, closest = Infinity;
    for (let i = 0; i < near.length; i++) {
      const a = near[i];
      for (let j = i + 1; j < near.length; j++) {
        const b = near[j], det = cross(a.u, b.u);
        if (Math.abs(det) < 1e-9) continue;
        const p = along(a.p, a.u, cross(sub(b.p, a.p), b.u) / det);
        const d = distance(p);
        if (d <= tol && d < closest && allowed(p)) {
          closest = d;
          intersection = hit(p, 'intersection', '交点', a,
            [a, b].map(l => ({ from: l.p, to: p, kind: 'extension' })));
        }
      }
    }
    if (intersection) return intersection;
    if (settings.perpendicular) {
      for (const line of index.perpendiculars) {
        const t = dot(sub(cursor, line.p), line.u);
        if (Math.abs(t) > tol || Math.abs(t) >= footDist) continue;
        const q = along(cursor, line.u, -t);
        if (!allowed(q)) continue;
        footDist = Math.abs(t);
        foot = hit(q, 'perpendicular', '垂足', line, [{ from: line.p, to: q, kind: 'perp' }]);
      }
    }
    if (foot) return foot;
    if (settings.alignment) {
      const track = (k: 0 | 1) => {
        let best: Target | undefined, limit = Infinity;
        for (const t of index.vertices) {
          const d = Math.abs(cursor[k] - t.p[k]);
          if (d > tol || d >= limit) continue;
          // An axis already fixed by a push/ortho is not a snap target.
          if (axis && Math.abs(axis[k]) < 1e-10) continue;
          best = t; limit = d;
        }
        return best;
      };
      const x = track(0), y = track(1);
      if (x || y) {
        const p: Point2D = [x?.p[0] ?? cursor[0], y?.p[1] ?? cursor[1]];
        if (axis && !allowed(p)) {
          const k = x && (!y || Math.abs(p[0] - cursor[0]) < Math.abs(p[1] - cursor[1])) ? 0 : 1;
          const q = along(cursor, axis, (p[k] - cursor[k]) / axis[k]);
          p[0] = q[0]; p[1] = q[1];
        }
        const guides: Guide[] = [];
        if (x && Math.abs(p[0] - x.p[0]) < 1e-7) guides.push({ from: x.p, to: p, kind: 'axis' });
        if (y && Math.abs(p[1] - y.p[1]) < 1e-7) guides.push({ from: y.p, to: p, kind: 'axis' });
        if (distance(p) <= tol && (guides.length === 2 || distance(p) < extDist)) {
          return hit(p, 'alignment', '对齐', x ?? y, guides);
        }
      }
      if (extension) return extension;
    }
  }
  if (grid?.snapEnabled && grid.stepUnits > 0) {
    const p = project(snapPointToGrid(cursor, grid.origin, grid.stepUnits));
    if (distance(p) <= tol) return hit(p, 'grid', '网格 ' + Math.round(grid.stepM * 1000) + 'mm');
  }
  if (anchor && axis && mode !== 'off' && !direction) {
    return hit(cursor, mode, mode === 'ortho' ? '正交' : '极轴 45°', undefined, [{ from: anchor, to: cursor, kind: 'axis' }]);
  }
  return { ...free, point: cursor };
}
