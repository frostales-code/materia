import type { Point2D } from '@/fastCalc';
import type { CanvasConstraint } from '@/lib/constraintSolver';
import { DecimalValue } from '../spatialCost.ts';
import type { Opening, Spatial3D, WallRun } from './types';

export type WallSlice = {
  /** Horizontal start/end along wall centerline in metres [0, wallLengthM] */
  x0: number;
  x1: number;
  /** Vertical start/end in metres [0, wallHeightM] */
  y0: number;
  y1: number;
};

export type WallCutoutResult = {
  solids: WallSlice[];
  frames: {
    id: string;
    kind: 'door' | 'window';
    x0: number;
    x1: number;
    y0: number;
    y1: number;
    status: Opening['status'];
  }[];
};

/**
 * Deterministic rectangular wall slicing around door & window openings (no heavy CSG needed).
 * Returns exact non-overlapping solid wall boxes + door/window opening frames.
 */
export function sliceWallAroundOpenings(
  wallLengthM: number,
  wallHeightM: number,
  openings: readonly Opening[],
): WallCutoutResult {
  if (wallLengthM <= 1e-4 || wallHeightM <= 1e-4) return { solids: [], frames: [] };

  const active = openings
    .filter(op => op.status !== 'rejected')
    .map(op => {
      const x0 = Math.max(0.01, Number(op.offsetM));
      const x1 = Math.min(wallLengthM - 0.01, x0 + Number(op.widthM));
      const y0 = Math.max(0, Number(op.sillM));
      const y1 = Math.min(wallHeightM - 0.02, Number(op.headM));
      return { op, x0, x1, y0, y1 };
    })
    .filter(item => item.x1 - item.x0 > 0.05 && item.y1 - item.y0 > 0.05)
    .sort((a, b) => a.x0 - b.x0);

  // Merge/skip overlapping openings defensively
  const clean: typeof active = [];
  let cursor = 0;
  for (const item of active) {
    if (item.x0 < cursor - 1e-4) continue;
    clean.push(item);
    cursor = item.x1;
  }

  const solids: WallSlice[] = [];
  const frames: WallCutoutResult['frames'] = [];
  let xCursor = 0;

  for (const { op, x0, x1, y0, y1 } of clean) {
    // Full-height wall pier before opening
    if (x0 - xCursor > 0.01) {
      solids.push({ x0: xCursor, x1: x0, y0: 0, y1: wallHeightM });
    }
    // Sill wall below window (if y0 > 0)
    if (y0 > 0.01) {
      solids.push({ x0, x1, y0: 0, y1: y0 });
    }
    // Header lintel above door/window
    if (wallHeightM - y1 > 0.01) {
      solids.push({ x0, x1, y0: y1, y1: wallHeightM });
    }
    frames.push({ id: op.id, kind: op.kind, x0, x1, y0, y1, status: op.status });
    xCursor = x1;
  }

  if (wallLengthM - xCursor > 0.01) {
    solids.push({ x0: xCursor, x1: wallLengthM, y0: 0, y1: wallHeightM });
  }

  if (solids.length === 0 && frames.length === 0) {
    solids.push({ x0: 0, x1: wallLengthM, y0: 0, y1: wallHeightM });
  }
  return { solids, frames };
}

function orderPts(a: Point2D, b: Point2D): [Point2D, Point2D] {
  return a[0] < b[0] - 1e-6 || (Math.abs(a[0] - b[0]) <= 1e-6 && a[1] <= b[1]) ? [a, b] : [b, a];
}

function stableWallId(faces: { zoneId: string; edgeIndex: number }[]): string {
  return 'cw-' + faces.map(f => `${f.zoneId}:${f.edgeIndex}`).sort().join('__');
}

/**
 * Fast client-side shared-wall deduplication so 60fps vertex drags immediately update
 * whole-floorplan 3D walls while retaining existing Spatial3D opening bindings.
 */
export function buildClientWallTopology(
  zones: readonly { id: string; points?: readonly Point2D[] | null }[],
  scaleM: number | string | null,
  constraints: readonly CanvasConstraint[] = [],
  existingSpatial3d?: Spatial3D | null,
): { walls: WallRun[]; openings: Opening[] } {
  const rawScaleNum = scaleM != null ? Number(scaleM) : NaN;
  const scaleStr = Number.isFinite(rawScaleNum) && rawScaleNum > 0 ? String(scaleM).trim() : '0.001';
  const scaleDec = DecimalValue.from(scaleStr);
  const effScale = Number(scaleStr);
  type EdgeRec = {
    zoneId: string; edgeIndex: number; a: Point2D; b: Point2D;
    ux: number; uy: number; u0: number; u1: number; v: number; len: number; used: boolean;
  };
  const edges: EdgeRec[] = [];
  for (const z of zones) {
    const pts = z.points;
    if (!pts || pts.length < 4) continue;
    for (let i = 0; i < pts.length - 1; i++) {
      const len = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
      if (len <= 1e-6) continue;
      const [a, b] = orderPts(pts[i], pts[i + 1]);
      const ux = (b[0] - a[0]) / len;
      const uy = (b[1] - a[1]) / len;
      const u0 = a[0] * ux + a[1] * uy;
      const u1 = b[0] * ux + b[1] * uy;
      const v = -a[0] * uy + a[1] * ux;
      edges.push({ zoneId: z.id, edgeIndex: i, a, b, ux, uy, u0: Math.min(u0, u1), u1: Math.max(u0, u1), v, len, used: false });
    }
  }

  const byRef = new Map(edges.map(e => [`${e.zoneId}:${e.edgeIndex}`, e]));
  const sharedMap = new Map<string, { ref: string; offsetM: number }>();
  for (const c of constraints) {
    if (c.kind === 'shared_edge' && c.active) {
      const ka = `${c.a.zoneId}:${c.a.edgeIndex}`;
      const kb = `${c.b.zoneId}:${c.b.edgeIndex}`;
      const off = c.mode === 'offset' && c.offsetM ? c.offsetM : 0;
      sharedMap.set(ka, { ref: kb, offsetM: off });
      sharedMap.set(kb, { ref: ka, offsetM: off });
    }
  }

  // Map existing wallId by face so client-rebuilt walls preserve server wall IDs when faces match
  const prevWallIdByFace = new Map<string, string>();
  if (existingSpatial3d) {
    for (const w of existingSpatial3d.walls) {
      for (const f of w.faces) prevWallIdByFace.set(`${f.zoneId}:${f.edgeIndex}`, w.id);
    }
  }

  const maxGapSrc = 0.42 / effScale;
  const usedWallIds = new Set<string>();
  const prevWallByFaceSet = new Map<string, string>();
  if (existingSpatial3d) {
    for (const w of existingSpatial3d.walls) {
      const fSig = w.faces.map((f) => `${f.zoneId}:${f.edgeIndex}`).sort().join('__');
      prevWallByFaceSet.set(fSig, w.id);
    }
  }
  const walls: WallRun[] = [];
  const wallByFace = new Map<string, WallRun>();

  for (const e of edges) {
    if (e.used) continue;
    const key = `${e.zoneId}:${e.edgeIndex}`;
    let partner: EdgeRec | undefined;
    let thicknessM = '0.1524';
    let thicknessSource: WallRun['thicknessSource'] = 'default';

    const linked = sharedMap.get(key);
    if (linked) {
      const cand = byRef.get(linked.ref);
      if (cand && !cand.used) {
        partner = cand;
        if (linked.offsetM >= 0.05 && linked.offsetM <= 0.45) {
          thicknessM = linked.offsetM.toFixed(4).replace(/\.?0+$/, '');
          thicknessSource = 'measured';
        }
      }
    }

    if (!partner) {
      let bestGap = Infinity;
      for (const cand of edges) {
        if (cand === e || cand.used || cand.zoneId === e.zoneId) continue;
        if (Math.abs(e.ux * cand.uy - e.uy * cand.ux) > 0.025) continue;
        const overlap = Math.min(e.u1, cand.u1) - Math.max(e.u0, cand.u0);
        const minOverlapSrc = Math.min(0.25 / effScale, 0.35 * Math.min(e.len, cand.len));
        if (overlap <= Math.max(0.05 / effScale, 1e-6) || overlap < minOverlapSrc) continue;
        const gap = Math.abs(e.v - cand.v);
        if (gap <= maxGapSrc && gap < bestGap) {
          bestGap = gap;
          partner = cand;
        }
      }
      if (partner) {
        const gapM = bestGap * effScale;
        if (gapM >= 0.05 && gapM <= 0.42) {
          thicknessM = gapM.toFixed(4).replace(/\.?0+$/, '');
          thicknessSource = 'measured';
        }
      }
    }

    e.used = true;
    const participating = [e];
    let wa = e.a, wb = e.b;
    if (partner) {
      partner.used = true;
      participating.push(partner);
      const midV = (e.v + partner.v) * 0.5;
      const minU = Math.min(e.u0, partner.u0);
      const maxU = Math.max(e.u1, partner.u1);
      [wa, wb] = orderPts(
        [minU * e.ux - midV * e.uy, minU * e.uy + midV * e.ux],
        [maxU * e.ux - midV * e.uy, maxU * e.uy + midV * e.ux],
      );
    }

    const wdx = wb[0] - wa[0];
    const wdy = wb[1] - wa[1];
    const wlenSrc = Math.hypot(wdx, wdy);
    const fmtT = (n: number) => {
      const s = n.toFixed(12).replace(/\.?0+$/, '');
      return s === '' || s === '-0' ? '0' : s;
    };
    const faces = participating.map((item) => {
      let sT = 0;
      let eT = 1;
      if (wlenSrc > 1e-6) {
        const ta = ((item.a[0] - wa[0]) * wdx + (item.a[1] - wa[1]) * wdy) / (wlenSrc * wlenSrc);
        const tb = ((item.b[0] - wa[0]) * wdx + (item.b[1] - wa[1]) * wdy) / (wlenSrc * wlenSrc);
        sT = Math.max(0, Math.min(1, Math.min(ta, tb)));
        eT = Math.max(sT, Math.min(1, Math.max(ta, tb)));
      }
      return {
        zoneId: item.zoneId,
        edgeIndex: item.edgeIndex,
        startT: fmtT(sT),
        endT: fmtT(eT),
      };
    });

    const fSig = faces.map((f) => `${f.zoneId}:${f.edgeIndex}`).sort().join('__');
    let id = prevWallByFaceSet.get(fSig) ?? stableWallId(faces);
    if (usedWallIds.has(id)) id = stableWallId(faces);
    usedWallIds.add(id);

    const run: WallRun = { id, a: wa, b: wb, faces, thicknessM, thicknessSource, boundaryMode: 'clear' };
    walls.push(run);
    for (const f of faces) wallByFace.set(`${f.zoneId}:${f.edgeIndex}`, run);
  }

  // Carry over openings mapped to rebuilt wall IDs via exact source-space projection & clipping
  const wallById = new Map(walls.map((w) => [w.id, w]));
  const openings: Opening[] = [];
  const seenOps = new Set<string>();
  if (existingSpatial3d) {
    const prevWallMap = new Map(existingSpatial3d.walls.map((w) => [w.id, w]));
    for (const op of existingSpatial3d.openings) {
      if (seenOps.has(op.id)) continue;
      const oldW = prevWallMap.get(op.wallId);
      const widthM = Number(op.widthM);
      const offM = Number(op.offsetM);
      if (widthM <= 0) continue;

      const sameW = wallById.get(op.wallId);
      if (
        sameW &&
        oldW &&
        oldW.a[0] === sameW.a[0] &&
        oldW.a[1] === sameW.a[1] &&
        oldW.b[0] === sameW.b[0] &&
        oldW.b[1] === sameW.b[1]
      ) {
        const wLenM = Math.hypot(sameW.b[0] - sameW.a[0], sameW.b[1] - sameW.a[1]) * effScale;
        if (offM >= 0 && offM + widthM <= wLenM + 1e-4) {
          seenOps.add(op.id);
          openings.push({ ...op, wallId: sameW.id });
        } else if (offM < wLenM - 1e-4) {
          const ZERO_D = DecimalValue.from(0);
          const absD = (v: DecimalValue) => (v.coefficient < 0n ? new DecimalValue(-v.coefficient, v.places) : v);
          const minD = (a: DecimalValue, b: DecimalValue) => (a.lessThan(b) ? a : b);
          const maxD = (a: DecimalValue, b: DecimalValue) => (a.lessThan(b) ? b : a);
          const wdxD = DecimalValue.from(String(sameW.b[0])).subtract(DecimalValue.from(String(sameW.a[0])));
          const wdyD = DecimalValue.from(String(sameW.b[1])).subtract(DecimalValue.from(String(sameW.a[1])));
          const wLenSrcD = wdyD.coefficient === 0n
            ? absD(wdxD)
            : (wdxD.coefficient === 0n
                ? absD(wdyD)
                : DecimalValue.from(Math.hypot(sameW.b[0] - sameW.a[0], sameW.b[1] - sameW.a[1]).toFixed(12)));
          const wLenMD = wLenSrcD.multiply(scaleDec);
          const offD = DecimalValue.from(op.offsetM);
          const widD = DecimalValue.from(op.widthM);
          const clipSD = maxD(ZERO_D, offD);
          const clipED = minD(wLenMD, offD.add(widD));
          const clipWD = clipED.subtract(clipSD);
          if (DecimalValue.from('0.0001').lessThan(clipWD)) {
            seenOps.add(op.id);
            openings.push({ ...op, wallId: sameW.id, offsetM: clipSD.text(), widthM: clipWD.text() });
          }
        }
        continue;
      }

      if (!oldW) continue;
      const candidates: WallRun[] = [];
      const candSeen = new Set<string>();
      if (sameW) {
        candidates.push(sameW);
        candSeen.add(sameW.id);
      }
      for (const f of oldW.faces) {
        const cw = wallByFace.get(`${f.zoneId}:${f.edgeIndex}`);
        if (cw && !candSeen.has(cw.id)) {
          candidates.push(cw);
          candSeen.add(cw.id);
        }
      }
      if (candidates.length === 0) continue;

      const odx = oldW.b[0] - oldW.a[0];
      const ody = oldW.b[1] - oldW.a[1];
      const oLenSrc = Math.hypot(odx, ody);
      const oLenM = oLenSrc * effScale;
      if (oLenSrc <= 1e-6 || oLenM <= 1e-6) continue;
      const t0 = offM / oLenM;
      const t1 = (offM + widthM) / oLenM;
      const p0x = oldW.a[0] + t0 * odx;
      const p0y = oldW.a[1] + t0 * ody;
      const p1x = oldW.a[0] + t1 * odx;
      const p1y = oldW.a[1] + t1 * ody;
      const perpTolSrc = 0.25 / effScale;

      let matchedIdx = 0;
      for (const targetWall of candidates) {
        const wdx = targetWall.b[0] - targetWall.a[0];
        const wdy = targetWall.b[1] - targetWall.a[1];
        const wLenSrc = Math.hypot(wdx, wdy);
        if (wLenSrc <= 1e-6) continue;
        const crossDir = Math.abs((odx * wdy - ody * wdx) / (oLenSrc * wLenSrc));
        if (crossDir > 0.088) continue;
        const perp0 = Math.abs((p0x - targetWall.a[0]) * wdy - (p0y - targetWall.a[1]) * wdx) / wLenSrc;
        const perp1 = Math.abs((p1x - targetWall.a[0]) * wdy - (p1y - targetWall.a[1]) * wdx) / wLenSrc;
        if (Math.max(perp0, perp1) > perpTolSrc) continue;

        const ZERO_D = DecimalValue.from(0);
        const ONE_D = DecimalValue.from(1);
        const NEG_ONE_D = DecimalValue.from(-1);
        const isZeroD = (v: DecimalValue) => v.coefficient === 0n;
        const absD = (v: DecimalValue) => (v.coefficient < 0n ? new DecimalValue(-v.coefficient, v.places) : v);
        const minD = (a: DecimalValue, b: DecimalValue) => (a.lessThan(b) ? a : b);
        const maxD = (a: DecimalValue, b: DecimalValue) => (a.lessThan(b) ? b : a);

        const offD = DecimalValue.from(op.offsetM);
        const widD = DecimalValue.from(op.widthM);
        const oaxD = DecimalValue.from(String(oldW.a[0]));
        const oayD = DecimalValue.from(String(oldW.a[1]));
        const obxD = DecimalValue.from(String(oldW.b[0]));
        const obyD = DecimalValue.from(String(oldW.b[1]));
        const axD = DecimalValue.from(String(targetWall.a[0]));
        const ayD = DecimalValue.from(String(targetWall.a[1]));
        const bxD = DecimalValue.from(String(targetWall.b[0]));
        const byD = DecimalValue.from(String(targetWall.b[1]));
        const odxD = obxD.subtract(oaxD);
        const odyD = obyD.subtract(oayD);
        const wdxD = bxD.subtract(axD);
        const wdyD = byD.subtract(ayD);

        let wLenMD: DecimalValue;
        let d0: DecimalValue;
        let d1: DecimalValue;
        if (isZeroD(odyD) && isZeroD(wdyD) && !isZeroD(odxD) && !isZeroD(wdxD)) {
          const signOld = odxD.lessThan(ZERO_D) ? NEG_ONE_D : ONE_D;
          const signTgt = wdxD.lessThan(ZERO_D) ? NEG_ONE_D : ONE_D;
          const dir = signOld.multiply(signTgt);
          const base = oaxD.subtract(axD).multiply(signTgt).multiply(scaleDec);
          wLenMD = absD(wdxD).multiply(scaleDec);
          d0 = base.add(dir.multiply(offD));
          d1 = base.add(dir.multiply(offD.add(widD)));
        } else if (isZeroD(odxD) && isZeroD(wdxD) && !isZeroD(odyD) && !isZeroD(wdyD)) {
          const signOld = odyD.lessThan(ZERO_D) ? NEG_ONE_D : ONE_D;
          const signTgt = wdyD.lessThan(ZERO_D) ? NEG_ONE_D : ONE_D;
          const dir = signOld.multiply(signTgt);
          const base = oayD.subtract(ayD).multiply(signTgt).multiply(scaleDec);
          wLenMD = absD(wdyD).multiply(scaleDec);
          d0 = base.add(dir.multiply(offD));
          d1 = base.add(dir.multiply(offD.add(widD)));
        } else {
          const oLenSrcD = DecimalValue.from(oLenSrc.toFixed(12));
          const wLenSrcD = DecimalValue.from(wLenSrc.toFixed(12));
          const oLenOldMD = oLenSrcD.multiply(scaleDec);
          wLenMD = wLenSrcD.multiply(scaleDec);
          const t0D = offD.divide(oLenOldMD, 14, 'half');
          const t1D = offD.add(widD).divide(oLenOldMD, 14, 'half');
          const p0xD = oaxD.add(t0D.multiply(odxD));
          const p0yD = oayD.add(t0D.multiply(odyD));
          const p1xD = oaxD.add(t1D.multiply(odxD));
          const p1yD = oayD.add(t1D.multiply(odyD));
          d0 = p0xD.subtract(axD).multiply(wdxD).add(p0yD.subtract(ayD).multiply(wdyD)).divide(wLenSrcD, 14, 'half').multiply(scaleDec);
          d1 = p1xD.subtract(axD).multiply(wdxD).add(p1yD.subtract(ayD).multiply(wdyD)).divide(wLenSrcD, 14, 'half').multiply(scaleDec);
        }

        const nsMD = minD(d0, d1);
        const neMD = maxD(d0, d1);
        const clipSD = maxD(ZERO_D, nsMD);
        const clipED = minD(wLenMD, neMD);
        const clipWD = clipED.subtract(clipSD);
        if (!DecimalValue.from('0.0001').lessThan(clipWD)) continue;

        const oid = matchedIdx === 0 ? op.id : `${op.id}-s${matchedIdx}`;
        if (seenOps.has(oid)) continue;
        seenOps.add(oid);
        matchedIdx += 1;
        openings.push({ ...op, id: oid, wallId: targetWall.id, offsetM: clipSD.text(), widthM: clipWD.text() });
      }
    }
  }

  return { walls, openings: demoteOverlappingConfirmedOpenings(openings) };
}

function demoteOverlappingConfirmedOpenings(openings: Opening[]): Opening[] {
  const tol = DecimalValue.from('0.01');
  const confirmedByWall = new Map<string, [DecimalValue, DecimalValue][]>();
  return openings.map((op) => {
    if (op.status !== 'confirmed') return op;
    const s = DecimalValue.from(op.offsetM);
    const e = s.add(DecimalValue.from(op.widthM));
    const intervals = confirmedByWall.get(op.wallId) ?? [];
    const overlaps = intervals.some(([a, b]) => {
      const eBeforeA = !a.add(tol).lessThan(e);
      const sAfterB = !s.lessThan(b.subtract(tol));
      return !(eBeforeA || sAfterB);
    });
    if (overlaps) return { ...op, status: 'proposed' };
    intervals.push([s, e]);
    confirmedByWall.set(op.wallId, intervals);
    return op;
  });
}
