import type { Point2D } from '@/fastCalc';

export type WorldOrigin = {
  cx: number;
  cy: number;
  scaleM: number;
  yUp: boolean;
};

/** Compute a shared local floorplan origin so large CAD coordinates never lose GPU float32 precision. */
export function computeFloorplanOrigin(
  zones: readonly { points?: readonly Point2D[] | null }[],
  scaleM: number,
  yUp: boolean,
): WorldOrigin {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const z of zones) {
    if (!z.points) continue;
    for (const [x, y] of z.points) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (!Number.isFinite(minX)) return { cx: 0, cy: 0, scaleM: scaleM > 0 ? scaleM : 0.001, yUp };
  return {
    cx: (minX + maxX) * 0.5,
    cy: (minY + maxY) * 0.5,
    scaleM: scaleM > 0 ? scaleM : 0.001,
    yUp,
  };
}

/** Map 2D source drawing coordinates -> Three.js world metres (X right, Y up, Z forward). */
export function sourceToWorldXZ(pt: Point2D, origin: WorldOrigin): [number, number] {
  const x = (pt[0] - origin.cx) * origin.scaleM;
  const z = (pt[1] - origin.cy) * origin.scaleM * (origin.yUp ? -1 : 1);
  return [x, z];
}

/** Map Three.js world metres (X, Z) back -> 2D source drawing coordinates. */
export function worldXZToSource(x: number, z: number, origin: WorldOrigin): Point2D {
  const sx = origin.cx + x / origin.scaleM;
  const sy = origin.cy + (z / origin.scaleM) * (origin.yUp ? -1 : 1);
  return [sx, sy];
}

export function polygonCentroid2D(pts: readonly Point2D[]): Point2D {
  const n = pts.length > 1 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1]
    ? pts.length - 1
    : pts.length;
  if (n <= 0) return [0, 0];
  let sx = 0, sy = 0;
  for (let i = 0; i < n; i++) {
    sx += pts[i][0];
    sy += pts[i][1];
  }
  return [sx / n, sy / n];
}
