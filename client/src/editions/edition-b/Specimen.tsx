import { lazy, Suspense, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { ensureSwatchUrl } from '@/nova/novaShared';
import type { NovaCard, NovaFinish } from '../useAuroraEngine';
import { getTravellingSpecimenId } from './datumMotion';

const MaterialSwatch3D = lazy(() => import('@/MaterialSwatch3D'));

function hashCard(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

export type GbtHatchKind =
  | 'stone'
  | 'wood'
  | 'terrazzo'
  | 'acoustic'
  | 'insulation'
  | 'metal'
  | 'weave'
  | 'plaster';

export interface GbtHatchSpec {
  kind: GbtHatchKind;
  caption: string;
  seed: number;
  textureUrl: string;
  baseTone: string;
  secondaryTone: string;
  sheenOpacity: number;
}

const NATURAL_PALETTES: Record<GbtHatchKind, readonly [string, string][]> = {
  stone: [
    ['#d7d4ce', '#b5b0a8'],
    ['#c9ccd1', '#9aa1ab'],
    ['#cfc8be', '#a69d91'],
    ['#b8bec6', '#89929e'],
    ['#4a4f57', '#2f343c'],
  ],
  wood: [
    ['#c9ad88', '#9f7d54'],
    ['#b89166', '#825d3a'],
    ['#d5c2a7', '#ad9374'],
    ['#8d6e53', '#5c4330'],
  ],
  terrazzo: [
    ['#dad6ce', '#b8b2a6'],
    ['#cdd1d4', '#9ca3aa'],
    ['#d8cfc4', '#b0a291'],
  ],
  acoustic: [
    ['#c6ccd4', '#98a1ae'],
    ['#d2d6dc', '#aab1bc'],
    ['#b7c0cb', '#8793a3'],
  ],
  insulation: [
    ['#d8d4cc', '#b8b1a6'],
    ['#cfd4d9', '#a4acb5'],
  ],
  metal: [
    ['#c5cbd3', '#8c96a4'],
    ['#a7b0bc', '#6e7785'],
    ['#b9a896', '#7e6d5b'],
    ['#3c434f', '#21262e'],
  ],
  weave: [
    ['#cec8be', '#a59d91'],
    ['#c2c7ce', '#949ca7'],
    ['#d5cfc6', '#b1a89c'],
  ],
  plaster: [
    ['#e3dfd8', '#c6c0b6'],
    ['#dadde1', '#b6bcc4'],
    ['#dfd7cc', '#bfb3a3'],
  ],
};

function isValidHex(v?: string | null): v is string {
  return Boolean(v && /^#[0-9a-f]{6}$/i.test(v.trim()));
}

function isDarkHex(hex: string): boolean {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return 0.299 * r + 0.587 * g + 0.114 * b < 115;
}

export function resolveGbtHatch(card: NovaCard, finish?: NovaFinish): GbtHatchSpec {
  const seed = hashCard(`${card.id}:${card.sku ?? ''}:${card.name}:${finish?.id ?? ''}`);
  const hay = `${card.materialType ?? ''} ${card.name ?? ''} ${card.spec ?? ''} ${finish?.grain ?? ''}`;

  let kind: GbtHatchKind = 'stone';
  let caption = '哑光岩板 · 矿石肌理';
  let textureUrl = '/assets/materials/stone.jpg';
  let sheenOpacity = 0.26;

  if (/木|橡|胡桃|木纹|竹|木皮|枫木|柚木|wood|oak|walnut|timber/i.test(hay)) {
    kind = 'wood';
    caption = '天然木饰面 · 温润木纹';
    textureUrl = '/assets/materials/wood.jpg';
    sheenOpacity = 0.22;
  } else if (/水磨石|骨料|terrazzo/i.test(hay)) {
    kind = 'terrazzo';
    caption = '预制水磨石 · 矿物骨料';
    textureUrl = '/assets/materials/stone.jpg';
    sheenOpacity = 0.28;
  } else if (/隔音|保温|岩棉|玻璃棉|insul|fiber/i.test(hay)) {
    kind = 'insulation';
    caption = '纤维吸声层 · 柔光肌理';
    textureUrl = '/assets/materials/board.jpg';
    sheenOpacity = 0.16;
  } else if (/吸音|矿棉|穿孔|声学|acoustic|mineral|nrc/i.test(hay)) {
    kind = 'acoustic';
    caption = '矿物吸声板 · 细孔微理';
    textureUrl = '/assets/materials/board.jpg';
    sheenOpacity = 0.18;
  } else if (/金属|铝|钢|铜|钛|拉丝|metal|alumin|steel|brass/i.test(hay)) {
    kind = 'metal';
    caption = '阳极金属 · 细密拉丝';
    textureUrl = '/assets/materials/board.jpg';
    sheenOpacity = 0.42;
  } else if (/织物|布艺|地毯|亚麻|羊毛|textile|carpet|fabric|linen/i.test(hay)) {
    kind = 'weave';
    caption = '编织织物 · 经纬手感';
    textureUrl = '/assets/materials/paint.jpg';
    sheenOpacity = 0.14;
  } else if (/漆|涂料|微水泥|抹灰|石膏|壁纸|艺术漆|弹性|pvc|vinyl|paint|plaster|microcement/i.test(hay)) {
    kind = 'plaster';
    caption = '微水泥 / 哑光矿面';
    textureUrl = '/assets/materials/paint.jpg';
    sheenOpacity = 0.2;
  } else if (/深灰|黑|玄武|暗|炭|dark|black|basalt|charcoal/i.test(hay)) {
    kind = 'stone';
    caption = '深色哑光砖 · 矿岩质感';
    textureUrl = '/assets/materials/dark-tile.jpg';
    sheenOpacity = 0.3;
  } else if (/砖|瓷|釉|陶瓷|tile|ceramic|porcelain/i.test(hay)) {
    kind = 'stone';
    caption = '哑光瓷砖 · 细腻釉面';
    textureUrl = '/assets/materials/tile.jpg';
    sheenOpacity = 0.32;
  }

  const paletteList = NATURAL_PALETTES[kind];
  const [fallbackPrimary, fallbackSecondary] = paletteList[seed % paletteList.length];
  const explicitColor = isValidHex(finish?.color)
    ? finish!.color
    : isValidHex(card.color)
      ? card.color
      : null;

  const baseTone = explicitColor ?? fallbackPrimary;
  const secondaryTone = fallbackSecondary;

  // Use dark-tile texture automatically if the explicit color is dark stone/tile
  if (kind === 'stone' && isDarkHex(baseTone)) {
    textureUrl = '/assets/materials/dark-tile.jpg';
  }

  return {
    kind,
    caption,
    seed,
    textureUrl,
    baseTone,
    secondaryTone,
    sheenOpacity,
  };
}

function parseScaleMaxMm(spec?: string | null): number {
  if (!spec) return 600;
  const nums = [...spec.matchAll(/(\d{2,4})\s*[×xX*]\s*(\d{2,4})/g)]
    .flatMap((m) => [Number(m[1]), Number(m[2])])
    .filter((n) => n >= 100 && n <= 3600);
  if (nums.length) return Math.max(...nums);
  const single = spec.match(/(\d{3,4})\s*mm/i);
  if (single) {
    const v = Number(single[1]);
    if (v >= 100 && v <= 3600) return v;
  }
  return 600;
}

function parseThicknessDepthPx(thickness?: string | null): number {
  if (!thickness) return 5;
  const m = thickness.match(/(\d+(?:\.\d+)?)\s*mm/i);
  if (!m) return 5;
  const mm = Number(m[1]);
  if (!Number.isFinite(mm)) return 5;
  return Math.max(3, Math.min(11, 2.5 + mm * 0.32));
}

/**
 * Photorealistic physical surface swatch replacing legacy black-and-white CAD hatches.
 * Blends real photographic mineral/wood/tile/plaster surface textures with each card's
 * authentic base pigment, deterministic crop framing, subtle surface micro-grain, and
 * grazing optical specular sheen.
 */
function PhysicalMaterialSurface({
  spec,
  zoomed = false,
}: {
  spec: GbtHatchSpec;
  zoomed?: boolean;
}) {
  const s = spec.seed;
  const posX = 15 + (s % 70);
  const posY = 15 + ((s >> 4) % 70);
  const rotDeg = spec.kind === 'wood' ? 0 : ((s >> 8) % 4) * 90;
  const scale = zoomed ? 1.55 : 1.18 + ((s % 5) * 0.06);
  const dark = isDarkHex(spec.baseTone);

  return (
    <div
      className="dt-phys-surface"
      data-kind={spec.kind}
      style={{
        background: `linear-gradient(138deg, ${spec.baseTone} 0%, ${spec.secondaryTone} 100%)`,
      }}
    >
      {/* Real photographic material micro-texture blended seamlessly with authentic pigment */}
      <img
        src={spec.textureUrl}
        alt=""
        loading="lazy"
        className="dt-phys-tex"
        style={{
          objectPosition: `${posX}% ${posY}%`,
          transform: `scale(${scale.toFixed(2)}) rotate(${rotDeg}deg)`,
          opacity: spec.kind === 'wood' ? 0.68 : spec.kind === 'metal' ? 0.34 : 0.56,
          mixBlendMode: dark ? 'soft-light' : 'multiply',
        }}
      />

      {/* Subtle directional surface character (brushed sheen / terrazzo flecks / tile bevel) */}
      {spec.kind === 'metal' && (
        <span
          className="dt-phys-overlay"
          aria-hidden="true"
          style={{
            background:
              'repeating-linear-gradient(108deg, rgba(255,255,255,0.22) 0px, rgba(255,255,255,0.02) 2px, rgba(15,23,42,0.06) 4px)',
          }}
        />
      )}

      {spec.kind === 'terrazzo' && (
        <span
          className="dt-phys-overlay"
          aria-hidden="true"
          style={{
            backgroundImage:
              'radial-gradient(circle at 22% 34%, rgba(255,255,255,0.55) 1.5px, transparent 2.5px), radial-gradient(circle at 68% 26%, rgba(45,52,64,0.34) 2px, transparent 3px), radial-gradient(circle at 46% 72%, rgba(168,142,112,0.42) 2.2px, transparent 3.4px), radial-gradient(circle at 82% 66%, rgba(255,255,255,0.45) 1.4px, transparent 2.4px)',
            backgroundSize: '46px 46px',
          }}
        />
      )}

      {spec.kind === 'acoustic' && (
        <span
          className="dt-phys-overlay"
          aria-hidden="true"
          style={{
            backgroundImage: 'radial-gradient(rgba(15,23,42,0.24) 1px, transparent 1.2px)',
            backgroundSize: '9px 9px',
            opacity: 0.55,
          }}
        />
      )}

      {spec.kind === 'weave' && (
        <span
          className="dt-phys-overlay"
          aria-hidden="true"
          style={{
            backgroundImage:
              'repeating-linear-gradient(0deg, rgba(255,255,255,0.14) 0 1px, transparent 1px 4px), repeating-linear-gradient(90deg, rgba(15,23,42,0.08) 0 1px, transparent 1px 4px)',
          }}
        />
      )}

      {/* Soft optical depth vignette + specular top glass rim */}
      <span
        className="dt-phys-lighting"
        aria-hidden="true"
        style={{ opacity: spec.sheenOpacity }}
      />
      <span className="dt-slab-sheen" aria-hidden="true" />
      <span className="dt-slab-bevel" aria-hidden="true" />
    </div>
  );
}

export function SpecimenScaleBar({
  spec,
  dark = false,
}: {
  spec?: string | null;
  dark?: boolean;
}) {
  const maxMm = parseScaleMaxMm(spec);
  const steps = 6;
  const stepMm = Math.round(maxMm / steps);
  return (
    <div className={`dt-scale-bar ${dark ? 'is-dark' : ''}`} aria-label={`1比10比例标尺 最大 ${maxMm} 毫米`}>
      <span className="dt-scale-ratio">1 : 10</span>
      <div className="dt-scale-track">
        <div className="dt-scale-ticks" aria-hidden="true">
          {Array.from({ length: steps * 10 + 1 }, (_, idx) => (
            <i key={idx} className={idx % 10 === 0 ? 'is-major' : idx % 5 === 0 ? 'is-mid' : ''} />
          ))}
        </div>
        <div className="dt-scale-nums">
          {Array.from({ length: steps + 1 }, (_, i) => (
            <span key={i}>{i === steps ? `${maxMm} mm` : i * stepMm}</span>
          ))}
        </div>
      </div>
    </div>
  );
}

export function Specimen({
  card,
  finish,
  label,
  inspectable = false,
  stage = 'card',
  vtActive = false,
}: {
  card: NovaCard;
  finish?: NovaFinish;
  label?: string;
  inspectable?: boolean;
  stage?: 'card' | 'hero' | 'inspector';
  vtActive?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [view3D, setView3D] = useState(false);
  const [imgFailed, setImgFailed] = useState(false);
  const [loupePinned, setLoupePinned] = useState(false);
  const [altLoupe, setAltLoupe] = useState(false);
  const [lensPos, setLensPos] = useState<{ x: number; y: number }>({ x: 52, y: 48 });

  const rawImg = card.imageUrl && !card.imageUrl.startsWith('data:image/svg+xml') ? card.imageUrl : null;
  const hasPhoto = Boolean(rawImg && !imgFailed && !finish);
  const surfaceSpec = resolveGbtHatch(card, finish);
  const show3D = inspectable && view3D;
  const loupeOpen = inspectable && !show3D && (loupePinned || altLoupe);
  const depthPx = parseThicknessDepthPx(card.thickness);

  const isTravelling = vtActive && getTravellingSpecimenId() === card.id;
  const loupeRingCaption = [
    card.thickness && !/待|未知/.test(card.thickness) ? card.thickness : null,
    card.slipRating && !/待|未知/.test(card.slipRating) ? card.slipRating : null,
    card.fireRating && !/待|未知/.test(card.fireRating) ? card.fireRating.replace(/（模拟基准）$/, '') : null,
  ]
    .filter(Boolean)
    .slice(0, 3)
    .join(' · ') || '1:1 微距 · 2.4×';

  const onPointerMove = (ev: PointerEvent<HTMLDivElement>) => {
    const el = hostRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const rx = Math.max(8, Math.min(92, ((ev.clientX - rect.left) / rect.width) * 100));
    const ry = Math.max(12, Math.min(88, ((ev.clientY - rect.top) / rect.height) * 100));
    el.style.setProperty('--mx', `${rx.toFixed(1)}%`);
    el.style.setProperty('--my', `${ry.toFixed(1)}%`);
    if (inspectable && ev.altKey !== altLoupe) setAltLoupe(ev.altKey);
    if (loupeOpen || ev.altKey) {
      setLensPos({ x: rx, y: ry });
    }
  };

  const style: CSSProperties = {
    '--slab-depth': `${depthPx.toFixed(1)}px`,
    ...(isTravelling ? { viewTransitionName: 'dt-active-specimen' } : {}),
  } as CSSProperties;

  return (
    <div
      ref={hostRef}
      className={`dt-specimen is-${stage} is-photo-slab ${loupeOpen ? 'is-loupe-on' : ''}`}
      style={style}
      data-3d={show3D || undefined}
      title={hasPhoto ? card.name : `${card.name} · ${surfaceSpec.caption}`}
      onPointerMove={onPointerMove}
      onPointerLeave={() => {
        if (altLoupe) setAltLoupe(false);
      }}
      onKeyDown={(ev) => {
        if (!loupeOpen) return;
        const step = 6;
        if (ev.key === 'ArrowLeft') { ev.preventDefault(); setLensPos((p) => ({ ...p, x: Math.max(12, p.x - step) })); }
        if (ev.key === 'ArrowRight') { ev.preventDefault(); setLensPos((p) => ({ ...p, x: Math.min(88, p.x + step) })); }
        if (ev.key === 'ArrowUp') { ev.preventDefault(); setLensPos((p) => ({ ...p, y: Math.max(14, p.y - step) })); }
        if (ev.key === 'ArrowDown') { ev.preventDefault(); setLensPos((p) => ({ ...p, y: Math.min(86, p.y + step) })); }
        if (ev.key === 'Escape') { ev.preventDefault(); setLoupePinned(false); setAltLoupe(false); }
      }}
    >
      {show3D ? (
        <Suspense fallback={<small className="dt-swatch-loading">加载三维样板…</small>}>
          <MaterialSwatch3D
            name={card.name}
            color={finish?.color || card.color || surfaceSpec.baseTone}
            imageUrl={ensureSwatchUrl(card.imageUrl || surfaceSpec.textureUrl, finish?.color || card.color)}
          />
        </Suspense>
      ) : hasPhoto && rawImg ? (
        <div className="dt-slab-body" style={{ backgroundColor: finish?.color || card.color }}>
          <img
            key={rawImg}
            src={rawImg}
            alt=""
            loading="lazy"
            onError={() => setImgFailed(true)}
          />
          <span className="dt-slab-sheen" aria-hidden="true" />
          <span className="dt-slab-bevel" aria-hidden="true" />
        </div>
      ) : (
        <PhysicalMaterialSurface spec={surfaceSpec} />
      )}

      {label && !show3D && <span className="dt-specimen-label">{label}</span>}

      {inspectable && (
        <div className="dt-specimen-tools">
          {!show3D && (
            <button
              type="button"
              className="dt-swatch-tool"
              aria-pressed={loupePinned}
              aria-label={`切换 ${card.name} 1比1 光学微距检视镜`}
              title="1:1 十字准星光学微距检视镜（也可按住 Alt 悬停）"
              onClick={(ev) => {
                ev.stopPropagation();
                setLoupePinned((v) => !v);
              }}
            >
              微距
            </button>
          )}
          <button
            type="button"
            className="dt-swatch-tool"
            aria-pressed={view3D}
            aria-label={'切换 ' + card.name + ' 三维样板'}
            onClick={(ev) => {
              ev.stopPropagation();
              setLoupePinned(false);
              setView3D(!view3D);
            }}
          >
            {view3D ? '2D' : '3D'}
          </button>
        </div>
      )}

      {loupeOpen && (
        <div
          className="dt-optical-loupe"
          style={{
            left: `${lensPos.x}%`,
            top: `${lensPos.y}%`,
          }}
          aria-hidden="true"
        >
          <div
            className="dt-loupe-zoom"
            style={{
              transform: `translate(${(50 - lensPos.x) * 1.45}%, ${(50 - lensPos.y) * 1.45}%) scale(2.35)`,
            }}
          >
            {hasPhoto && rawImg ? (
              <img src={rawImg} alt="" />
            ) : (
              <PhysicalMaterialSurface spec={surfaceSpec} zoomed />
            )}
          </div>
          <svg className="dt-loupe-reticle" viewBox="0 0 120 120">
            <line x1="14" y1="60" x2="106" y2="60" strokeWidth="0.75" />
            <line x1="60" y1="14" x2="60" y2="96" strokeWidth="0.75" />
            {[-32, -24, -16, -8, 8, 16, 24, 32].map((d) => (
              <g key={d}>
                <line x1={60 + d} y1={d % 16 === 0 ? 56.5 : 58} x2={60 + d} y2={d % 16 === 0 ? 63.5 : 62} strokeWidth="0.75" />
                <line x1={d % 16 === 0 ? 56.5 : 58} y1={60 + d} x2={d % 16 === 0 ? 63.5 : 62} y2={60 + d} strokeWidth="0.75" />
              </g>
            ))}
          </svg>
          <span className="dt-loupe-glass" />
          <span className="dt-loupe-ring-tag">{loupeRingCaption}</span>
        </div>
      )}
    </div>
  );
}

export function SourceLabel({ card, label }: { card: NovaCard; label: string }) {
  return (
    <span className="dt-evidence" data-source={card.sourceKind}>
      {label}
    </span>
  );
}
