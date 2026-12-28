import { useEffect, useRef } from 'react';

type RawPoint = readonly [number, number] | { x: number; y: number };

export type HudVisualMode = 'grid' | 'dots' | 'solid';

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
  activeChannel?: string;
  channelIndex?: number;
  zones?: readonly HudSpatialZone[];
  selectedZoneId?: string | null;
}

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

function readSkinCanvasTokens(el: HTMLElement, isDark: boolean) {
  const cs = window.getComputedStyle(el);
  const ink = cs.getPropertyValue('--ink').trim() || (isDark ? '#eef1f6' : '#14181f');
  const accent = cs.getPropertyValue('--cobalt').trim() || (isDark ? '#49c598' : '#0a8b64');
  return { ink, accent };
}

export function HudSpatialBackdrop({
  mode,
  theme,
  skinId,
  skinBg,
}: HudSpatialBackdropProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (mode === 'solid') return;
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
      const { ink, accent } = readSkinCanvasTokens(canvas, isDark);

      const step = 24;
      const majorEvery = 5; // 120px major module
      const offsetX = 16;
      const offsetY = 16;

      if (mode === 'grid') {
        const minorColor = hexToRgba(
          ink,
          isDark ? 0.045 : 0.045,
          isDark ? 'rgba(240, 238, 232, 0.042)' : 'rgba(20, 21, 24, 0.042)',
        );
        const majorColor = hexToRgba(
          ink,
          isDark ? 0.1 : 0.095,
          isDark ? 'rgba(240, 238, 232, 0.095)' : 'rgba(20, 21, 24, 0.092)',
        );
        const crossColor = hexToRgba(
          accent,
          isDark ? 0.34 : 0.3,
          isDark ? 'rgba(240, 238, 232, 0.24)' : 'rgba(20, 21, 24, 0.24)',
        );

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
        return;
      }

      if (mode === 'dots') {
        const minorDot = hexToRgba(
          ink,
          isDark ? 0.16 : 0.16,
          isDark ? 'rgba(240, 238, 232, 0.16)' : 'rgba(20, 21, 24, 0.16)',
        );
        const majorDot = hexToRgba(
          accent,
          isDark ? 0.48 : 0.44,
          isDark ? 'rgba(73, 197, 152, 0.46)' : 'rgba(10, 139, 100, 0.42)',
        );

        // Minor architectural coordinate dots (24px pitch)
        ctx.fillStyle = minorDot;
        ctx.beginPath();
        for (let x = offsetX, ix = 0; x < width; x += step, ix++) {
          for (let y = offsetY, iy = 0; y < height; y += step, iy++) {
            if (ix % majorEvery === 0 && iy % majorEvery === 0) continue;
            const px = Math.floor(x) + 0.5;
            const py = Math.floor(y) + 0.5;
            ctx.moveTo(px + 0.9, py);
            ctx.arc(px, py, 0.9, 0, Math.PI * 2);
          }
        }
        ctx.fill();

        // Major 120px accent datum nodes
        ctx.fillStyle = majorDot;
        ctx.beginPath();
        for (let x = offsetX; x < width; x += step * majorEvery) {
          const px = Math.floor(x) + 0.5;
          for (let y = offsetY; y < height; y += step * majorEvery) {
            const py = Math.floor(y) + 0.5;
            ctx.moveTo(px + 1.65, py);
            ctx.arc(px, py, 1.65, 0, Math.PI * 2);
          }
        }
        ctx.fill();
      }
    };

    draw();
    window.addEventListener('resize', draw);
    return () => {
      window.removeEventListener('resize', draw);
    };
  }, [mode, theme, skinId, skinBg]);

  if (mode === 'solid') {
    return <div className="dt-hud-backdrop is-solid" aria-hidden="true" />;
  }

  return (
    <div className={`dt-hud-backdrop is-${mode}`} aria-hidden="true">
      <canvas ref={canvasRef} className={`dt-hud-canvas is-${mode}`} />
    </div>
  );
}
