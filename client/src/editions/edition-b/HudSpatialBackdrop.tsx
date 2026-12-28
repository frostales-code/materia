import { useEffect, useMemo, useRef } from 'react';

type RawPoint = readonly [number, number] | { x: number; y: number };

export type HudVisualMode = 'grid' | 'wireframe' | 'fluted';

export interface HudSpatialZone {
  id: string;
  name: string;
  points?: readonly RawPoint[] | null;
}

interface HudSpatialBackdropProps {
  mode: HudVisualMode;
  theme: 'light' | 'dark';
  skinId?: string;
  skinBg?: string;
  activeChannel: string;
  channelIndex: number;
  zones: readonly HudSpatialZone[];
  selectedZoneId: string | null;
}

interface NormalizedZone {
  id: string;
  pts: Array<[number, number]>;
}

const FALLBACK_ZONES: NormalizedZone[] = [
  {
    id: 'fallback-hall',
    pts: [
      [-1.0, -0.95],
      [-0.28, -0.95],
      [-0.28, 0.36],
      [0.95, 0.36],
      [0.95, 0.95],
      [-1.0, 0.95],
    ],
  },
  {
    id: 'fallback-r1',
    pts: [
      [-0.22, -0.95],
      [0.95, -0.95],
      [0.95, -0.54],
      [-0.22, -0.54],
    ],
  },
  {
    id: 'fallback-r2',
    pts: [
      [-0.22, -0.48],
      [0.95, -0.48],
      [0.95, -0.07],
      [-0.22, -0.07],
    ],
  },
  {
    id: 'fallback-r3',
    pts: [
      [-0.22, -0.01],
      [0.95, -0.01],
      [0.95, 0.3],
      [-0.22, 0.3],
    ],
  },
];

const CHANNEL_HORIZON_PCT: Record<string, number> = {
  plan: 28,
  compare: 42,
  discover: 54,
  schedule: 68,
  tectonic: 78,
  archive: 34,
};

function hexToRgba(raw: string, alpha: number, fallback: string): string {
  const s = raw.trim();
  const m3 = /^#([0-9a-f]{3})$/i.exec(s);
  if (m3) {
    const [r, g, b] = m3[1].split('').map((c) => parseInt(c + c, 16));
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  const m6 = /^#([0-9a-f]{6})$/i.exec(s);
  if (m6) {
    const n = parseInt(m6[1], 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
  }
  return fallback;
}

function readSkinCanvasTokens(el: HTMLElement, isDark: boolean, skinBg?: string) {
  const cs = window.getComputedStyle(el);
  const ink = cs.getPropertyValue('--ink').trim() || (isDark ? '#eef1f6' : '#14181f');
  const plaster = cs.getPropertyValue('--plaster').trim() || skinBg || (isDark ? '#101318' : '#e6e9ed');
  const accent = cs.getPropertyValue('--cobalt').trim() || (isDark ? '#7aa2f7' : '#2356b8');
  return { ink, plaster, accent };
}

function toTuple(pt: RawPoint): [number, number] {
  if (Array.isArray(pt)) {
    return [Number(pt[0]) || 0, Number(pt[1]) || 0];
  }
  const obj = pt as { x: number; y: number };
  return [Number(obj.x) || 0, Number(obj.y) || 0];
}

function normalizeZones(zones: readonly HudSpatialZone[]): NormalizedZone[] {
  const valid = zones
    .map((z) => ({
      id: z.id,
      pts: (z.points ?? []).map(toTuple),
    }))
    .filter((z) => z.pts.length >= 3);

  if (!valid.length) return FALLBACK_ZONES;

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const z of valid) {
    for (const [x, y] of z.pts) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  const span = Math.max(maxX - minX, maxY - minY, 1);
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;

  return valid.map((z) => ({
    id: z.id,
    pts: z.pts.map(([x, y]) => [((x - cx) / span) * 2.0, ((y - cy) / span) * 2.0]),
  }));
}

export function HudSpatialBackdrop({
  mode,
  theme,
  skinId,
  skinBg,
  activeChannel,
  channelIndex,
  zones,
  selectedZoneId,
}: HudSpatialBackdropProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const normZones = useMemo(() => normalizeZones(zones), [zones]);
  const horizonTopPct = CHANNEL_HORIZON_PCT[activeChannel] ?? 28;

  /* =========================================================================
   * MODE A (PRESERVED): Clean Isometric 3D Architectural Wireframe Field
   * ========================================================================= */
  useEffect(() => {
    if (mode !== 'wireframe') return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    let width = 0;
    let height = 0;
    let dpr = 1;
    let rafId = 0;
    let targetYaw = -0.62 + channelIndex * 0.05;
    let currentYaw = targetYaw;
    let targetPitch = 0.56;
    let currentPitch = targetPitch;
    let needsFrame = true;

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      width = Math.max(1, Math.round(rect.width));
      height = Math.max(1, Math.round(rect.height));
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      needsFrame = true;
      schedule();
    };

    const project = (
      x: number,
      y: number,
      z: number,
      yaw: number,
      pitch: number,
      scale: number,
      ox: number,
      oy: number,
    ) => {
      const cosY = Math.cos(yaw);
      const sinY = Math.sin(yaw);
      const rx = x * cosY - y * sinY;
      const ry = x * sinY + y * cosY;
      const sx = ox + rx * scale;
      const sy = oy + (ry * Math.sin(pitch) - z * Math.cos(pitch)) * scale;
      return [sx, sy] as const;
    };

    const draw = () => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const isDark = theme === 'dark';
      const { ink, accent } = readSkinCanvasTokens(canvas, isDark, skinBg);
      const gridColor = hexToRgba(ink, isDark ? 0.08 : 0.065, isDark ? 'rgba(238, 241, 246, 0.08)' : 'rgba(20, 24, 31, 0.065)');
      const axisColor = hexToRgba(accent, isDark ? 0.28 : 0.20, isDark ? 'rgba(122, 162, 247, 0.26)' : 'rgba(35, 86, 184, 0.18)');
      const wireFloor = hexToRgba(ink, isDark ? 0.20 : 0.15, isDark ? 'rgba(238, 241, 246, 0.20)' : 'rgba(20, 24, 31, 0.15)');
      const wireRoof = hexToRgba(ink, isDark ? 0.28 : 0.22, isDark ? 'rgba(238, 241, 246, 0.28)' : 'rgba(20, 24, 31, 0.22)');
      const wireCol = hexToRgba(ink, isDark ? 0.14 : 0.11, isDark ? 'rgba(238, 241, 246, 0.14)' : 'rgba(20, 24, 31, 0.11)');
      const activeStroke = hexToRgba(accent, isDark ? 0.62 : 0.52, isDark ? 'rgba(122, 162, 247, 0.58)' : 'rgba(35, 86, 184, 0.48)');
      const activeCol = hexToRgba(accent, isDark ? 0.34 : 0.28, isDark ? 'rgba(122, 162, 247, 0.32)' : 'rgba(35, 86, 184, 0.26)');

      const scale = Math.min(width, height) * 0.43;
      const ox = width * 0.57;
      const oy = height * 0.56;
      const wallH = 0.46;

      ctx.lineWidth = 1;
      ctx.strokeStyle = gridColor;
      ctx.beginPath();
      const gridSteps = 7;
      const extent = 2.3;
      for (let i = -gridSteps; i <= gridSteps; i++) {
        const v = (i / gridSteps) * extent;
        const [ax, ay] = project(v, -extent, 0, currentYaw, currentPitch, scale, ox, oy);
        const [bx, by] = project(v, extent, 0, currentYaw, currentPitch, scale, ox, oy);
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        const [cx, cy] = project(-extent, v, 0, currentYaw, currentPitch, scale, ox, oy);
        const [dx, dy] = project(extent, v, 0, currentYaw, currentPitch, scale, ox, oy);
        ctx.moveTo(cx, cy);
        ctx.lineTo(dx, dy);
      }
      ctx.stroke();

      ctx.strokeStyle = axisColor;
      ctx.beginPath();
      const [o0x, o0y] = project(0, 0, 0, currentYaw, currentPitch, scale, ox, oy);
      const [x1x, x1y] = project(extent * 1.15, 0, 0, currentYaw, currentPitch, scale, ox, oy);
      const [y1x, y1y] = project(0, extent * 1.15, 0, currentYaw, currentPitch, scale, ox, oy);
      const [z1x, z1y] = project(0, 0, 1.0, currentYaw, currentPitch, scale, ox, oy);
      ctx.moveTo(o0x, o0y);
      ctx.lineTo(x1x, x1y);
      ctx.moveTo(o0x, o0y);
      ctx.lineTo(y1x, y1y);
      ctx.moveTo(o0x, o0y);
      ctx.lineTo(z1x, z1y);
      ctx.stroke();

      for (const zone of normZones) {
        const isSelected = selectedZoneId != null && zone.id === selectedZoneId;
        const floorPts = zone.pts.map(([x, y]) => project(x, y, 0, currentYaw, currentPitch, scale, ox, oy));
        const roofPts = zone.pts.map(([x, y]) => project(x, y, wallH, currentYaw, currentPitch, scale, ox, oy));

        ctx.save();
        ctx.strokeStyle = isSelected ? activeCol : wireCol;
        ctx.lineWidth = isSelected ? 1.25 : 1;
        if (isSelected) ctx.setLineDash([4, 4]);
        ctx.beginPath();
        for (let i = 0; i < floorPts.length; i++) {
          ctx.moveTo(floorPts[i][0], floorPts[i][1]);
          ctx.lineTo(roofPts[i][0], roofPts[i][1]);
        }
        ctx.stroke();
        ctx.restore();

        ctx.strokeStyle = isSelected ? activeStroke : wireFloor;
        ctx.lineWidth = isSelected ? 1.35 : 1;
        ctx.beginPath();
        floorPts.forEach(([px, py], idx) => (idx === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py)));
        ctx.closePath();
        ctx.stroke();

        ctx.strokeStyle = isSelected ? activeStroke : wireRoof;
        ctx.lineWidth = isSelected ? 1.45 : 1;
        ctx.beginPath();
        roofPts.forEach(([px, py], idx) => (idx === 0 ? ctx.moveTo(px, py) : ctx.lineTo(px, py)));
        ctx.closePath();
        ctx.stroke();

        if (isSelected && roofPts.length > 0) {
          ctx.strokeStyle = activeStroke;
          ctx.lineWidth = 1;
          for (const [rx, ry] of roofPts) {
            ctx.beginPath();
            ctx.moveTo(rx - 4, ry);
            ctx.lineTo(rx + 4, ry);
            ctx.moveTo(rx, ry - 4);
            ctx.lineTo(rx, ry + 4);
            ctx.stroke();
          }
        }
      }
    };

    const tick = () => {
      rafId = 0;
      const dy = targetYaw - currentYaw;
      const dp = targetPitch - currentPitch;
      if (!prefersReduced && (Math.abs(dy) > 0.0005 || Math.abs(dp) > 0.0005)) {
        currentYaw += dy * 0.08;
        currentPitch += dp * 0.08;
        draw();
        rafId = window.requestAnimationFrame(tick);
      } else {
        currentYaw = targetYaw;
        currentPitch = targetPitch;
        if (needsFrame) {
          needsFrame = false;
          draw();
        }
      }
    };

    const schedule = () => {
      if (!rafId) rafId = window.requestAnimationFrame(tick);
    };

    const onPointerMove = (ev: PointerEvent) => {
      if (prefersReduced || width <= 0 || height <= 0) return;
      const nx = (ev.clientX / width) * 2 - 1;
      const ny = (ev.clientY / height) * 2 - 1;
      targetYaw = -0.62 + channelIndex * 0.05 + nx * 0.095;
      targetPitch = 0.56 + ny * 0.04;
      needsFrame = true;
      schedule();
    };

    resize();
    window.addEventListener('resize', resize);
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    return () => {
      window.removeEventListener('resize', resize);
      window.removeEventListener('pointermove', onPointerMove);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [mode, theme, skinId, skinBg, channelIndex, normZones, selectedZoneId]);

  /* =========================================================================
   * MODE DEFAULT (SIMPLIFIED): Clean 2D Architectural Drafting Grid
   * - Crisp static 24px minor / 120px major D65 neutral coordinate grid
   * - Precision 5px "+" registration crosses at major intersections
   * - Zero 3D visual noise, zero idle animation CPU cost
   * ========================================================================= */
  useEffect(() => {
    if (mode !== 'grid') return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const draw = () => {
      const rect = canvas.getBoundingClientRect();
      const width = Math.max(1, Math.round(rect.width));
      const height = Math.max(1, Math.round(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const isDark = theme === 'dark';
      const { ink, accent } = readSkinCanvasTokens(canvas, isDark, skinBg);
      const minorColor = hexToRgba(ink, isDark ? 0.045 : 0.045, isDark ? 'rgba(240, 238, 232, 0.042)' : 'rgba(20, 21, 24, 0.042)');
      const majorColor = hexToRgba(ink, isDark ? 0.10 : 0.095, isDark ? 'rgba(240, 238, 232, 0.095)' : 'rgba(20, 21, 24, 0.092)');
      const crossColor = hexToRgba(accent, isDark ? 0.34 : 0.30, isDark ? 'rgba(240, 238, 232, 0.24)' : 'rgba(20, 21, 24, 0.24)');

      const step = 24;
      const majorEvery = 5; // 120px major module
      const offsetX = 16;
      const offsetY = 16;

      // Minor hairline grid
      ctx.lineWidth = 1;
      ctx.strokeStyle = minorColor;
      ctx.beginPath();
      for (let x = offsetX; x < width; x += step) {
        const idx = Math.round((x - offsetX) / step);
        if (idx % majorEvery === 0) continue;
        const px = Math.floor(x) + 0.5;
        ctx.moveTo(px, 0);
        ctx.lineTo(px, height);
      }
      for (let y = offsetY; y < height; y += step) {
        const idx = Math.round((y - offsetY) / step);
        if (idx % majorEvery === 0) continue;
        const py = Math.floor(y) + 0.5;
        ctx.moveTo(0, py);
        ctx.lineTo(width, py);
      }
      ctx.stroke();

      // Major hairline grid
      ctx.strokeStyle = majorColor;
      ctx.beginPath();
      for (let x = offsetX; x < width; x += step * majorEvery) {
        const px = Math.floor(x) + 0.5;
        ctx.moveTo(px, 0);
        ctx.lineTo(px, height);
      }
      for (let y = offsetY; y < height; y += step * majorEvery) {
        const py = Math.floor(y) + 0.5;
        ctx.moveTo(0, py);
        ctx.lineTo(width, py);
      }
      ctx.stroke();

      // Precision 4px "+" registration crosses at major grid intersections
      ctx.strokeStyle = crossColor;
      ctx.beginPath();
      const arm = 4;
      for (let x = offsetX; x < width; x += step * majorEvery) {
        const px = Math.floor(x) + 0.5;
        for (let y = offsetY; y < height; y += step * majorEvery) {
          const py = Math.floor(y) + 0.5;
          ctx.moveTo(px - arm, py);
          ctx.lineTo(px + arm, py);
          ctx.moveTo(px, py - arm);
          ctx.lineTo(px, py + arm);
        }
      }
      ctx.stroke();
    };

    draw();
    window.addEventListener('resize', draw);
    return () => {
      window.removeEventListener('resize', draw);
    };
  }, [mode, theme, skinId, skinBg]);

  /* =========================================================================
   * MODE C (REBUILT): Real Cylindrical Fresnel Fluted Glass Optical Refraction
   * - True architectural reeded/fluted polycarbonate cylindrical ribs
   * - Neutral D65 optical chamber: warm gallery daylight column refracted
   *   against cool-silver architectural ribs & neutral Fresnel catchlights
   * ========================================================================= */
  useEffect(() => {
    if (mode !== 'fluted') return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const prefersReduced =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    let width = 0;
    let height = 0;
    let dpr = 1;
    let rafId = 0;
    let targetLightX = 0.42;
    let currentLightX = 0.42;
    let targetLightY = 0.36;
    let currentLightY = 0.36;
    let needsFrame = true;

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      width = Math.max(1, Math.round(rect.width));
      height = Math.max(1, Math.round(rect.height));
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      needsFrame = true;
      schedule();
    };

    const draw = () => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      const isDark = theme === 'dark';

      // 1. Skin-faithful architectural chamber tone (honors all 10 [data-skin] palettes)
      const { ink, plaster, accent } = readSkinCanvasTokens(canvas, isDark, skinBg);
      ctx.fillStyle = plaster;
      ctx.fillRect(0, 0, width, height);

      // 2. Render each cylindrical glass flute (ribPitch = 28px architectural reeded glass)
      const ribPitch = 28;
      const ribCount = Math.ceil(width / ribPitch) + 1;
      const horizonY = (horizonTopPct / 100) * height;
      const lightPx = currentLightX * width;
      const lightPy = currentLightY * height;

      for (let i = 0; i < ribCount; i++) {
        const x0 = i * ribPitch;
        const ribCenter = x0 + ribPitch * 0.5;
        const distNorm = (ribCenter - lightPx) / Math.max(width * 0.55, 1);
        const angleFactor = Math.max(-1, Math.min(1, distNorm));
        const proximity = Math.max(0, 1 - Math.abs(distNorm) * 0.92);

        // Refracted warm gallery daylight beam shifting vertically per flute
        const refractedShift = Math.sin(i * 0.24 + currentLightX * 3.2) * 34;
        const beamY = horizonY + refractedShift;
        const beamH = 120 + proximity * 140;

        const colLuminance = isDark
          ? 0.032 + proximity * 0.085
          : 0.26 + proximity * 0.34;
        ctx.fillStyle = isDark
          ? `rgba(218, 188, 152, ${colLuminance.toFixed(3)})`
          : `rgba(255, 249, 240, ${colLuminance.toFixed(3)})`;
        ctx.fillRect(x0 + 3, beamY - beamH * 0.5, ribPitch - 6, beamH);

        // Counterbalancing skin-accented structural diagonal refracted through flute step
        const diagY = height * (0.25 + (i / ribCount) * 0.45) - (lightPy - height * 0.5) * 0.18;
        ctx.fillStyle = hexToRgba(
          accent,
          isDark ? 0.04 + proximity * 0.08 : 0.035 + proximity * 0.045,
          isDark ? `rgba(142, 176, 200, ${(0.035 + proximity * 0.075).toFixed(3)})` : `rgba(68, 86, 104, ${(0.035 + proximity * 0.04).toFixed(3)})`,
        );
        ctx.fillRect(x0 + 4, diagY, ribPitch - 8, 56);

        // Cylindrical Fresnel Optical Shading across the 28px glass cylinder cross-section
        const g = ctx.createLinearGradient(x0, 0, x0 + ribPitch, 0);
        const specPos = Math.max(0.18, Math.min(0.76, 0.32 - angleFactor * 0.16));

        if (isDark) {
          g.addColorStop(0.0, 'rgba(0, 0, 0, 0.70)');
          g.addColorStop(0.08, 'rgba(214, 224, 234, 0.11)');
          g.addColorStop(Math.max(0.12, specPos - 0.08), 'rgba(14, 15, 18, 0.24)');
          g.addColorStop(specPos, `rgba(232, 234, 236, ${(0.14 + proximity * 0.20).toFixed(3)})`);
          g.addColorStop(Math.min(0.88, specPos + 0.12), 'rgba(11, 12, 14, 0.32)');
          g.addColorStop(0.92, 'rgba(216, 180, 134, 0.075)');
          g.addColorStop(1.0, 'rgba(0, 0, 0, 0.76)');
        } else {
          g.addColorStop(0.0, 'rgba(22, 23, 26, 0.16)');
          g.addColorStop(0.07, 'rgba(255, 255, 255, 0.78)');
          g.addColorStop(Math.max(0.12, specPos - 0.08), 'rgba(214, 213, 208, 0.14)');
          g.addColorStop(specPos, `rgba(255, 255, 255, ${(0.60 + proximity * 0.32).toFixed(3)})`);
          g.addColorStop(Math.min(0.88, specPos + 0.14), 'rgba(104, 108, 114, 0.13)');
          g.addColorStop(0.93, 'rgba(255, 252, 246, 0.44)');
          g.addColorStop(1.0, 'rgba(22, 23, 26, 0.19)');
        }
        ctx.fillStyle = g;
        ctx.fillRect(x0, 0, ribPitch, height);

        // Razor-crisp optical flute seam highlight
        ctx.fillStyle = isDark ? 'rgba(232, 234, 236, 0.10)' : 'rgba(255, 255, 255, 0.72)';
        ctx.fillRect(x0 + 1, 0, 1, height);
      }

      // 3. Sharp Optical Horizon Datum Cutting Through the Fluted Glass
      ctx.fillStyle = hexToRgba(ink, isDark ? 0.26 : 0.20, isDark ? 'rgba(238, 241, 246, 0.26)' : 'rgba(22, 23, 26, 0.20)');
      ctx.fillRect(0, Math.round(horizonY), width, 1);
      // Skin-accented edge registration notch on right perimeter
      ctx.fillStyle = accent;
      ctx.fillRect(width - 26, Math.round(horizonY) - 1, 26, 3);
    };

    const tick = () => {
      rafId = 0;
      const dx = targetLightX - currentLightX;
      const dy = targetLightY - currentLightY;
      if (!prefersReduced && (Math.abs(dx) > 0.001 || Math.abs(dy) > 0.001)) {
        currentLightX += dx * 0.09;
        currentLightY += dy * 0.09;
        draw();
        rafId = window.requestAnimationFrame(tick);
      } else {
        currentLightX = targetLightX;
        currentLightY = targetLightY;
        if (needsFrame) {
          needsFrame = false;
          draw();
        }
      }
    };

    const schedule = () => {
      if (!rafId) rafId = window.requestAnimationFrame(tick);
    };

    const onPointerMove = (ev: PointerEvent) => {
      if (prefersReduced || width <= 0 || height <= 0) return;
      targetLightX = ev.clientX / width;
      targetLightY = ev.clientY / height;
      needsFrame = true;
      schedule();
    };

    resize();
    window.addEventListener('resize', resize);
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    return () => {
      window.removeEventListener('resize', resize);
      window.removeEventListener('pointermove', onPointerMove);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [mode, theme, skinId, skinBg, horizonTopPct]);

  return (
    <div className={`dt-hud-backdrop is-${mode}`} aria-hidden="true">
      <canvas ref={canvasRef} className={`dt-hud-canvas is-${mode}`} />
    </div>
  );
}
