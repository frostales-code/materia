import type { Point2D } from '../fastCalc';
import { validRoomRing } from './roomGeometry';
import { along, cross, dot, driveEdgeLength, edgeFrame, moveVertex, norm, placeEdge,
  sub, unitVector, winding, type EdgeRef } from './edgeDrive';

type Pair = { a: EdgeRef; b: EdgeRef };
export type CanvasConstraint = { id: string; active: boolean } & (
  | ({ kind: 'edge_length'; lengthM: number } & EdgeRef)
  | { kind: 'orthogonal'; zoneId: string; vertexIndex?: number }
  | ({ kind: 'shared_edge'; mode: 'coincident' | 'offset'; offsetM?: number } & Pair)
  | ({ kind: 'collinear' | 'equal_length' | 'parallel' } & Pair)
);
type Link = CanvasConstraint & Pair;
type Zones = Record<string, Point2D[]>;
type Scales = Record<string, number>;
type Input = {
  baseZonesById: Zones; editedZoneId: string; editedPoints: Point2D[];
  editKind: 'vertex' | 'edge_offset' | 'edge_length'; editedIndices: number[];
  constraints: CanvasConstraint[]; scaleByZone: Scales; autoSharedWallCascade: boolean;
  detected?: Link[];
};
export type Conflict = { constraintId: string; kind: CanvasConstraint['kind'] | 'geometry'; message: string };
export type SolveResult = {
  ok: boolean; zonesById: Zones; movedZoneIds: string[]; appliedConstraintIds: string[]; conflicts: Conflict[];
};
const eps = 1e-7;
const length = (p: Point2D[], i: number) => norm(sub(p[i + 1], p[i]));
const frame = (zones: Zones, ref: EdgeRef) => edgeFrame(zones[ref.zoneId], ref.edgeIndex);
const pairKey = ({ a, b }: Pair) => JSON.stringify([a, b].map(r => [r.zoneId, r.edgeIndex]).sort());
export const involves = (c: CanvasConstraint, id: string) =>
  'a' in c ? c.a.zoneId === id || c.b.zoneId === id : c.zoneId === id;

function overlap(a: ReturnType<typeof edgeFrame>, b: ReturnType<typeof edgeFrame>) {
  const s = dot(sub(b.a, a.a), a.u), t = dot(sub(b.b, a.a), a.u);
  return Math.min(a.length, Math.max(s, t)) - Math.max(0, Math.min(s, t));
}

// A pair of opposite finish faces can bound a real wall. Preserve its
// thickness, measured along A's outward normal. Never bridge a point contact.
export function detectSharedWallDependencies(zones: Zones, scales: Scales = {}, maxThicknessM = .2): Link[] {
  const walls = [];
  for (const zoneId of Object.keys(zones).sort()) {
    const points = zones[zoneId], scale = scales[zoneId] ?? 1;
    for (let i = 0; i < points.length - 1; i++) {
      if (!length(points, i)) continue;
      const f = edgeFrame(points, i);
      walls.push({ ...f, ref: { zoneId, edgeIndex: i }, scale,
        left: Math.min(f.a[0], f.b[0]), right: Math.max(f.a[0], f.b[0]) });
    }
  }
  walls.sort((a, b) => a.left - b.left);
  const links: Link[] = [];
  for (let i = 0; i < walls.length; i++) {
    const a = walls[i], max = a.scale > 0 ? maxThicknessM / a.scale : 0;
    for (let j = i + 1; j < walls.length; j++) {
      const b = walls[j];
      if (b.left > a.right + max + eps) break;
      if (a.ref.zoneId === b.ref.zoneId || Math.abs(cross(a.u, b.u)) > 1e-9 ||
          dot(a.normal, b.normal) >= 0 || a.scale !== b.scale) continue;
      const gap = dot(sub(b.a, a.a), a.normal);
      if (gap < -eps || gap > max + eps || overlap(a, b) <= eps) continue;
      const pair = { a: a.ref, b: b.ref };
      links.push({ ...pair, id: 'auto:' + pairKey(pair), active: true, kind: 'shared_edge',
        ...(gap > eps ? { mode: 'offset', offsetM: gap * a.scale } : { mode: 'coincident' }) });
    }
  }
  return links;
}

function corners(points: Point2D[], index?: number) {
  return index === undefined ? Array.from({ length: points.length - 1 }, (_, i) => i) : [index];
}

function cornerVectors(points: Point2D[], i: number) {
  const prev = (i + points.length - 2) % (points.length - 1);
  return [unitVector(sub(points[prev], points[i])), unitVector(sub(points[i + 1], points[i]))];
}

export function satisfied(c: CanvasConstraint, zones: Zones, scales: Scales): boolean {
  if (!c.active) return true;
  if (c.kind === 'orthogonal') {
    const p = zones[c.zoneId];
    return corners(p, c.vertexIndex).every(i => {
      const [u, v] = cornerVectors(p, i);
      return Math.abs(dot(u, v)) <= eps;
    });
  }
  if (c.kind === 'edge_length') {
    return Math.abs(length(zones[c.zoneId], c.edgeIndex) * scales[c.zoneId] - c.lengthM) <= eps;
  }
  const a = frame(zones, c.a), b = frame(zones, c.b);
  if (c.kind === 'equal_length') return Math.abs(a.length * (scales[c.a.zoneId] || 1) - b.length * (scales[c.b.zoneId] || 1)) <= eps;
  if (Math.abs(cross(a.u, b.u)) > eps) return false;
  if (c.kind === 'parallel') return true;
  const offset = c.kind === 'shared_edge' && c.mode === 'offset' && c.offsetM ? c.offsetM / scales[c.a.zoneId] : 0;
  return Math.abs(dot(sub(b.a, a.a), a.normal) - offset) <= eps &&
    (c.kind !== 'shared_edge' || overlap(a, b) > eps);
}

const differs = (a: Point2D, b: Point2D) => norm(sub(a, b)) > 1e-9;
const errorText: Record<CanvasConstraint['kind'], string> = {
  edge_length: '边长已锁定，请先解锁或调整相邻边。', orthogonal: '无法同时保持直角与当前尺寸。',
  shared_edge: '共享墙无法保持重合或原有间距。', collinear: '无法保持共线。',
  parallel: '无法同时保持平行。', equal_length: '等长约束与当前尺寸冲突。',
};

export function solveGeometryConstraints(input: Input): SolveResult {
  const { baseZonesById: base, editedZoneId: root, editedPoints, scaleByZone: scales } = input;
  const zones = { ...base, [root]: editedPoints };
  const applied = new Set<string>();
  const fail = (constraint?: CanvasConstraint, message?: string): SolveResult => ({
    ok: false, zonesById: base, movedZoneIds: [], appliedConstraintIds: [],
    conflicts: [{ constraintId: constraint?.id ?? root, kind: constraint?.kind ?? 'geometry',
      message: message ?? (constraint ? errorText[constraint.kind] : '分区边界无效，已恢复原图形。') }],
  });
  if (!base[root] || editedPoints.length !== base[root].length || editedPoints.length < 4 ||
      editedPoints.some(p => !p.every(Number.isFinite)) ||
      editedPoints[0][0] !== editedPoints.at(-1)![0] || editedPoints[0][1] !== editedPoints.at(-1)![1]) return fail();
  const constraints = input.constraints.filter(c => c.active);
  if (input.autoSharedWallCascade) {
    const explicit = new Set(input.constraints.flatMap(c => c.kind === 'shared_edge' ? [pairKey(c)] : []));
    for (const link of input.detected ?? detectSharedWallDependencies(base, scales)) {
      if (!explicit.has(pairKey(link))) constraints.push(link);
    }
  }
  const links = constraints.filter((c): c is Link => 'a' in c);
  const local = constraints.filter(c => 'zoneId' in c).sort((a,b) => Number(a.kind === 'edge_length') - Number(b.kind === 'edge_length'));
  const pinned = new Set(input.editedIndices);
  const rank = new Map([[root, 0]]);
  const isPin = (id: string, i: number) => id === root && pinned.has(i % (base[id].length - 1));
  const changed = (id: string, i: number) => differs(zones[id][i], base[id][i]);
  const visited = new Set<string>();
  let current: CanvasConstraint | undefined;
  function accept(id: string, points: Point2D[]) {
    if (id === root && [...pinned].some(i => differs(points[i], editedPoints[i]))) return false;
    zones[id] = points;
    return true;
  }
  // Preserve the base directions of right-angle sides. This also works for a
  // rotated rectangle, with no assumption about world X/Y or ring winding.
  function square(id: string, vertexIndex?: number) {
    const p = base[id], n = p.length - 1;
    for (const i of corners(p, vertexIndex)) {
      const prev = (i + n - 1) % n, next = (i + 1) % n;
      const [u, v] = cornerVectors(p, i);
      const dirs: Point2D[] = [u, Math.abs(dot(u, v)) < eps ? v : [-u[1], u[0]]];
      for (const [k, j] of [prev, next].entries()) {
        const moveI = isPin(id, j) || (!isPin(id, i) && changed(id, j) && !changed(id, i));
        const from = zones[id][moveI ? j : i], to = moveI ? i : j;
        const dest = along(from, dirs[k], dot(sub(zones[id][to], from), dirs[k]));
        if (differs(dest, zones[id][to]) && !isPin(id, to)) zones[id] = moveVertex(zones[id], to, dest);
      }
    }
  }
  function resize(id: string, i: number, meters: number) {
    const n = zones[id].length - 1, j = (i + 1) % n;
    if (isPin(id, i) && isPin(id, j)) return false;
    const keepEnd = isPin(id, j) || (!isPin(id, i) && changed(id, j) && !changed(id, i));
    const candidate = driveEdgeLength(zones[id], i, meters, scales[id] || 1, keepEnd ? 'end' : 'start');
    if (accept(id, candidate)) return true;
    // A pinned opposite corner may prevent translating a whole side.
    const free = keepEnd ? i : j;
    return accept(id, moveVertex(zones[id], free, candidate[free]));
  }

  function priority(ref: EdgeRef, kind: Link['kind']) {
    const r = rank.get(ref.zoneId);
    if (r === undefined) return Infinity;
    const a = frame(zones, ref), b = frame(base, ref);
    const rotated = Math.abs(cross(a.u, b.u)) > eps;
    const driven = kind === 'equal_length' ? Math.abs(a.length - b.length) > eps :
      rotated || (kind !== 'parallel' && Math.abs(dot(sub(a.a, b.a), b.normal)) > eps);
    return r + (driven ? 0 : .5);
  }
  try {
    for (let pass = 0; pass < 16; pass++) {
      for (const c of local) {
        if (!rank.has(c.zoneId)) continue;
        current = c;
        applied.add(c.id);
        if (satisfied(c, zones, scales)) continue;
        if (c.kind === 'orthogonal') square(c.zoneId, c.vertexIndex);
        else if (!(scales[c.zoneId] > 0) ||
            (input.editKind === 'edge_length' && c.zoneId === root && c.edgeIndex === input.editedIndices[0]) ||
            !resize(c.zoneId, c.edgeIndex, c.lengthM)) return fail(c);
      }
      for (const c of links) {
        if (!rank.has(c.a.zoneId) && !rank.has(c.b.zoneId)) continue;
        current = c;
        applied.add(c.id);
        if (satisfied(c, zones, scales)) continue;
        const reverse = priority(c.b, c.kind) < priority(c.a, c.kind);
        const [src, dst] = reverse ? [c.b, c.a] : [c.a, c.b];
        const a = frame(zones, src), b = frame(zones, dst);
        const id = dst.zoneId, i = dst.edgeIndex;
        if (!rank.has(id)) rank.set(id, rank.get(src.zoneId)! + 1);
        if (c.kind === 'equal_length') {
          if (!resize(id, i, a.length * (scales[src.zoneId] || 1))) return fail(c);
        } else {
          // Offset is signed from the outward normal of A, including when
          // B is the driver or both polygons have the same edge direction.
          const gap = c.kind === 'shared_edge' && c.mode === 'offset' && c.offsetM ? c.offsetM / scales[c.a.zoneId] : 0;
          const sign = reverse ? (dot(a.normal, b.normal) < 0 ? 1 : -1) : 1;
          const origin = c.kind === 'parallel' ? b.mid : along(a.a, a.normal, sign * gap);
          if (!accept(id, placeEdge(zones[id], i, origin, a.u))) return fail(c);
        }
      }
      const unsatisfied = constraints.find(c =>
        ('a' in c ? rank.has(c.a.zoneId) || rank.has(c.b.zoneId) : rank.has(c.zoneId)) && !satisfied(c, zones, scales));
      if (!unsatisfied) {
        const movedZoneIds = [...rank.keys()].filter(id => zones[id].some((_, i) => changed(id, i)));
        for (const id of movedZoneIds) {
          if (!validRoomRing(zones[id], scales[id]) || winding(zones[id]) !== winding(base[id])) return fail();
        }
        return { ok: true, zonesById: zones, movedZoneIds, appliedConstraintIds: [...applied], conflicts: [] };
      }
      current = unsatisfied;
      const state = JSON.stringify([...rank.keys()].map(id => [id, zones[id]]));
      if (visited.has(state)) return fail(current);
      visited.add(state);
    }
    return fail(current);
  } catch {
    return fail(current);
  }
}
