import { useId } from 'react';
import type { SampleMaterial, SampleZone } from './sampleData';

/** Procedural tactile surface tile (zero external images needed) */
export function MaterialTextureTile({
  kind,
  size = 56,
  className = '',
  style,
}: {
  kind: SampleMaterial['swatchKind'];
  size?: number;
  className?: string;
  style?: React.CSSProperties;
}) {
  const uid = useId().replace(/:/g, '');
  const noiseId = `tex-${uid}`;

  if (kind === 'travertine') {
    return (
      <svg width={size} height={size} viewBox="0 0 64 64" className={className} style={style} aria-hidden="true">
        <defs>
          <linearGradient id={`${noiseId}-g`} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#E4DFD4" />
            <stop offset="55%" stopColor="#D7D0C3" />
            <stop offset="100%" stopColor="#CBBFA9" />
          </linearGradient>
        </defs>
        <rect width="64" height="64" fill={`url(#${noiseId}-g)`} />
        <path d="M0 16 Q22 13 64 18 M0 31 Q34 35 64 29 M0 47 Q28 43 64 49" stroke="#B7AD9A" strokeWidth="1.2" fill="none" opacity="0.65" />
        <ellipse cx="18" cy="22" rx="4.5" ry="1.1" fill="#ADA28E" opacity="0.55" />
        <ellipse cx="44" cy="40" rx="5.5" ry="1.2" fill="#A69A86" opacity="0.5" />
        <ellipse cx="32" cy="11" rx="3" ry="0.9" fill="#9D927E" opacity="0.45" />
      </svg>
    );
  }

  if (kind === 'microcement') {
    return (
      <svg width={size} height={size} viewBox="0 0 64 64" className={className} style={style} aria-hidden="true">
        <defs>
          <filter id={noiseId}>
            <feTurbulence type="fractalNoise" baseFrequency="0.14" numOctaves="3" seed="11" />
            <feColorMatrix type="matrix" values="0 0 0 0 0.72  0 0 0 0 0.74  0 0 0 0 0.76  0 0 0 0.38 0" />
          </filter>
        </defs>
        <rect width="64" height="64" fill="#C2C6CA" />
        <circle cx="14" cy="20" r="22" fill="#D5D8DC" opacity="0.55" />
        <circle cx="48" cy="46" r="24" fill="#AEB3B8" opacity="0.45" />
        <rect width="64" height="64" filter={`url(#${noiseId})`} />
      </svg>
    );
  }

  if (kind === 'quartz') {
    return (
      <svg width={size} height={size} viewBox="0 0 64 64" className={className} style={style} aria-hidden="true">
        <rect width="64" height="64" fill="#AFB3B8" />
        <rect x="0" y="0" width="64" height="64" fill="#9DA2A8" opacity="0.35" />
        {[
          [11, 14, '#7E848C'],
          [26, 9, '#DCDFE2'],
          [42, 22, '#737981'],
          [18, 39, '#E2E4E7'],
          [50, 44, '#6E747C'],
          [34, 52, '#7C828A'],
          [9, 54, '#8E939B'],
          [53, 13, '#CFD3D7'],
        ].map(([x, y, c], i) => (
          <circle key={i} cx={Number(x)} cy={Number(y)} r="1.4" fill={String(c)} opacity="0.8" />
        ))}
      </svg>
    );
  }

  // oak
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" className={className} style={style} aria-hidden="true">
      <defs>
        <linearGradient id={`${noiseId}-oak`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#D7BC97" />
          <stop offset="100%" stopColor="#C4A47C" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" fill={`url(#${noiseId}-oak)`} />
      {[8, 17, 25, 36, 46, 55].map((y, idx) => (
        <path
          key={y}
          d={`M0 ${y} Q24 ${y + (idx % 2 ? 2.5 : -2.5)} 64 ${y + 0.6}`}
          stroke="#A68259"
          strokeWidth="0.95"
          fill="none"
          opacity="0.58"
        />
      ))}
      <line x1="0" y1="32" x2="64" y2="32" stroke="#9B7750" strokeWidth="0.65" opacity="0.5" />
    </svg>
  );
}

/** Shared zone geometry polygons in a clean 360x240 architectural floorplan viewBox */
const PLAN_RECTS: Record<string, { x: number; y: number; w: number; h: number; label: string }> = {
  'zn-01': { x: 46, y: 36, w: 150, h: 112, label: 'ZN-01 展厅主区' },
  'zn-02': { x: 196, y: 36, w: 116, h: 76, label: 'ZN-02 洽谈室' },
  'zn-03': { x: 196, y: 112, w: 116, h: 92, label: 'ZN-03 走廊过渡' },
  'zn-04': { x: 46, y: 148, w: 150, h: 56, label: 'ZN-04 接待前厅' },
};

/* --------------------------------------------------------------------------
 * SAMPLE A PLAN — Swiss Klein-Blue Halftone Plan + 2.5D Projection
 * -------------------------------------------------------------------------- */
export function SwissHalftonePlan({
  zones,
  activeZoneId,
  onSelectZone,
  mode25D = false,
  spliceRatio = 0.32,
}: {
  zones: SampleZone[];
  activeZoneId: string;
  onSelectZone: (id: string) => void;
  mode25D?: boolean;
  spliceRatio?: number;
}) {
  const uid = useId().replace(/:/g, '');
  const active = zones.find((z) => z.id === activeZoneId) ?? zones[0];
  const activeRect = PLAN_RECTS[active.id] ?? PLAN_RECTS['zn-01'];

  if (mode25D) {
    return (
      <svg viewBox="0 0 380 250" className="sample-plan-svg">
        {/* Clean orthographic axonometric extrusion */}
        <g transform="translate(190, 132)">
          {/* Base architectural footprint */}
          <polygon points="-130,0 0,-68 130,0 0,68" fill="#F6F7FA" stroke="#1B1C20" strokeWidth="1.5" />
          {/* Active zone highlight plane */}
          <polygon
            points="-120,-2 0,-62 18,-53 -102,8"
            fill="#0E2DF2"
            fillOpacity={active.id === 'zn-01' ? '0.16' : '0.07'}
            stroke="#0E2DF2"
            strokeWidth={active.id === 'zn-01' ? '1.6' : '0.8'}
          />
          <polygon
            points="-102,8 18,-53 116,-2 -4,60"
            fill={active.id === 'zn-01' ? '#0E2DF2' : '#EEEFF4'}
            fillOpacity={active.id === 'zn-01' ? '0.18' : '0.9'}
            stroke="#1B1C20"
            strokeWidth="1.1"
            style={{ cursor: 'pointer' }}
            onClick={() => onSelectZone('zn-01')}
          />
          {/* Back structural walls */}
          <polygon points="-130,0 -130,-74 0,-142 0,-68" fill="#FFFFFF" stroke="#1B1C20" strokeWidth="1.5" />
          <polygon points="0,-68 0,-142 130,-74 130,0" fill="#EEEFF4" stroke="#1B1C20" strokeWidth="1.5" />
          {/* Klein blue focal datum edge */}
          <line x1="-130" y1="-74" x2="0" y2="-142" stroke="#0E2DF2" strokeWidth="2" />
          <line x1="-130" y1="0" x2="0" y2="68" stroke="#0E2DF2" strokeWidth="1.8" />
          <text x="-8" y="8" textAnchor="middle" fill="#0E2DF2" fontSize="11" fontFamily="JBM, monospace" fontWeight="600">
            {active.code} · {active.areaM2} m² (ISO)
          </text>
          <text x="-112" y="-78" fill="#6B7080" fontSize="9.5" fontFamily="JBM, monospace">+3.20m</text>
        </g>
      </svg>
    );
  }

  return (
    <svg viewBox="0 0 360 240" className="sample-plan-svg" role="img" aria-label="瑞士风格空间平面图">
      <defs>
        <pattern id={`dots-${uid}`} width="5" height="5" patternUnits="userSpaceOnUse">
          <circle cx="2.5" cy="2.5" r="0.95" fill="#1B1C20" fillOpacity="0.48" />
        </pattern>
        <pattern id={`diag-${uid}`} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <line x1="0" y1="0" x2="0" y2="6" stroke="#0E2DF2" strokeWidth="1.1" strokeOpacity="0.35" />
        </pattern>
      </defs>

      {/* Registration crosshairs */}
      {[36, 196, 312].map((cx) =>
        [24, 218].map((cy) => (
          <g key={`${cx}-${cy}`} stroke="#9BA1B0" strokeWidth="0.9">
            <line x1={cx - 4} y1={cy} x2={cx + 4} y2={cy} />
            <line x1={cx} y1={cy - 4} x2={cx} y2={cy + 4} />
          </g>
        )),
      )}

      {/* Interactive Zone Polygons */}
      {zones.map((z) => {
        const r = PLAN_RECTS[z.id];
        if (!r) return null;
        const isActive = z.id === activeZoneId;
        const splitX = r.x + r.w * (1 - spliceRatio);
        return (
          <g key={z.id} onClick={() => onSelectZone(z.id)} style={{ cursor: 'pointer' }}>
            <rect
              x={r.x}
              y={r.y}
              width={r.w}
              height={r.h}
              fill={isActive ? `url(#dots-${uid})` : '#FFFFFF'}
              stroke={isActive ? '#0E2DF2' : '#1B1C20'}
              strokeWidth={isActive ? 2.2 : 1.4}
            />
            {isActive && z.spliceMaterialId && (
              <>
                <rect x={splitX} y={r.y} width={r.x + r.w - splitX} height={r.h} fill={`url(#diag-${uid})`} />
                <line x1={splitX} y1={r.y} x2={splitX} y2={r.y + r.h} stroke="#0E2DF2" strokeWidth="1.4" strokeDasharray="3 2" />
              </>
            )}
            <rect
              x={r.x + 8}
              y={r.y + r.h - 24}
              width={86}
              height={16}
              fill={isActive ? '#0E2DF2' : '#EEEFF4'}
              stroke={isActive ? '#0E2DF2' : '#CBD0DA'}
              strokeWidth="0.8"
            />
            <text
              x={r.x + 13}
              y={r.y + r.h - 13}
              fill={isActive ? '#FFFFFF' : '#1B1C20'}
              fontSize="8.8"
              fontFamily="JBM, monospace"
              fontWeight="600"
            >
              {z.code} · {z.areaM2}m²
            </text>
          </g>
        );
      })}

      {/* Outer crisp architectural wall thickness */}
      <rect x="46" y="36" width="266" height="168" fill="none" stroke="#1B1C20" strokeWidth="2.6" pointerEvents="none" />
      {/* Door swing arcs */}
      <path d="M 196 140 A 18 18 0 0 1 178 122 L 196 122" fill="none" stroke="#1B1C20" strokeWidth="0.9" />
      <path d="M 118 204 A 22 22 0 0 0 140 182 L 118 182" fill="none" stroke="#0E2DF2" strokeWidth="1" />

      {/* Active Dimension Readout */}
      <g>
        <line x1={activeRect.x + 6} y1={activeRect.y + 16} x2={activeRect.x + activeRect.w - 6} y2={activeRect.y + 16} stroke="#0E2DF2" strokeWidth="1" />
        <rect x={activeRect.x + activeRect.w / 2 - 28} y={activeRect.y + 8} width="56" height="15" fill="#FFFFFF" stroke="#0E2DF2" strokeWidth="0.8" />
        <text x={activeRect.x + activeRect.w / 2} y={activeRect.y + 18.5} textAnchor="middle" fill="#0E2DF2" fontSize="9.5" fontFamily="JBM, monospace" fontWeight="600">
          {active.widthM.toFixed(2)} m →
        </text>
      </g>
    </svg>
  );
}

/* --------------------------------------------------------------------------
 * SAMPLE B PLAN LEFT — Emerald Poché Architectural Plan (Ref #07)
 * -------------------------------------------------------------------------- */
export function EmeraldPochePlan({
  zones,
  activeZoneId,
  onSelectZone,
}: {
  zones: SampleZone[];
  activeZoneId: string;
  onSelectZone: (id: string) => void;
}) {
  const uid = useId().replace(/:/g, '');
  const axisX = [
    { label: 'A', x: 56 },
    { label: 'B', x: 196 },
    { label: 'C', x: 312 },
  ];
  const axisY = [
    { label: '1', y: 40 },
    { label: '2', y: 112 },
    { label: '3', y: 148 },
    { label: '4', y: 204 },
  ];

  return (
    <svg viewBox="0 0 360 245" className="sample-plan-svg" role="img" aria-label="翡翠绿墙体剖切建筑平面图">
      <defs>
        <filter id={`wallshadow-${uid}`} x="-10%" y="-10%" width="130%" height="130%">
          <feDropShadow dx="3" dy="4" stdDeviation="2.5" floodColor="#183A2A" floodOpacity="0.14" />
        </filter>
      </defs>

      {/* Axis grid lines + circle bubbles */}
      {axisX.map((a) => (
        <g key={a.label}>
          <line x1={a.x} y1="22" x2={a.x} y2="226" stroke="#C5C7C2" strokeWidth="0.8" strokeDasharray="3 3" />
          <circle cx={a.x} cy="15" r="8" fill="#EFEFEF" stroke="#8C908B" strokeWidth="0.9" />
          <text x={a.x} y="18.5" textAnchor="middle" fill="#4E514D" fontSize="9" fontFamily="JBM, monospace">{a.label}</text>
        </g>
      ))}
      {axisY.map((a) => (
        <g key={a.label}>
          <line x1="30" y1={a.y} x2="334" y2={a.y} stroke="#C5C7C2" strokeWidth="0.8" strokeDasharray="3 3" />
          <circle cx="20" cy={a.y} r="8" fill="#EFEFEF" stroke="#8C908B" strokeWidth="0.9" />
          <text x="20" y={a.y + 3.2} textAnchor="middle" fill="#4E514D" fontSize="9" fontFamily="JBM, monospace">{a.label}</text>
        </g>
      ))}

      {/* Clickable Rooms */}
      {zones.map((z, idx) => {
        const r = PLAN_RECTS[z.id];
        if (!r) return null;
        const on = z.id === activeZoneId;
        return (
          <g key={z.id} onClick={() => onSelectZone(z.id)} style={{ cursor: 'pointer' }}>
            <rect
              x={r.x}
              y={r.y}
              width={r.w}
              height={r.h}
              fill={on ? '#DCEAE2' : '#E7E8E5'}
              stroke={on ? '#1B7D50' : 'transparent'}
              strokeWidth="1.5"
            />
            {/* Minimal architectural furniture hint */}
            {idx === 0 && (
              <g stroke="#B8BEB9" strokeWidth="0.9" fill="#F2F3F0">
                <rect x={r.x + 24} y={r.y + 28} width="64" height="36" />
                <rect x={r.x + 106} y={r.y + 24} width="26" height="58" />
              </g>
            )}
            <circle cx={r.x + r.w / 2 - 22} cy={r.y + r.h / 2 - 2} r="8.5" fill={on ? '#1B7D50' : '#FFFFFF'} stroke="#1B7D50" strokeWidth="1" />
            <text x={r.x + r.w / 2 - 22} y={r.y + r.h / 2 + 1.5} textAnchor="middle" fill={on ? '#FFFFFF' : '#1B7D50'} fontSize="9" fontFamily="JBM, monospace" fontWeight="600">
              {idx + 1}
            </text>
            <text x={r.x + r.w / 2 + 12} y={r.y + r.h / 2 + 1.5} textAnchor="middle" fill="#1B1B1B" fontSize="10.5" fontWeight={on ? '600' : '400'}>
              {z.name}
            </text>
            <text x={r.x + r.w / 2 + 2} y={r.y + r.h / 2 + 15} textAnchor="middle" fill="#686764" fontSize="9.5" fontFamily="JBM, monospace">
              {z.areaM2}m²
            </text>
          </g>
        );
      })}

      {/* Vivid Emerald Architectural Wall Poché overlay */}
      <g fill="#1B7D50" filter={`url(#wallshadow-${uid})`} pointerEvents="none">
        {/* Outer frame */}
        <path
          fillRule="evenodd"
          d="M42,32 H316 V208 H42 Z M50,40 V200 H308 V40 Z"
        />
        {/* Interior structural partitions */}
        <rect x="193" y="40" width="6" height="160" />
        <rect x="50" y="145" width="146" height="6" />
        <rect x="196" y="109" width="112" height="6" />
      </g>
    </svg>
  );
}

/* --------------------------------------------------------------------------
 * SAMPLE B PLAN RIGHT — Graphic B&W Axonometric + Signal Vermilion Plane (Ref #08)
 * -------------------------------------------------------------------------- */
export function GraphicAxonSection({
  zones,
  activeZoneId,
  onSelectZone,
}: {
  zones: SampleZone[];
  activeZoneId: string;
  onSelectZone: (id: string) => void;
}) {
  const activeIdx = Math.max(0, zones.findIndex((z) => z.id === activeZoneId));
  const numStr = String(activeIdx + 1).padStart(2, '0');

  return (
    <svg viewBox="0 0 380 250" className="sample-plan-svg" role="img" aria-label="黑白高对比建筑轴测剖切">
      <text x="12" y="18" fill="#1B1B1B" fontSize="10" fontFamily="JBM, monospace" letterSpacing="1.2">
        SECTION A // AXONOMETRIC
      </text>

      <g transform="translate(192, 146) scale(0.86)">
        {/* Isometric slab depth */}
        <polygon points="-132,6 0,74 132,6 132,16 0,84 -132,16" fill="#161618" />
        {/* Floor deck */}
        <polygon points="-132,6 0,-64 132,6 0,74" fill="#FFFFFF" stroke="#161618" strokeWidth="1.6" />

        {/* Back upper left + upper right black/white cutaway walls */}
        <polygon points="-132,6 -132,-68 0,-138 0,-64" fill="#FFFFFF" stroke="#161618" strokeWidth="1.8" />
        <polygon points="0,-64 0,-138 132,-68 132,6" fill="#161618" stroke="#161618" strokeWidth="1.8" />

        {/* Inner dark architectural stairwell/partition block */}
        <polygon points="10,-58 64,-30 64,-90 10,-118" fill="#FFFFFF" stroke="#161618" strokeWidth="1.4" />
        <polygon points="-18,-36 32,-10 32,-60 -18,-86" fill="#161618" />
        {/* Graphic diagonal steps in right room */}
        <path d="M50,-16 L84,2 M56,-10 L90,8 M62,-4 L96,14" stroke="#FFFFFF" strokeWidth="1.2" opacity="0.7" />

        {/* Clickable Floor Zones in Axonometric (Vermilion highlights active zone) */}
        {/* ZN-01 Main Exhibition Hall (Front-Left quadrant) */}
        <polygon
          points="-126,6 -8,-56 42,-28 -76,34"
          fill={activeZoneId === 'zn-01' ? '#F04608' : '#F4F4F2'}
          stroke="#161618"
          strokeWidth="1.2"
          style={{ cursor: 'pointer' }}
          onClick={() => onSelectZone('zn-01')}
        />
        {/* ZN-02 Meeting Room (Back-Right) */}
        <polygon
          points="0,-60 72,-22 124,6 52,-32"
          fill={activeZoneId === 'zn-02' ? '#F04608' : '#EAEAE7'}
          stroke="#161618"
          strokeWidth="1.2"
          style={{ cursor: 'pointer' }}
          onClick={() => onSelectZone('zn-02')}
        />
        {/* ZN-03 Corridor */}
        <polygon
          points="-32,12 42,-28 84,-6 10,34"
          fill={activeZoneId === 'zn-03' ? '#F04608' : '#DFDFDC'}
          stroke="#161618"
          strokeWidth="1.2"
          style={{ cursor: 'pointer' }}
          onClick={() => onSelectZone('zn-03')}
        />
        {/* ZN-04 Reception Lobby */}
        <polygon
          points="-74,34 0,-5 68,31 -4,69"
          fill={activeZoneId === 'zn-04' ? '#F04608' : '#F4F4F2'}
          stroke="#161618"
          strokeWidth="1.2"
          style={{ cursor: 'pointer' }}
          onClick={() => onSelectZone('zn-04')}
        />
      </g>

      {/* Bottom-left circular (↗ A) marker from Ref #08 */}
      <g transform="translate(18, 214)">
        <circle cx="11" cy="0" r="11" fill="#F04608" />
        <path d="M7.5 3.5 L14.5 -3.5 M14.5 -3.5 H9.5 M14.5 -3.5 V1.5" stroke="#FFFFFF" strokeWidth="1.6" fill="none" />
        <text x="29" y="5" fill="#1B1B1B" fontSize="15" fontWeight="700" fontFamily="JBM, monospace">A</text>
      </g>

      {/* Bottom-right giant hollow architectural index numeral */}
      <text
        x="366"
        y="224"
        textAnchor="end"
        fill="none"
        stroke="#1B1B1B"
        strokeWidth="1.35"
        fontSize="44"
        fontWeight="700"
        fontFamily="BarlowC, sans-serif"
        letterSpacing="2"
      >
        {numStr}
      </text>
    </svg>
  );
}

/* --------------------------------------------------------------------------
 * SAMPLE C PLAN — Isometric Cyber-Mesh Wireframe w/ Mint-Cyan Hatch (Ref #01 + #10)
 * -------------------------------------------------------------------------- */
export function CyberIsometricWireframe({
  zones,
  activeZoneId,
  onSelectZone,
  viewMode = 'iso',
}: {
  zones: SampleZone[];
  activeZoneId: string;
  onSelectZone: (id: string) => void;
  viewMode?: 'iso' | '2d';
}) {
  const uid = useId().replace(/:/g, '');
  const active = zones.find((z) => z.id === activeZoneId) ?? zones[0];

  if (viewMode === '2d') {
    return (
      <svg viewBox="0 0 380 245" className="sample-plan-svg">
        <defs>
          <pattern id={`mint-2d-${uid}`} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
            <line x1="0" y1="0" x2="0" y2="6" stroke="#00DDA8" strokeWidth="1.4" />
          </pattern>
        </defs>
        {zones.map((z) => {
          const r = PLAN_RECTS[z.id];
          if (!r) return null;
          const on = z.id === activeZoneId;
          return (
            <g key={z.id} onClick={() => onSelectZone(z.id)} style={{ cursor: 'pointer' }}>
              <rect
                x={r.x + 12}
                y={r.y}
                width={r.w}
                height={r.h}
                fill={on ? `url(#mint-2d-${uid})` : '#FFFFFF'}
                stroke={on ? '#0C6CF0' : '#131519'}
                strokeWidth={on ? 2 : 1.2}
              />
              <text x={r.x + 20} y={r.y + 18} fill="#131519" fontSize="10" fontFamily="JBM, monospace" fontWeight="600">
                {z.code} // {z.areaM2}m²
              </text>
            </g>
          );
        })}
      </svg>
    );
  }

  return (
    <svg viewBox="0 0 420 265" className="sample-plan-svg" role="img" aria-label="浅色斜切赛博等轴测空间线框">
      <defs>
        <pattern id={`mint-hatch-${uid}`} width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(-28)">
          <line x1="0" y1="0" x2="0" y2="6" stroke="#00DDA8" strokeWidth="1.5" />
        </pattern>
      </defs>

      {/* Triangulated architectural cyber mesh corner hints (Ref #10 inspired, light toned) */}
      <g stroke="#CFD5DF" strokeWidth="0.7" fill="none" opacity="0.8">
        <path d="M12,12 L52,12 L28,44 Z M52,12 L78,34 L28,44 Z M12,12 L28,44 L12,70 Z" />
        <path d="M408,12 L364,12 L390,46 Z M364,12 L338,36 L390,46 Z M408,12 L390,46 L408,74 Z" />
      </g>

      {/* Left vertical metric ruler (Ref #01 vibe) */}
      <g fill="#737A86" fontSize="8.5" fontFamily="JBM, monospace">
        <line x1="26" y1="42" x2="26" y2="212" stroke="#BCC3CE" strokeWidth="0.9" />
        {[0, 10, 20, 30, 40, 50, 60, 70].map((v, i) => {
          const y = 210 - i * 24;
          return (
            <g key={v}>
              <line x1="21" y1={y} x2="26" y2={y} stroke="#737A86" strokeWidth="0.9" />
              <text x="17" y={y + 3} textAnchor="end">{v}</text>
            </g>
          );
        })}
      </g>

      {/* Main Isometric Wireframe Architecture */}
      <g transform="translate(222, 146)">
        {/* Outer wireframe ground & upper ceiling loop */}
        <polygon points="-138,0 0,-72 138,0 0,72" fill="#FFFFFF" fillOpacity="0.85" stroke="#131519" strokeWidth="1.5" />

        {/* Clickable hatched zones */}
        <polygon
          points="-132,0 -6,-66 44,-39 -82,27"
          fill={activeZoneId === 'zn-01' ? `url(#mint-hatch-${uid})` : '#FFFFFF'}
          stroke={activeZoneId === 'zn-01' ? '#131519' : '#9AA2B0'}
          strokeWidth={activeZoneId === 'zn-01' ? 1.5 : 0.9}
          style={{ cursor: 'pointer' }}
          onClick={() => onSelectZone('zn-01')}
        />
        <polygon
          points="-6,-66 78,-22 132,6 48,-38"
          fill={activeZoneId === 'zn-02' ? `url(#mint-hatch-${uid})` : '#F3F5F8'}
          stroke={activeZoneId === 'zn-02' ? '#131519' : '#9AA2B0'}
          strokeWidth={activeZoneId === 'zn-02' ? 1.5 : 0.9}
          style={{ cursor: 'pointer' }}
          onClick={() => onSelectZone('zn-02')}
        />
        <polygon
          points="-32,12 44,-28 84,-7 8,33"
          fill={activeZoneId === 'zn-03' ? `url(#mint-hatch-${uid})` : '#F6F7F9'}
          stroke={activeZoneId === 'zn-03' ? '#131519' : '#9AA2B0'}
          strokeWidth={activeZoneId === 'zn-03' ? 1.5 : 0.9}
          style={{ cursor: 'pointer' }}
          onClick={() => onSelectZone('zn-03')}
        />
        <polygon
          points="-80,28 -4,-12 66,25 -10,65"
          fill={activeZoneId === 'zn-04' ? `url(#mint-hatch-${uid})` : '#F3F5F8'}
          stroke={activeZoneId === 'zn-04' ? '#131519' : '#9AA2B0'}
          strokeWidth={activeZoneId === 'zn-04' ? 1.5 : 0.9}
          style={{ cursor: 'pointer' }}
          onClick={() => onSelectZone('zn-04')}
        />

        {/* Crisp Architectural Wireframe Walls */}
        <polyline points="-138,0 -138,-68 0,-140 138,-68 138,0" fill="none" stroke="#131519" strokeWidth="1.6" />
        <line x1="0" y1="-72" x2="0" y2="-140" stroke="#131519" strokeWidth="1.15" />
        {/* Interior low glass partition & mezzanine step hint aligned cleanly to isometric grid */}
        <polyline points="-82,27 -82,-12 44,-78 44,-39" fill="none" stroke="#131519" strokeWidth="1.1" strokeDasharray="3 2" />
        <line x1="-6" y1="-66" x2="-6" y2="-104" stroke="#737A86" strokeWidth="0.9" />
        {/* Dimension callout along bottom isometric edge */}
        <line x1="-138" y1="16" x2="-4" y2="86" stroke="#737A86" strokeWidth="0.9" />
        <rect x="-86" y="42" width="44" height="14" fill="#F5F7F9" />
        <text x="-64" y="52" textAnchor="middle" fill="#131519" fontSize="9.5" fontFamily="JBM, monospace" fontWeight="600">
          {active.widthM.toFixed(2)} m
        </text>
        <line x1="4" y1="86" x2="138" y2="16" stroke="#737A86" strokeWidth="0.9" />
        <rect x="54" y="42" width="44" height="14" fill="#F5F7F9" />
        <text x="76" y="52" textAnchor="middle" fill="#131519" fontSize="9.5" fontFamily="JBM, monospace" fontWeight="600">
          {active.depthM.toFixed(2)} m
        </text>
      </g>
    </svg>
  );
}

/* --------------------------------------------------------------------------
 * SAMPLE D PLAN — Calm Minimal Fluid Plan w/ Thread Anchor Port (Ref #05 + #06)
 * -------------------------------------------------------------------------- */
export function FluidThreadPlan({
  zones,
  activeZoneId,
  onSelectZone,
}: {
  zones: SampleZone[];
  activeZoneId: string;
  onSelectZone: (id: string) => void;
}) {
  return (
    <svg viewBox="0 0 360 228" className="sample-plan-svg" role="img" aria-label="流体连线空间平面图">
      {/* Crisp subtle exterior metric dimensions like clean architectural drawing */}
      <g stroke="#B8BAB3" strokeWidth="0.8" fill="#72746F" fontSize="8.5" fontFamily="JBM, monospace">
        <line x1="46" y1="20" x2="312" y2="20" />
        <line x1="46" y1="16" x2="46" y2="24" />
        <line x1="312" y1="16" x2="312" y2="24" />
        <text x="179" y="15" textAnchor="middle" stroke="none">11,400 mm</text>
      </g>

      {zones.map((z) => {
        const r = PLAN_RECTS[z.id];
        if (!r) return null;
        const on = z.id === activeZoneId;
        return (
          <g key={z.id} onClick={() => onSelectZone(z.id)} style={{ cursor: 'pointer' }}>
            <rect
              x={r.x}
              y={r.y}
              width={r.w}
              height={r.h}
              fill={on ? '#E6EAE0' : '#F4F4F1'}
              stroke={on ? '#1E1F1D' : '#AEAFAA'}
              strokeWidth={on ? 1.7 : 1}
            />
            {on && (
              <rect
                x={r.x + 3}
                y={r.y + 3}
                width={r.w - 6}
                height={r.h - 6}
                fill="none"
                stroke="#E9FA46"
                strokeWidth="2"
              />
            )}
            <text x={r.x + r.w / 2} y={r.y + r.h / 2 - 2} textAnchor="middle" fill="#1E1F1D" fontSize="11" fontWeight={on ? '600' : '400'}>
              {z.name}
            </text>
            <text x={r.x + r.w / 2} y={r.y + r.h / 2 + 12} textAnchor="middle" fill="#72746F" fontSize="9.5" fontFamily="JBM, monospace">
              {z.code} · {z.areaM2}m²
            </text>
          </g>
        );
      })}

      {/* Outer crisp outline + door swings */}
      <rect x="46" y="36" width="266" height="168" fill="none" stroke="#80827B" strokeWidth="2.2" pointerEvents="none" />

      {/* Signal Port Anchor Circle at Bottom Edge */}
      <circle cx="179" cy="204" r="4.5" fill="#E9FA46" stroke="#1E1F1D" strokeWidth="1.3" />
    </svg>
  );
}
