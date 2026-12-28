import { splitRoom } from '../spatialCost';

type Vertex = [number, number];

export function normalizePoly(src: readonly Vertex[], yUp = false) {
  const clean = src.length > 3 && Math.hypot(src[0][0] - src[src.length - 1][0], src[0][1] - src[src.length - 1][1]) < 1e-6
    ? src.slice(0, -1)
    : src;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of clean) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  const span = Math.max(1e-4, maxX - minX, maxY - minY);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const project = ([x, y]: Vertex) => ({ x: (x - cx) / span, y: (y - cy) / span * (yUp ? -1 : 1) });
  const pts = clean.map(project);
  let signedArea = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    signedArea += a.x * b.y - b.x * a.y;
  }
  return { pts, signedArea: signedArea / 2, project, yUp };
}

// Keep both floor finishes in the full room's coordinate system. In a Y-up
// drawing the upper half-plane is on the negative Z side of the WebGL floor.
export function axonSplice(points: readonly Vertex[], room: ReturnType<typeof normalizePoly>,
                           axis: 'x' | 'y', ratio: number, color: string) {
  const split = splitRoom(points, axis, ratio);
  const { project, yUp } = room;
  const direction = yUp && axis === 'y' ? -1 : 1;
  return { axis, color, direction, cut: project([split.cutCoord, split.cutCoord])[axis],
    secondary: split.secondary.map(project), seams: split.seams.map(pair => pair.map(project)) };
}
export type AxonSplice = ReturnType<typeof axonSplice>;
