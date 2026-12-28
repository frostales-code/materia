import { useId } from 'react';
import type { DetailAssembly } from './detailLibrary';

/**
 * Architectural CAD cross-section diagrams with 3-tier drafting line weights,
 * standard section poché (concrete aggregate + 45° hatch, notched adhesive mortar bed,
 * masonry cut hatch), theme-adaptive ink/accent CSS tokens (supports Obsidian Noir dark drafting!),
 * and micro architectural dimension ticks.
 */
export default function DetailDiagram({ svgKey, compact = false }: { svgKey: DetailAssembly['svgKey']; compact?: boolean }) {
  const w = compact ? 54 : 84;
  const h = compact ? 36 : 52;
  const uid = useId().replace(/:/g, '');
  const concreteId = `dd-conc-${uid}`;
  const masonryId = `dd-mas-${uid}`;
  const mortarId = `dd-mrt-${uid}`;
  const showCove = svgKey === 'ceiling-cove' || svgKey === 'ceiling-curtain' || svgKey === 'ceiling-step';
  const hasWall = svgKey === 'shadow-gap' || svgKey === 'flush-skirting';
  const showMortar = svgKey === 't-strip' || svgKey === 'flush-grout' || svgKey === 'ramp-transition' || svgKey === 'threshold-stone';

  const ink = 'var(--la-draw-ink, #1F2328)';
  const muted = 'var(--la-draw-muted, #52575E)';
  const accent = 'var(--la-draw-accent, #BD6A36)';
  const accentDeep = 'var(--la-draw-accent-deep, #7A3C16)';
  const slab = 'var(--la-draw-slab, #E8E5DE)';
  const mortarBg = 'var(--la-draw-mortar, #F2EFE8)';
  const tileA = 'var(--la-draw-tile-a, #D5D8DC)';
  const tileB = 'var(--la-draw-tile-b, #E6DDD0)';
  const hatch = 'var(--la-draw-hatch, rgba(31,35,40,0.38))';
  const hatchSoft = 'var(--la-draw-hatch-soft, rgba(31,35,40,0.16))';

  return (
    <svg
      className="au-detail-svg"
      viewBox="0 0 84 52"
      width={w}
      height={h}
      shapeRendering="geometricPrecision"
      aria-hidden="true"
    >
      <defs>
        {/* Concrete poché: sparse aggregate triangles + dots over a fine 45° hatch */}
        <pattern id={concreteId} width="9" height="9" patternUnits="userSpaceOnUse">
          <path d="M0 9 L9 0" stroke={hatchSoft} strokeWidth="0.28" />
          <path d="M2 3.2 L3.4 2 L3.7 3.6 Z" fill="none" stroke={hatch} strokeWidth="0.3" />
          <circle cx="6.4" cy="6.6" r="0.4" fill={hatch} />
          <circle cx="1.6" cy="7.4" r="0.24" fill={hatch} />
        </pattern>
        {/* Masonry / block wall: crisp 45° cut hatch */}
        <pattern id={masonryId} width="3.2" height="3.2" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <line x1="0" y1="0" x2="0" y2="3.2" stroke={hatch} strokeWidth="0.35" />
        </pattern>
        {/* Notched-trowel thinset adhesive mortar bed */}
        <pattern id={mortarId} width="4" height="3" patternUnits="userSpaceOnUse">
          <path d="M0 2.6 L1.4 0.6 L2.6 2.6 L4 0.6" fill="none" stroke={hatch} strokeWidth="0.38" />
        </pattern>
      </defs>

      {/* Structural Concrete Slab Base */}
      {!showCove && <>
        <rect x="0" y="36" width="84" height="16" fill={slab} />
        <rect x="0" y="36" width="84" height="16" fill={`url(#${concreteId})`} />
      </>}

      {/* Adhesive / Screed Mortar Bed (33.2 -> 36) */}
      {showMortar && (
        <>
          <rect x="0" y="33.2" width="84" height="2.8" fill={mortarBg} />
          <rect x="0" y="33.2" width="84" height="2.8" fill={`url(#${mortarId})`} />
        </>
      )}

      {/* Structural Datum Line (Tier-2) */}
      {!showCove && <line x1="0" y1="36" x2="84" y2="36" stroke={ink} strokeWidth="0.7" />}
      {showMortar && <line x1="0" y1="33.2" x2="84" y2="33.2" stroke={hatch} strokeWidth="0.4" />}

      {svgKey === 't-strip' && (
        <>
          <rect x="2" y="21" width="36" height="12.2" fill={tileA} stroke={ink} strokeWidth="1.05" />
          <line x1="2" y1="22.4" x2="38" y2="22.4" stroke="rgba(255,255,255,0.45)" strokeWidth="0.5" />
          <rect x="46" y="21" width="36" height="12.2" fill={tileB} stroke={ink} strokeWidth="1.05" />
          <line x1="46" y1="22.4" x2="82" y2="22.4" stroke="rgba(255,255,255,0.45)" strokeWidth="0.5" />
          <path d="M35 20.2 H49 V22.6 H43.4 V33.2 H40.6 V22.6 H35 Z" fill={accent} stroke={accentDeep} strokeWidth="0.65" />
          <g stroke={ink} strokeWidth="0.4" fill={muted}>
            <line x1="35" y1="15.5" x2="49" y2="15.5" />
            <line x1="35" y1="14" x2="35" y2="18.5" />
            <line x1="49" y1="14" x2="49" y2="18.5" />
            <text x="42" y="13.2" textAnchor="middle" stroke="none" fontSize="4.6" fontFamily="monospace">T-8mm</text>
          </g>
        </>
      )}

      {svgKey === 'flush-grout' && (
        <>
          <rect x="2" y="21" width="38" height="12.2" fill={tileA} stroke={ink} strokeWidth="1.05" />
          <line x1="2" y1="22.4" x2="40" y2="22.4" stroke="rgba(255,255,255,0.45)" strokeWidth="0.5" />
          <rect x="44" y="21" width="38" height="12.2" fill={tileB} stroke={ink} strokeWidth="1.05" />
          <line x1="44" y1="22.4" x2="82" y2="22.4" stroke="rgba(255,255,255,0.4)" strokeWidth="0.5" />
          <rect x="40" y="21.4" width="4" height="11.8" fill={accent} />
          <line x1="26" y1="18.5" x2="58" y2="18.5" stroke={accent} strokeWidth="0.6" strokeDasharray="1.8 1.2" />
          <g stroke={ink} strokeWidth="0.4" fill={muted}>
            <line x1="40" y1="13.5" x2="44" y2="13.5" />
            <line x1="40" y1="12" x2="40" y2="19.5" />
            <line x1="44" y1="12" x2="44" y2="19.5" />
            <text x="42" y="10.8" textAnchor="middle" stroke="none" fontSize="4.6" fontFamily="monospace">2mm</text>
          </g>
        </>
      )}

      {svgKey === 'ramp-transition' && (
        <>
          <rect x="2" y="18.5" width="34" height="14.7" fill={tileA} stroke={ink} strokeWidth="1.05" />
          <rect x="50" y="25" width="32" height="8.2" fill={tileB} stroke={ink} strokeWidth="1.05" />
          <path d="M36 18.5 L51.5 25 L51.5 27.3 L42 27.3 L42 33.2 L39.2 33.2 L39.2 24 L36 22 Z" fill={accent} stroke={accentDeep} strokeWidth="0.65" />
          <g stroke={ink} strokeWidth="0.4" fill={muted}>
            <line x1="36" y1="13" x2="51.5" y2="13" />
            <line x1="36" y1="11.5" x2="36" y2="17" />
            <line x1="51.5" y1="11.5" x2="51.5" y2="23.5" />
            <text x="43.8" y="10.8" textAnchor="middle" stroke="none" fontSize="4.5" fontFamily="monospace">1:4 RAMP</text>
          </g>
        </>
      )}

      {svgKey === 'threshold-stone' && (
        <>
          <rect x="2" y="22" width="22" height="11.2" fill={tileA} stroke={ink} strokeWidth="1" />
          <rect x="60" y="22" width="22" height="11.2" fill={tileB} stroke={ink} strokeWidth="1" />
          <rect x="26" y="17" width="32" height="16.2" fill={accent} fillOpacity="0.34" stroke={accentDeep} strokeWidth="1.15" />
          <line x1="26" y1="33.2" x2="58" y2="33.2" stroke={ink} strokeWidth="1.6" />
          <text x="42" y="13.5" textAnchor="middle" fill={muted} fontSize="4.6" fontFamily="monospace">20mm STONE</text>
        </>
      )}

      {svgKey === 'shadow-gap' && (
        <>
          <rect x="4" y="2" width="16" height="34" fill={slab} stroke={ink} strokeWidth="1.05" />
          <rect x="20" y="2" width="8" height="20" fill={mortarBg} stroke={ink} strokeWidth="0.95" />
          <path d="M28 22 H20 V30 H28 V28 H22 V24 H28 Z" fill={accent} stroke={accentDeep} strokeWidth="0.5" />
          <rect x="22" y="30" width="60" height="6" fill={tileA} stroke={ink} strokeWidth="1" />
          <g stroke={ink} strokeWidth="0.4" fill={muted}>
            <line x1="33" y1="22" x2="33" y2="30" />
            <line x1="30" y1="22" x2="35" y2="22" />
            <line x1="30" y1="30" x2="35" y2="30" />
            <text x="37" y="27.2" stroke="none" fontSize="4.5" fontFamily="monospace">10mm</text>
          </g>
        </>
      )}

      {svgKey === 'flush-skirting' && (
        <>
          <rect x="4" y="2" width="16" height="34" fill={slab} stroke={ink} strokeWidth="1.05" />
          <rect x="20" y="2" width="8" height="17" fill={mortarBg} stroke={ink} strokeWidth="0.95" />
          <rect x="20" y="19.5" width="8" height="16.5" fill={accent} fillOpacity="0.42" stroke={accentDeep} strokeWidth="1" />
          <rect x="29" y="29" width="53" height="7" fill={tileA} stroke={ink} strokeWidth="1" />
          <text x="43" y="24.5" fill={muted} fontSize="4.5" fontFamily="monospace">H=60 FLUSH</text>
        </>
      )}

      {svgKey === 'corner-bead' && (
        <>
          <path d="M12 44 V14 H58 V26 H24 V44 Z" fill={slab} stroke={ink} strokeWidth="1.05" />
          <path d="M10 29 V12 H29 V14.8 H12.8 V29 Z" fill={accent} stroke={accentDeep} strokeWidth="0.6" />
          <text x="41" y="21.5" textAnchor="middle" fill={muted} fontSize="4.5" fontFamily="monospace">90° BEAD</text>
        </>
      )}

      {showCove && (
        <g>
          <rect x="4" y="5" width="76" height="6" fill={`url(#${concreteId})`} stroke={ink} strokeWidth="0.9" />
          <path d="M17 11v17m49-17v25M13 27h40m7 8h16" fill="none" stroke={muted} strokeWidth="0.7" />
          <path d={svgKey === 'ceiling-step' ? 'M4 29h45v12h31v4H45V33H4Z'
            : svgKey === 'ceiling-curtain' ? 'M4 29h23v-9h22v18h31v4H45V24H31v9H4Z'
            : 'M4 29h46v8h12v4H46v-8H4Zm62 8h14v4H66Z'}
            fill={tileA} stroke={ink} strokeWidth="0.95" />
          <path d="M42 27h6v6" fill="none" stroke={accentDeep} strokeWidth="1.2" />
          <path d="M43 24l-3-6m5 5v-7m3 8 4-6" fill="none" stroke={accent} strokeWidth="0.65" />
          {svgKey === 'ceiling-curtain' && <path d="M32 26h11m-6 1v14l3 4" fill="none" stroke={muted} strokeWidth="0.7" />}
          <text x="79" y="50" textAnchor="end" fill={muted} fontSize="4.5" fontFamily="monospace">COVE SECTION</text>
        </g>
      )}

      {/* Masonry poché laid over the cut wall */}
      {hasWall && <rect x="4" y="2" width="16" height="34" fill={`url(#${masonryId})`} pointerEvents="none" />}
    </svg>
  );
}
