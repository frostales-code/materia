type Vertex = [number, number];

export function normalizePoly(src: readonly Vertex[]) {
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
  const pts = clean.map(([x, y]) => ({ x: (x - cx) / span, y: (y - cy) / span }));
  let signedArea = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    signedArea += a.x * b.y - b.x * a.y;
  }
  return { pts, signedArea: signedArea / 2 };
}
