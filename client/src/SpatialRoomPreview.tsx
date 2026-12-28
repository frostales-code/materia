import { normalizePoly } from './lib/axonGeometry';
import { lazy, Suspense, useId, useMemo, useState } from 'react';
import { RotateCw, ShieldX } from 'lucide-react';
import type { UiPaletteId } from './uiPalettes';

const ArchitecturalAxon3D = lazy(() => import('./ArchitecturalAxon3D'));

export type SpatialViewMode = 'split' | '3d' | '2d';

interface SpatialRoomPreviewProps {
  zoneName: string;
  polygon?: [number, number][];
  floorAreaM2: number;
  wallAreaM2: number;
  wallHeightM?: number;
  floorColor: string;
  floorGrain: 'matte' | 'speckle' | 'ribbed' | 'gloss' | 'wood';
  floorFormatLabel: string;
  floorName: string;
  floorImageUrl?: string;
  wallColor: string;
  wallName: string;
  wallCategory?: string;
  detailCode: string;
  detailName: string;
  activeDomain: 'floor' | 'wall';
  fireVeto: boolean;
  fireVetoLabel?: string | null;
  viewMode: SpatialViewMode;
  onChangeViewMode: (mode: SpatialViewMode) => void;
  uiPalette?: UiPaletteId;
  /* Live telemetry for RON DESIGN floating glass pin & dual-capsule inspector */
  activeSku?: string;
  activePriceText?: string;
  activeDeltaText?: string | null;
  activeBoxes?: number | null;
  budgetUtilPct?: number | null;
}

interface Pt2 { x: number; y: number }

const FALLBACK_L_POLY: [number, number][] = [
  [0, 0], [10, 0], [10, 5.2], [5.4, 5.2], [5.4, 9.6], [0, 9.6],
];

function pointInPoly(p: Pt2, poly: Pt2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y;
    const xj = poly[j].x, yj = poly[j].y;
    const intersect = ((yi > p.y) !== (yj > p.y)) && (p.x < ((xj - xi) * (p.y - yi)) / (yj - yi + 1e-9) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function tileGridDivisions(formatLabel: string): { nx: number; ny: number } {
  if (/750|800|900/.test(formatLabel)) return { nx: 5, ny: 3 };
  if (/1200/.test(formatLabel)) return { nx: 8, ny: 4 };
  return { nx: 10, ny: 10 };
}

function darkenHex(hex: string, factor: number): string {
  const m = hex.replace('#', '');
  if (m.length !== 6) return hex;
  const r = Math.max(0, Math.min(255, Math.round(parseInt(m.slice(0, 2), 16) * factor)));
  const g = Math.max(0, Math.min(255, Math.round(parseInt(m.slice(2, 4), 16) * factor)));
  const b = Math.max(0, Math.min(255, Math.round(parseInt(m.slice(4, 6), 16) * factor)));
  return `rgb(${r}, ${g}, ${b})`;
}

function polyStr(pts: Pt2[]): string {
  return pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
}

export default function SpatialRoomPreview({
  zoneName,
  polygon,
  floorAreaM2,
  wallAreaM2,
  wallHeightM = 2.8,
  floorColor,
  floorGrain,
  floorFormatLabel,
  floorName,
  floorImageUrl,
  wallColor,
  wallName,
  wallCategory,
  detailCode,
  detailName,
  activeDomain,
  fireVeto,
  fireVetoLabel,
  viewMode,
  onChangeViewMode,
  uiPalette = 'studio-horizon',
  activeSku = 'M-02',
  activePriceText,
  activeDeltaText,
  activeBoxes,
  budgetUtilPct,
}: SpatialRoomPreviewProps) {
  const [yawDeg, setYawDeg] = useState(35);
  const [webglFallback, setWebglFallback] = useState(false);
  const uid = useId().replace(/:/g, '');

  const { pts, signedArea } = useMemo(() => normalizePoly(polygon && polygon.length >= 3 ? polygon : FALLBACK_L_POLY), [polygon]);
  const grid = useMemo(() => tileGridDivisions(floorFormatLabel), [floorFormatLabel]);
  const approxSpanM = useMemo(() => Math.sqrt(Math.max(4, floorAreaM2) * 1.18), [floorAreaM2]);

  // Volumetric 3D Isometric Projection with Thick Extruded Walls + White-Clay AO Maquette Massing + CAD Wireframe Wings
  const scene3D = useMemo(() => {
    const yaw = (yawDeg * Math.PI) / 180;
    const pitch = (31 * Math.PI) / 180;
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    const sinP = Math.sin(pitch);
    const cosP = Math.cos(pitch);
    const S = 248;
    const CX = 226;
    const CY = 188;
    const H = Math.min(0.42, Math.max(0.26, wallHeightM / 9.2));
    const SLAB = 0.055;
    const WALL_T = 0.048;

    const project = (x: number, y: number, z: number): Pt2 & { depth: number } => {
      const rx = x * cosY - y * sinY;
      const ry = x * sinY + y * cosY;
      const sx = CX + rx * S;
      const sy = CY + ry * sinP * S - z * cosP * S;
      return { x: sx, y: sy, depth: ry };
    };

    const floorPts = pts.map(p => project(p.x, p.y, 0));
    const slabPts = pts.map(p => project(p.x, p.y, -SLAB));

    // Outward normal sign depends on polygon winding
    const windSign = signedArea >= 0 ? 1 : -1;

    const walls = pts.map((a, i) => {
      const b = pts[(i + 1) % pts.length];
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.max(1e-5, Math.hypot(dx, dy));
      // Outward unit normal in 2D floor space
      const nx = (dy / len) * windSign;
      const ny = (-dx / len) * windSign;

      const pa0 = project(a.x, a.y, 0);
      const pb0 = project(b.x, b.y, 0);
      const pa1 = project(a.x, a.y, H);
      const pb1 = project(b.x, b.y, H);
      const paS = project(a.x, a.y, 0.036);
      const pbS = project(b.x, b.y, 0.036);

      // Thick extruded outer wall points (gives true physical architectural maquette solidity!)
      const oa0 = project(a.x + nx * WALL_T, a.y + ny * WALL_T, -SLAB);
      const ob0 = project(b.x + nx * WALL_T, b.y + ny * WALL_T, -SLAB);
      const oa1 = project(a.x + nx * WALL_T, a.y + ny * WALL_T, H);
      const ob1 = project(b.x + nx * WALL_T, b.y + ny * WALL_T, H);

      // Floor crevice AO strip extending inward along floor from this wall
      const aoDepth = 0.085;
      const ia0 = project(a.x - nx * aoDepth, a.y - ny * aoDepth, 0);
      const ib0 = project(b.x - nx * aoDepth, b.y - ny * aoDepth, 0);

      const midDepth = (pa0.depth + pb0.depth) / 2;
      // Directional raking light shading (upper-left key light)
      const lightDot = nx * -0.72 + ny * -0.69;
      const shade = 0.9 + lightDot * 0.09;
      return { i, a, b, pa0, pb0, pa1, pb1, paS, pbS, oa0, ob0, oa1, ob1, ia0, ib0, midDepth, shade };
    });

    const sortedByDepth = [...walls].sort((u, v) => u.midDepth - v.midDepth);
    const rearCount = Math.max(2, Math.ceil(walls.length * 0.5));
    const rearWalls = sortedByDepth.slice(0, rearCount);
    const frontSlabs = sortedByDepth.slice(rearCount);

    // Real proportional paving grid projected on z=0
    const gridLines: { x1: number; y1: number; x2: number; y2: number }[] = [];
    for (let i = -grid.nx; i <= grid.nx; i++) {
      const t = (i / grid.nx) * 0.62;
      const a = project(t, -0.62, 0);
      const b = project(t, 0.62, 0);
      gridLines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y });
    }
    for (let j = -grid.ny; j <= grid.ny; j++) {
      const t = (j / grid.ny) * 0.62;
      const a = project(-0.62, t, 0);
      const b = project(0.62, t, 0);
      gridLines.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y });
    }

    // Extended Architectural CAD Wireframe Wings (adjacent rooms, double partition lines, door swing arcs!)
    const cadWings: { x1: number; y1: number; x2: number; y2: number; heavy?: boolean }[] = [];
    for (let k = -3; k <= 3; k++) {
      const t = k * 0.32;
      const a = project(t, -0.92, 0);
      const b = project(t, 0.92, 0);
      cadWings.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y });
      const c = project(-0.92, t, 0);
      const d = project(0.92, t, 0);
      cadWings.push({ x1: c.x, y1: c.y, x2: d.x, y2: d.y });
    }
    // Adjacent ghosted room bay rectangles (RON DESIGN half-wireframe CAD plan extension!)
    const wingRects: Pt2[][] = [
      [project(-0.88, -0.52, 0), project(-0.52, -0.52, 0), project(-0.52, 0.14, 0), project(-0.88, 0.14, 0)],
      [project(0.52, -0.52, 0), project(0.92, -0.52, 0), project(0.92, 0.08, 0), project(0.52, 0.08, 0)],
      [project(-0.52, 0.52, 0), project(0.18, 0.52, 0), project(0.18, 0.86, 0), project(-0.52, 0.86, 0)],
    ];
    // Projected CAD door swing arc on an adjacent wing
    const doorPivot = project(-0.52, -0.14, 0);
    const doorOpen = project(-0.66, -0.14, 0);
    const doorClosed = project(-0.52, 0.0, 0);
    const doorMid = project(-0.62, -0.04, 0);

    // Ghosted upper front cutaway wireframe
    const ghostTopPts = pts.map(p => project(p.x, p.y, H));
    const ghostTopPolyStr = polyStr(ghostTopPts);
    const ghostCols = frontSlabs.map(w => ({
      a0: project(pts[w.i].x, pts[w.i].y, 0),
      a1: ghostTopPts[w.i],
    }));

    // Helper: create a Matte White-Clay Architectural Maquette Box (Reception Desk / Lounge Bench / Plinth)
    // Only placed if its footprint center lies strictly inside the room polygon!
    interface ClayBox {
      shadow: string;
      leftFace: string;
      rightFace: string;
      topFace: string;
      depth: number;
    }
    const buildClayBox = (cx: number, cy: number, bw: number, bd: number, bh: number): ClayBox | null => {
      if (!pointInPoly({ x: cx, y: cy }, pts)) return null;
      const x0 = cx - bw / 2, x1 = cx + bw / 2;
      const y0 = cy - bd / 2, y1 = cy + bd / 2;
      const b00 = project(x0, y0, 0), b10 = project(x1, y0, 0), b11 = project(x1, y1, 0), b01 = project(x0, y1, 0);
      const t00 = project(x0, y0, bh), t10 = project(x1, y0, bh), t11 = project(x1, y1, bh), t01 = project(x0, y1, bh);
      // Soft directional AO cast shadow shifted slightly toward bottom-right
      const shOff = bh * 0.42;
      const s00 = project(x0 + shOff, y0 + shOff, 0);
      const s10 = project(x1 + shOff, y0 + shOff, 0);
      const s11 = project(x1 + shOff, y1 + shOff, 0);
      const s01 = project(x0 + shOff, y1 + shOff, 0);
      const centerDepth = (b00.depth + b11.depth) / 2;
      return {
        shadow: polyStr([s00, s10, s11, s01]),
        leftFace: polyStr([b01, b11, t11, t01]),
        rightFace: polyStr([b10, b11, t11, t10]),
        topFace: polyStr([t00, t10, t11, t01]),
        depth: centerDepth,
      };
    };

    // Place sleek matte-white architectural maquette furnishings inside the polygon for instant human scale!
    const clayCandidates = [
      buildClayBox(-0.16, -0.22, 0.28, 0.095, 0.105), // Reception / architectural island counter
      buildClayBox(-0.16, -0.05, 0.16, 0.065, 0.052), // Low minimalist gallery bench
      buildClayBox(0.18, -0.24, 0.11, 0.11, 0.065),   // Architectural display plinth
      buildClayBox(-0.24, 0.18, 0.14, 0.08, 0.055),   // Lounge seating block in L-wing
    ].filter((b): b is ClayBox => b !== null).sort((a, b) => a.depth - b.depth);

    const junctionPt = rearWalls[0]
      ? { x: (rearWalls[0].pa0.x + rearWalls[0].pb0.x) / 2, y: (rearWalls[0].pa0.y + rearWalls[0].pb0.y) / 2 }
      : { x: 220, y: 155 };

    // Anchor for floating glass material telemetry pin on the 3D cutaway
    const pinPt = project(0.08, -0.06, H * 0.35);

    return {
      floorPts, slabPts, rearWalls, frontSlabs, gridLines,
      junctionPt, cadWings, wingRects, doorPivot, doorOpen, doorClosed, doorMid,
      ghostTopPolyStr, ghostCols, clayBoxes: clayCandidates, pinPt,
    };
  }, [pts, signedArea, yawDeg, wallHeightM, grid]);

  // 2D Plan SVG points + bounding box
  const plan2D = useMemo(() => {
    const CX = 175;
    const CY = 148;
    const S = 186;
    const mapped = pts.map(p => ({ x: CX + p.x * S, y: CY + p.y * S }));
    const str = polyStr(mapped);
    const minX = Math.min(...mapped.map(p => p.x));
    const maxX = Math.max(...mapped.map(p => p.x));
    const minY = Math.min(...mapped.map(p => p.y));
    const maxY = Math.max(...mapped.map(p => p.y));
    return { mapped, str, minX, maxX, minY, maxY };
  }, [pts]);

  // Mini schematic polygon for the RON DESIGN Dual-Capsule Left Pill
  const miniPlanStr = useMemo(() => {
    return pts.map(p => `${(24 + p.x * 28).toFixed(1)},${(16 + p.y * 22).toFixed(1)}`).join(' ');
  }, [pts]);

  const floorPolyStr = polyStr(scene3D.floorPts);
  const drawInk = 'var(--la-draw-ink, #1C1C1C)';
  const drawMuted = 'var(--la-draw-muted, #6E6B65)';
  const drawPaper = 'var(--la-draw-paper, #FAF8F5)';
  const drawAccent = 'var(--la-draw-accent, #B5633A)';
  const drawAxis = 'var(--la-draw-axis, rgba(28,28,28,0.2))';
  const drawSlab = 'var(--la-draw-slab, #D5D2CA)';
  const drawHatch = 'var(--la-draw-hatch, rgba(28,28,28,0.34))';
  const safeUtil = budgetUtilPct != null ? Math.max(8, Math.min(100, Math.round(budgetUtilPct))) : 42;
  const cleanWallLabel = wallName.replace(/[（(].*$/, '');

  return (
    <div className={`srp-root mode-${viewMode} ${fireVeto ? 'is-veto' : ''}`} data-testid="spatial-room-preview">
      {/* Quiet Architectural Drawing Header */}
      <div className="srp-head">
        <div className="srp-head-left">
          <span className="srp-kicker">{zoneName.split(' · ')[0]} · 空间轴测与铺装图纸</span>
          <span className="srp-sub tabular-nums">
            {floorAreaM2.toFixed(1)} m² · H {wallHeightM.toFixed(2)} m · 1:50
          </span>
        </div>

        <div className="srp-controls" onClick={e => e.stopPropagation()}>
          <div className="srp-mode-tabs" role="group" aria-label="空间表现模式">
            <button type="button" className={viewMode === 'split' ? 'active' : ''} onClick={() => onChangeViewMode('split')}>平面 + 轴测</button>
            <button type="button" className={viewMode === '3d' ? 'active' : ''} onClick={() => onChangeViewMode('3d')}>轴测</button>
            <button type="button" className={viewMode === '2d' ? 'active' : ''} onClick={() => onChangeViewMode('2d')}>平面</button>
          </div>

          {viewMode !== '2d' && (
            <label className="srp-orbit" title="拖动滑块或直接在 3D 模型上左右拖拽旋转视角">
              <RotateCw size={11} />
              <input
                type="range"
                min={0}
                max={359}
                value={yawDeg}
                aria-label="旋转 3D 空间视角"
                onChange={e => setYawDeg(Number(e.target.value))}
              />
              <span className="tabular-nums">{yawDeg}°</span>
            </label>
          )}
        </div>
      </div>

      {/* Dual / Single Architectural Drawing Stage */}
      <div className={`srp-stage mode-${viewMode}`}>
        {/* 2D ARCHITECTURAL PLAN (3-TIER LINE WEIGHTS + GRID BUBBLES + SCALE BAR + NORTH ARROW) */}
        {(viewMode === '2d' || viewMode === 'split') && (
          <div className="srp-pane is-2d">
            <div className="srp-pane-tag">
              <span>PLAN · 铺装平面图</span>
              <span className="tabular-nums">{floorFormatLabel} mm</span>
            </div>
            <svg viewBox="0 0 360 288" className="srp-svg" aria-label="2D 建筑平面图">
              <defs>
                <clipPath id={`srp-clip-2d-${uid}`}>
                  <polygon points={plan2D.str} />
                </clipPath>
                <pattern id={`srp-hatch-2d-${uid}`} width={Math.max(11, Math.round(148 / grid.nx))} height={Math.max(11, Math.round(148 / grid.ny))} patternUnits="userSpaceOnUse">
                  <path d="M 100 0 L 0 0 0 100" fill="none" stroke="rgba(28,28,28,0.28)" strokeWidth="0.45" />
                </pattern>
                <pattern id={`srp-veto-2d-${uid}`} width="9" height="9" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)">
                  <line x1="0" y1="0" x2="0" y2="9" stroke="#A33025" strokeWidth="1.6" strokeOpacity="0.65" />
                </pattern>
                <filter id={`srp-2d-ao-${uid}`} x="-12%" y="-12%" width="124%" height="124%">
                  <feGaussianBlur stdDeviation="3.2" />
                </filter>
              </defs>

              {/* Architectural Axis Lines (0.45px dash-dot) + Standard Grid Bubbles (1, 2 / A, B) */}
              <g stroke={drawAxis} strokeWidth="0.45" strokeDasharray="10 3 2 3">
                <line x1={plan2D.minX} y1="26" x2={plan2D.minX} y2="258" />
                <line x1={plan2D.maxX} y1="26" x2={plan2D.maxX} y2="258" />
                <line x1="28" y1={plan2D.minY} x2="338" y2={plan2D.minY} />
                <line x1="28" y1={plan2D.maxY} x2="338" y2={plan2D.maxY} />
              </g>
              <g fontFamily="monospace" fontSize="7.5" fontWeight="600" textAnchor="middle">
                <g transform={`translate(${plan2D.minX}, 17)`}>
                  <circle r="7.5" fill={drawPaper} stroke={drawInk} strokeWidth="0.6" />
                  <text y="2.7" fill={drawInk}>1</text>
                </g>
                <g transform={`translate(${plan2D.maxX}, 17)`}>
                  <circle r="7.5" fill={drawPaper} stroke={drawInk} strokeWidth="0.6" />
                  <text y="2.7" fill={drawInk}>2</text>
                </g>
                <g transform={`translate(17, ${plan2D.minY})`}>
                  <circle r="7.5" fill={drawPaper} stroke={drawInk} strokeWidth="0.6" />
                  <text y="2.7" fill={drawInk}>A</text>
                </g>
                <g transform={`translate(17, ${plan2D.maxY})`}>
                  <circle r="7.5" fill={drawPaper} stroke={drawInk} strokeWidth="0.6" />
                  <text y="2.7" fill={drawInk}>B</text>
                </g>
              </g>

              {/* Soft AO Depth Halo Behind 2D Cut Plan */}
              <polygon points={plan2D.str} fill="rgba(24,26,32,0.12)" transform="translate(3,4)" filter={`url(#srp-2d-ao-${uid})`} />

              {/* Floor Material Surface Fill + 0.45px Paving Grid */}
              <polygon points={plan2D.str} fill={floorColor} fillOpacity="0.92" />
              <g clipPath={`url(#srp-clip-2d-${uid})`}>
                <rect x="0" y="0" width="360" height="288" fill={`url(#srp-hatch-2d-${uid})`} />
                {/* Interior perimeter Ambient Occlusion soft inset shadow */}
                <polygon
                  points={plan2D.str}
                  fill="none"
                  stroke="rgba(18,20,26,0.22)"
                  strokeWidth="12"
                  filter={`url(#srp-2d-ao-${uid})`}
                />
                {floorGrain === 'gloss' && (
                  <polygon points="40,10 185,10 105,280 12,280" fill="rgba(255,255,255,0.34)" />
                )}
                {fireVeto && activeDomain === 'floor' && (
                  <rect x="0" y="0" width="360" height="288" fill={`url(#srp-veto-2d-${uid})`} />
                )}
              </g>

              {/* Interior Wall Finish Line */}
              <polygon
                points={plan2D.str}
                fill="none"
                stroke={fireVeto && activeDomain === 'wall' ? '#A33025' : wallColor}
                strokeWidth="5"
                strokeLinejoin="miter"
                clipPath={`url(#srp-clip-2d-${uid})`}
                strokeOpacity="0.88"
              />

              {/* Tier-1 Cut Wall Boundary */}
              <polygon
                points={plan2D.str}
                fill="none"
                stroke={fireVeto ? '#A33025' : drawInk}
                strokeWidth="1.9"
                strokeLinejoin="miter"
              />

              {/* Top & Left Architectural Dimension Lines with 45° Ticks */}
              <g stroke={drawInk} strokeWidth="0.65" fill={drawInk}>
                <line x1={plan2D.minX} y1={plan2D.minY - 18} x2={plan2D.maxX} y2={plan2D.minY - 18} />
                <line x1={plan2D.minX} y1={plan2D.minY - 23} x2={plan2D.minX} y2={plan2D.minY - 6} strokeWidth="0.45" />
                <line x1={plan2D.maxX} y1={plan2D.minY - 23} x2={plan2D.maxX} y2={plan2D.minY - 6} strokeWidth="0.45" />
                <line x1={plan2D.minX - 3} y1={plan2D.minY - 15} x2={plan2D.minX + 3} y2={plan2D.minY - 21} strokeWidth="1.2" />
                <line x1={plan2D.maxX - 3} y1={plan2D.minY - 15} x2={plan2D.maxX + 3} y2={plan2D.minY - 21} strokeWidth="1.2" />
                <text x={(plan2D.minX + plan2D.maxX) / 2} y={plan2D.minY - 22} textAnchor="middle" stroke="none" fontSize="9.5" fontWeight="500" fontFamily="monospace">
                  {(approxSpanM * 1000).toFixed(0)} mm
                </text>
              </g>
              <g stroke={drawInk} strokeWidth="0.65" fill={drawInk}>
                <line x1={plan2D.minX - 18} y1={plan2D.minY} x2={plan2D.minX - 18} y2={plan2D.maxY} />
                <line x1={plan2D.minX - 23} y1={plan2D.minY} x2={plan2D.minX - 6} y2={plan2D.minY} strokeWidth="0.45" />
                <line x1={plan2D.minX - 23} y1={plan2D.maxY} x2={plan2D.minX - 6} y2={plan2D.maxY} strokeWidth="0.45" />
                <line x1={plan2D.minX - 21} y1={plan2D.minY + 3} x2={plan2D.minX - 15} y2={plan2D.minY - 3} strokeWidth="1.2" />
                <line x1={plan2D.minX - 21} y1={plan2D.maxY + 3} x2={plan2D.minX - 15} y2={plan2D.maxY - 3} strokeWidth="1.2" />
                <text
                  x={plan2D.minX - 23}
                  y={(plan2D.minY + plan2D.maxY) / 2}
                  textAnchor="middle"
                  stroke="none"
                  fontSize="9.5"
                  fontWeight="500"
                  fontFamily="monospace"
                  transform={`rotate(-90 ${plan2D.minX - 23} ${(plan2D.minY + plan2D.maxY) / 2})`}
                >
                  {(approxSpanM * 960).toFixed(0)} mm
                </text>
              </g>

              {/* North Arrow */}
              <g transform="translate(324, 34)" stroke={drawInk} fill="none">
                <circle cx="0" cy="0" r="11" strokeWidth="0.65" />
                <polygon points="0,-10 3.5,2 0,-1 -3.5,2" fill={drawInk} stroke="none" />
                <line x1="0" y1="-1" x2="0" y2="10" strokeWidth="0.65" />
                <text x="0" y="-14" textAnchor="middle" fill={drawInk} stroke="none" fontSize="8.5" fontWeight="700">N</text>
              </g>

              {/* Graphic Scale Bar */}
              <g transform="translate(26, 264)" fill={drawInk} stroke={drawInk}>
                <rect x="0" y="0" width="24" height="3.5" fill={drawInk} strokeWidth="0.5" />
                <rect x="24" y="0" width="24" height="3.5" fill="none" strokeWidth="0.5" />
                <rect x="48" y="0" width="48" height="3.5" fill={drawInk} strokeWidth="0.5" />
                <text x="0" y="13" stroke="none" fontSize="8" fontFamily="monospace">0</text>
                <text x="24" y="13" stroke="none" fontSize="8" fontFamily="monospace" textAnchor="middle">1</text>
                <text x="48" y="13" stroke="none" fontSize="8" fontFamily="monospace" textAnchor="middle">2</text>
                <text x="96" y="13" stroke="none" fontSize="8" fontFamily="monospace" textAnchor="middle">5m</text>
                <text x="114" y="13" stroke="none" fontSize="8" fill={drawMuted} fontFamily="monospace">1:50</text>
              </g>

              {/* Minimal Center Room Tag + FFL Elevation Datum */}
              <g transform="translate(175, 146)">
                <rect x="-42" y="-15" width="84" height="30" fill={drawPaper} fillOpacity="0.94" stroke={drawInk} strokeWidth="0.6" />
                <line x1="-42" y1="3" x2="42" y2="3" stroke={drawAxis} strokeWidth="0.55" />
                <text y="-2.5" textAnchor="middle" fill={drawInk} fontSize="10" fontWeight="600" fontFamily="monospace">{floorAreaM2.toFixed(1)} m²</text>
                <text y="11.5" textAnchor="middle" fill={drawMuted} fontSize="7" fontFamily="monospace">FFL ±0.000</text>
              </g>
            </svg>
          </div>
        )}

        {/* 3D AMBIENT OCCLUSION VOLUMETRIC ARCHITECTURAL MAQUETTE (Real WebGL Orthographic GTAO Hybrid Clay + Fallback SVG) */}
        {(viewMode === '3d' || viewMode === 'split') && (
          <div className="srp-pane is-3d">
            <div className="srp-pane-tag">
              <span>AXON · ARCTIC GTAO 混合白模剖切</span>
              <span>地：{floorName} · 墙：{cleanWallLabel}</span>
            </div>
            <div className="srp-3d-wrap">
              {!webglFallback ? (
                <Suspense fallback={<div className="srp-webgl-loading">正在初始化 GTAO 白模光影…</div>}>
                  <ArchitecturalAxon3D
                    pts={pts}
                    signedArea={signedArea}
                    yawDeg={yawDeg}
                    onChangeYawDeg={setYawDeg}
                    wallHeightM={wallHeightM}
                    floorColor={floorColor}
                    floorGrain={floorGrain}
                    floorFormatLabel={floorFormatLabel}
                    floorImageUrl={floorImageUrl}
                    wallColor={wallColor}
                    wallCategory={wallCategory}
                    activeDomain={activeDomain}
                    fireVeto={fireVeto}
                    uiPalette={uiPalette}
                    onWebGLUnsupported={() => setWebglFallback(true)}
                  />
                </Suspense>
              ) : (
                <svg viewBox="0 0 460 288" className="srp-svg" aria-label="3D 建筑环境光遮蔽轴测模型">
                <defs>
                  <clipPath id={`srp-floor-clip-3d-${uid}`}>
                    <polygon points={floorPolyStr} />
                  </clipPath>

                  {/* True Soft Ambient Occlusion Blur Filters (Rhino / Enscape Clay Render Feel!) */}
                  <filter id={`srp-ao-soft-${uid}`} x="-25%" y="-25%" width="150%" height="150%">
                    <feGaussianBlur stdDeviation="7" />
                  </filter>
                  <filter id={`srp-ao-crevice-${uid}`} x="-20%" y="-20%" width="140%" height="140%">
                    <feGaussianBlur stdDeviation="3.8" />
                  </filter>
                  <filter id={`srp-ao-obj-${uid}`} x="-35%" y="-35%" width="170%" height="170%">
                    <feGaussianBlur stdDeviation="2.6" />
                  </filter>

                  {/* Soft radial vignette fading extended CAD wireframe wings into open gallery studio */}
                  <radialGradient id={`srp-wing-fade-${uid}`} cx="50%" cy="56%" r="48%">
                    <stop offset="45%" stopColor="white" stopOpacity="1" />
                    <stop offset="100%" stopColor="white" stopOpacity="0" />
                  </radialGradient>
                  <mask id={`srp-wing-mask-${uid}`}>
                    <rect x="0" y="0" width="460" height="288" fill={`url(#srp-wing-fade-${uid})`} />
                  </mask>

                  {/* Vertical Wall Ambient Occlusion (Darkens strongly into floor crease + slight top skylight bounce) */}
                  <linearGradient id={`srp-wall-ao-${uid}`} x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0%" stopColor="rgba(255,255,255,0.12)" />
                    <stop offset="58%" stopColor="rgba(0,0,0,0)" />
                    <stop offset="86%" stopColor="rgba(20,22,28,0.12)" />
                    <stop offset="100%" stopColor="rgba(16,18,24,0.34)" />
                  </linearGradient>

                  {/* Horizontal Corner AO Gradient for Depth */}
                  <linearGradient id={`srp-corner-ao-${uid}`} x1="0" y1="0" x2="1" y2="0">
                    <stop offset="0%" stopColor="rgba(18,20,26,0.16)" />
                    <stop offset="18%" stopColor="rgba(18,20,26,0)" />
                    <stop offset="82%" stopColor="rgba(18,20,26,0)" />
                    <stop offset="100%" stopColor="rgba(18,20,26,0.16)" />
                  </linearGradient>

                  {/* Directional Floor Sunlight Bounce + Rear Wall Ambient Occlusion */}
                  <linearGradient id={`srp-floor-raking-${uid}`} x1="0" y1="0" x2="1" y2="1">
                    <stop offset="0%" stopColor="rgba(18,20,26,0.22)" />
                    <stop offset="36%" stopColor="rgba(18,20,26,0.05)" />
                    <stop offset="72%" stopColor="rgba(255,255,255,0.09)" />
                    <stop offset="100%" stopColor="rgba(255,255,255,0.2)" />
                  </linearGradient>

                  <linearGradient id={`srp-gloss-3d-${uid}`} x1="0" y1="0" x2="1" y2="1">
                    <stop offset="0%" stopColor="rgba(255,255,255,0.04)" />
                    <stop offset="40%" stopColor="rgba(255,255,255,0.44)" />
                    <stop offset="54%" stopColor="rgba(255,255,255,0.04)" />
                    <stop offset="100%" stopColor="rgba(255,255,255,0.12)" />
                  </linearGradient>
                  <pattern id={`srp-speckle-3d-${uid}`} width="12" height="12" patternUnits="userSpaceOnUse">
                    <circle cx="3" cy="3" r="0.8" fill="rgba(255,255,255,0.34)" />
                    <circle cx="8" cy="9" r="0.8" fill="rgba(28,28,28,0.22)" />
                  </pattern>
                  <pattern id={`srp-veto-3d-${uid}`} width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(-38)">
                    <line x1="0" y1="0" x2="0" y2="10" stroke="#A33025" strokeWidth="1.8" strokeOpacity="0.65" />
                  </pattern>
                  <pattern id={`srp-conc-3d-${uid}`} width="7" height="7" patternUnits="userSpaceOnUse">
                    <path d="M0 7 L7 0" stroke={drawAxis} strokeWidth="0.35" />
                    <path d="M1.5 2.4 L2.7 1.4 L2.9 2.8 Z" fill="none" stroke={drawHatch} strokeWidth="0.3" />
                    <circle cx="5" cy="5.2" r="0.4" fill={drawHatch} />
                  </pattern>
                </defs>

                {/* 1. Extended Architectural CAD Wireframe Plan Wings (Fading into Open Studio Space!) */}
                <g mask={`url(#srp-wing-mask-${uid})`} stroke={drawAxis} fill="none">
                  {scene3D.cadWings.map((l, idx) => (
                    <line key={`cw-${idx}`} x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} strokeWidth="0.4" />
                  ))}
                  {scene3D.wingRects.map((rect, idx) => (
                    <polygon key={`wr-${idx}`} points={polyStr(rect)} strokeWidth="0.65" strokeDasharray="none" />
                  ))}
                  {/* Architectural CAD Door Swing Arc on Adjacent Wing */}
                  <line x1={scene3D.doorPivot.x} y1={scene3D.doorPivot.y} x2={scene3D.doorOpen.x} y2={scene3D.doorOpen.y} strokeWidth="0.7" />
                  <path
                    d={`M ${scene3D.doorOpen.x.toFixed(1)} ${scene3D.doorOpen.y.toFixed(1)} Q ${scene3D.doorMid.x.toFixed(1)} ${scene3D.doorMid.y.toFixed(1)} ${scene3D.doorClosed.x.toFixed(1)} ${scene3D.doorClosed.y.toFixed(1)}`}
                    strokeWidth="0.55"
                    strokeDasharray="2.2 1.8"
                  />
                </g>

                {/* 2. Soft Multi-Layer Ambient Occlusion Ground Shadow Under Architectural Model */}
                <polygon
                  points={scene3D.slabPts.map(p => `${(p.x + 7).toFixed(1)},${(p.y + 9).toFixed(1)}`).join(' ')}
                  fill="rgba(22,24,30,0.16)"
                  filter={`url(#srp-ao-soft-${uid})`}
                />
                <polygon
                  points={scene3D.slabPts.map(p => `${(p.x + 2).toFixed(1)},${(p.y + 3).toFixed(1)}`).join(' ')}
                  fill="rgba(22,24,30,0.12)"
                  filter={`url(#srp-ao-crevice-${uid})`}
                />

                {/* 3. Rear Thick Extruded Architectural Walls (Outer Backing + Inner AO Face + Crisp White-Clay Top Section Cap!) */}
                {scene3D.rearWalls.map(w => {
                  const innerPoly = polyStr([w.pa0, w.pb0, w.pb1, w.pa1]);
                  const outerPoly = polyStr([w.oa0, w.ob0, w.ob1, w.oa1]);
                  const topCapPoly = polyStr([w.pa1, w.pb1, w.ob1, w.oa1]);
                  const endCapA = polyStr([w.pa0, w.oa0, w.oa1, w.pa1]);
                  const endCapB = polyStr([w.pb0, w.ob0, w.ob1, w.pb1]);
                  const skirt = polyStr([w.pa0, w.pb0, w.pbS, w.paS]);
                  const wallFill = darkenHex(wallColor, Math.min(1, Math.max(0.82, w.shade)));
                  const panelSteps = wallCategory === 'wood' ? 8 : wallCategory === 'tile' ? 5 : 0;

                  return (
                    <g key={`rw-${w.i}`}>
                      {/* Shaded Outer Wall & End Thickness Caps */}
                      <polygon points={outerPoly} fill="#D9D6CE" stroke={drawInk} strokeWidth="0.45" strokeOpacity="0.45" />
                      <polygon points={endCapA} fill="#CBC7BE" stroke={drawInk} strokeWidth="0.5" strokeOpacity="0.55" />
                      <polygon points={endCapB} fill="#E4E1DA" stroke={drawInk} strokeWidth="0.5" strokeOpacity="0.55" />

                      {/* Inner Architectural Wall Surface + Vertical & Corner AO */}
                      <polygon points={innerPoly} fill={wallFill} stroke={drawInk} strokeWidth="0.65" strokeOpacity="0.7" />
                      <polygon points={innerPoly} fill={`url(#srp-wall-ao-${uid})`} />
                      <polygon points={innerPoly} fill={`url(#srp-corner-ao-${uid})`} />

                      {panelSteps > 0 && Array.from({ length: panelSteps - 1 }, (_, k) => {
                        const t = (k + 1) / panelSteps;
                        const x0 = w.pa0.x + (w.pb0.x - w.pa0.x) * t;
                        const y0 = w.pa0.y + (w.pb0.y - w.pa0.y) * t;
                        const x1 = w.pa1.x + (w.pb1.x - w.pa1.x) * t;
                        const y1 = w.pa1.y + (w.pb1.y - w.pa1.y) * t;
                        return <line key={k} x1={x0} y1={y0} x2={x1} y2={y1} stroke="rgba(28,28,28,0.22)" strokeWidth="0.45" />;
                      })}

                      {/* Skirting / Wall-Floor Detail Strip */}
                      <polygon points={skirt} fill={activeDomain === 'wall' ? drawAccent : '#3C3B38'} fillOpacity="0.88" />

                      {fireVeto && activeDomain === 'wall' && (
                        <polygon points={innerPoly} fill={`url(#srp-veto-3d-${uid})`} stroke="#A33025" strokeWidth="1.5" />
                      )}

                      {/* Crisp Matte White-Clay Horizontal Cut Section Cap (Key AO Maquette Signature!) */}
                      <polygon points={topCapPoly} fill="#F7F6F2" stroke={drawInk} strokeWidth="0.85" strokeLinejoin="miter" />
                    </g>
                  );
                })}

                {/* 4. Extruded Structural Concrete Slab Section */}
                {scene3D.frontSlabs.map(w => {
                  const a0 = scene3D.floorPts[w.i];
                  const b0 = scene3D.floorPts[(w.i + 1) % scene3D.floorPts.length];
                  const a1 = scene3D.slabPts[w.i];
                  const b1 = scene3D.slabPts[(w.i + 1) % scene3D.slabPts.length];
                  const quad = polyStr([a0, b0, b1, a1]);
                  return (
                    <g key={`sl-${w.i}`}>
                      <polygon points={quad} fill={drawSlab} />
                      <polygon points={quad} fill={`url(#srp-conc-3d-${uid})`} />
                      <polygon points={quad} fill="none" stroke={drawInk} strokeWidth="0.8" />
                    </g>
                  );
                })}

                {/* 5. 3D Floor Material Surface + Proportional Paving + Blurred Wall-Floor Crevice AO */}
                <polygon points={floorPolyStr} fill={floorColor} />
                <g clipPath={`url(#srp-floor-clip-3d-${uid})`}>
                  {scene3D.gridLines.map((l, idx) => (
                    <line key={idx} x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} stroke="rgba(28,28,28,0.24)" strokeWidth="0.45" />
                  ))}
                  {/* Soft Gaussian-Blurred Ambient Occlusion Crevice Cast Along Rear Wall Bases! */}
                  {scene3D.rearWalls.map(w => (
                    <polygon
                      key={`ao-fl-${w.i}`}
                      points={polyStr([w.pa0, w.pb0, w.ib0, w.ia0])}
                      fill="rgba(16,18,24,0.26)"
                      filter={`url(#srp-ao-crevice-${uid})`}
                    />
                  ))}
                  <rect x="0" y="0" width="460" height="288" fill={`url(#srp-floor-raking-${uid})`} />
                  {floorGrain === 'speckle' && <rect x="0" y="0" width="460" height="288" fill={`url(#srp-speckle-3d-${uid})`} />}
                  {floorGrain === 'gloss' && <rect x="0" y="0" width="460" height="288" fill={`url(#srp-gloss-3d-${uid})`} />}
                  {fireVeto && activeDomain === 'floor' && <rect x="0" y="0" width="460" height="288" fill={`url(#srp-veto-3d-${uid})`} />}
                </g>

                {/* 6. Matte White-Clay Architectural Scale Furnishings + Soft AO Contact Shadows */}
                <g className="srp-clay-massing">
                  {scene3D.clayBoxes.map((box, idx) => (
                    <g key={`clay-${idx}`}>
                      <polygon points={box.shadow} fill="rgba(16,18,24,0.22)" filter={`url(#srp-ao-obj-${uid})`} />
                      <polygon points={box.leftFace} fill="#E6E4DE" stroke="rgba(28,28,28,0.34)" strokeWidth="0.45" />
                      <polygon points={box.rightFace} fill="#CECBC3" stroke="rgba(28,28,28,0.38)" strokeWidth="0.45" />
                      <polygon points={box.topFace} fill="#FAF9F6" stroke="rgba(28,28,28,0.42)" strokeWidth="0.5" />
                    </g>
                  ))}
                </g>

                {/* 7. Ghosted Front Wall Cutaway Wireframe + Elevation Datum */}
                <g className="srp-cad-ghost" stroke={drawAxis} strokeWidth="0.55" strokeDasharray="3 2.5" fill="none">
                  <polygon points={scene3D.ghostTopPolyStr} />
                  {scene3D.ghostCols.map((c, idx) => (
                    <line key={`gc-${idx}`} x1={c.a0.x} y1={c.a0.y} x2={c.a1.x} y2={c.a1.y} />
                  ))}
                </g>

                {scene3D.rearWalls[0] && (
                  <g transform={`translate(${(scene3D.rearWalls[0].pa1.x - 16).toFixed(1)}, ${scene3D.rearWalls[0].pa1.y.toFixed(1)})`} fill={drawMuted} stroke={drawInk} fontFamily="monospace" fontSize="7.5">
                    <line x1="0" y1="0" x2="14" y2="0" strokeWidth="0.5" />
                    <polygon points="0,0 -4,-4 4,-4" fill="none" strokeWidth="0.55" />
                    <text x="-6" y="-6" textAnchor="end" stroke="none">+{wallHeightM.toFixed(2)}m</text>
                  </g>
                )}

                {/* Tier-1 Cut Floor Perimeter */}
                <polygon
                  points={floorPolyStr}
                  fill="none"
                  stroke={fireVeto ? '#A33025' : drawInk}
                  strokeWidth="1.35"
                />

                {/* 8. Orthogonal Architectural Leader + Standard ⊖ Detail Index Symbol */}
                <g>
                  <polyline
                    points={`${scene3D.junctionPt.x.toFixed(1)},${scene3D.junctionPt.y.toFixed(1)} ${scene3D.junctionPt.x.toFixed(1)},40 368,40`}
                    fill="none"
                    stroke={drawInk}
                    strokeWidth="0.7"
                  />
                  <circle cx={scene3D.junctionPt.x} cy={scene3D.junctionPt.y} r="2.5" fill={drawAccent} />
                  <g transform="translate(390, 40)">
                    <circle cx="0" cy="0" r="19" fill={drawPaper} stroke={drawInk} strokeWidth="0.85" />
                    <line x1="-19" y1="0" x2="19" y2="0" stroke={drawInk} strokeWidth="0.7" />
                    <text y="-4.5" textAnchor="middle" fill={drawAccent} fontSize="8" fontWeight="700" fontFamily="monospace">{detailCode.replace('DT-', '')}</text>
                    <text y="10.5" textAnchor="middle" fill={drawInk} fontSize="8" fontWeight="600" fontFamily="monospace">A-01</text>
                  </g>
                  <text x="390" y="70" textAnchor="middle" fill={drawMuted} fontSize="8.5" fontWeight="500">{detailName.slice(0, 8)}</text>
                </g>

                {/* Glowing Spatial Pin Dot on Active Material Floor */}
                <g>
                  <circle cx={scene3D.pinPt.x} cy={scene3D.pinPt.y} r="7" fill={drawAccent} fillOpacity="0.22" />
                  <circle cx={scene3D.pinPt.x} cy={scene3D.pinPt.y} r="3" fill={drawAccent} stroke="#FFFFFF" strokeWidth="1" />
                </g>
              </svg>
              )}

              {/* Subtle Top-Right Architectural Detail Pill */}
              {!webglFallback && (
                <div className="srp-detail-pill" title={`${detailCode} · ${detailName}`} aria-hidden="true">
                  <span className="tabular-nums">{detailCode}</span>
                  <em>拖动画布旋转</em>
                </div>
              )}

              {/* Floating Translucent Glass Material Callout Pin (RON DESIGN "Furnishing · 67%" Signature!) */}
              {activePriceText && (
                <div className="srp-float-pin" aria-hidden="true">
                  <div className="srp-pin-head">
                    <span>{floorName}</span>
                    <small className="tabular-nums">{floorFormatLabel}</small>
                  </div>
                  <div className="srp-pin-val">
                    <i className="srp-pin-dot" />
                    <strong className="tabular-nums">{activeDeltaText || activePriceText}</strong>
                  </div>
                </div>
              )}
            </div>

            {fireVeto && (
              <div className="srp-veto-banner">
                <ShieldX size={13} />
                <span>{fireVetoLabel || 'GB 55037 防火红线锁定 · 禁止选用'}</span>
              </div>
            )}
          </div>
        )}
      </div>

      {/* RON DESIGN SIGNATURE FLOATING DUAL-CAPSULE INSPECTOR (Mini-Plan Pill + Jet-Black Calibrated Scale Capsule) */}
      <div className="srp-dual-capsule" data-testid="spatial-dual-capsule" onClick={e => e.stopPropagation()}>
        <div className="srp-cap-plan">
          <span className="srp-cap-level tabular-nums">1F</span>
          <div className="srp-cap-plan-meta">
            <b>{zoneName.split(' · ')[0]}</b>
            <small className="tabular-nums">{floorAreaM2.toFixed(1)} m²</small>
          </div>
          <svg viewBox="0 0 48 32" className="srp-cap-mini-svg" aria-hidden="true">
            <rect x="2" y="2" width="44" height="28" fill="none" stroke="currentColor" strokeOpacity="0.18" strokeWidth="0.7" />
            <line x1="22" y1="2" x2="22" y2="30" stroke="currentColor" strokeOpacity="0.14" strokeWidth="0.6" />
            <line x1="2" y1="16" x2="46" y2="16" stroke="currentColor" strokeOpacity="0.14" strokeWidth="0.6" />
            <polygon points={miniPlanStr} className="srp-cap-zone-highlight" />
          </svg>
        </div>

        <div className="srp-cap-dark">
          <div className="srp-cap-dark-top">
            <span className="srp-cap-sku tabular-nums">{activeSku} · {floorName}</span>
            <span className="srp-cap-boxes tabular-nums">
              {activeBoxes != null ? `${activeBoxes} 箱` : '包装待核'}
              {activePriceText ? ` · ${activePriceText}` : ''}
            </span>
          </div>
          <div className="srp-cap-scale">
            <div className="srp-cap-ticks" aria-hidden="true" />
            <div className="srp-cap-bar-track">
              <div className="srp-cap-bar-primary" style={{ width: `${Math.min(72, safeUtil)}%` }} />
              <div className="srp-cap-bar-secondary" style={{ width: `${Math.max(12, Math.min(28, 100 - safeUtil))}%` }} />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
