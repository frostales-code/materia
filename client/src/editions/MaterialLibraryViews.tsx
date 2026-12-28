import {
  ArrowDownWideNarrow,
  Box,
  Check,
  ChevronLeft,
  ChevronRight,
  Coins,
  ExternalLink,
  FileText,
  Pencil,
  Pin,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { ensureSwatchUrl } from '@/nova/novaShared';
import { fmtArea, fmtUnitPrice } from './fmt';
import {
  fallbackAnchorFor,
  resolveCalibratedAnchor,
  type CostLensId,
  type NovaCard,
  type NovaFinish,
} from './useAuroraEngine';

const SIMULATED_KINDS = new Set(['study_mock', 'wall_library', 'study_frozen']);

export function enrichGaps(c: NovaCard): string[] {
  if (SIMULATED_KINDS.has(c.sourceKind) || !c.brand?.trim()) return [];
  const gaps: string[] = [];
  if (c.unitPrice == null && !c.priceRangeNote && !c.priceQuotes?.length) gaps.push('价格');
  if (!c.fireRating || c.fireRating === '待补充') gaps.push('防火');
  if (c.packSizeM2 == null && c.packPiecesPerBox == null) gaps.push('包装');
  return gaps;
}

const MaterialSwatch3D = lazy(() => import('@/MaterialSwatch3D'));

export type LibraryViewMode = 'carousel3d' | 'overview' | 'gallery';

export interface LibraryViewActions {
  zoneName: string;
  poolIds: Set<string>;
  teamIds?: Set<string>;
  canApplyZone?: boolean;
  disabled: boolean;
  editBlocked?: boolean;
  enrichingId?: string | null;
  huntingPriceId?: string | null;
  regionFactor?: number;
  costLens?: CostLensId;
  onEnrich?: (card: NovaCard) => void;
  onHuntPrices?: (card: NovaCard) => void;
  onFindSubstitutes?: (card: NovaCard) => void;
  onDeleteTeam?: (card: NovaCard) => void;
  onEdit: (card: NovaCard) => void;
  onAdd: (card: NovaCard) => Promise<boolean>;
  onApply: (card: NovaCard) => void;
  categoryOf: (card: NovaCard) => string;
  provOf: (card: NovaCard) => { tone: 'green' | 'blue' | 'amber'; label: string };
}

function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

/**
 * Generates rich, understated architectural material plates for catalog items
 * without real photographic swatch URLs, while preserving real photos 1:1.
 */
export function plateAppearance(card: NovaCard, finish?: NovaFinish | null): { hasPhoto: boolean; style: CSSProperties } {
  if (!finish && card.imageUrl && !card.imageUrl.startsWith('data:image/svg+xml')) {
    return { hasPhoto: true, style: { backgroundColor: card.color } };
  }
  const h = hashStr(card.id + card.name);
  const hay = `${card.materialType || ''} ${card.name} ${card.brand || ''} ${finish?.label || ''}`;
  const finishColor = finish?.color && /^#[0-9a-f]{6}$/i.test(finish.color) ? finish.color : null;
  const grain = finish?.grain;

  if (grain === 'wood' || (!grain && /木|竹|橡|oak|timber|wood|bamboo|地板|护墙|kg6|pb15/i.test(hay))) {
    const tones = ['#735A43', '#886E55', '#5C4838', '#967D64'];
    const base = finishColor || tones[h % tones.length];
    return {
      hasPhoto: false,
      style: {
        backgroundColor: base,
        backgroundImage: `
          repeating-linear-gradient(90deg, rgba(255,248,236,0.07) 0 1px, transparent 1px 16px),
          repeating-linear-gradient(91deg, rgba(20,12,6,0.18) 0 2px, transparent 2px 11px),
          repeating-linear-gradient(89deg, rgba(255,244,228,0.05) 0 3px, transparent 3px 23px),
          linear-gradient(160deg, rgba(255,255,255,0.12) 0%, transparent 45%, rgba(0,0,0,0.22) 100%)
        `,
      },
    };
  }
  if (grain === 'speckle' || (!grain && /水磨石|terrazzo/i.test(hay))) {
    const tones = ['#B8B3AA', '#C7C1B7', '#A5A29B'];
    const base = finishColor || tones[h % tones.length];
    return {
      hasPhoto: false,
      style: {
        backgroundColor: base,
        backgroundImage: `
          radial-gradient(circle at 18% 26%, rgba(42,40,38,0.40) 0 3px, transparent 3.5px),
          radial-gradient(circle at 64% 42%, rgba(255,252,246,0.58) 0 4px, transparent 4.5px),
          radial-gradient(circle at 42% 78%, rgba(92,82,70,0.36) 0 3.5px, transparent 4px),
          radial-gradient(circle at 82% 72%, rgba(38,40,44,0.34) 0 2.5px, transparent 3px),
          radial-gradient(circle at 28% 58%, rgba(248,244,236,0.50) 0 2.5px, transparent 3px),
          linear-gradient(145deg, rgba(255,255,255,0.12), rgba(0,0,0,0.14))
        `,
        backgroundSize: '62px 62px, 62px 62px, 62px 62px, 62px 62px, 62px 62px, 100% 100%',
      },
    };
  }
  if (grain === 'ribbed' || (!grain && /地毯|carpet|方块|e61|木丝|格栅/i.test(hay))) {
    const tones = ['#4A4E56', '#5B5954', '#3E434B', '#645F58', '#4F555E'];
    const base = finishColor || tones[h % tones.length];
    return {
      hasPhoto: false,
      style: {
        backgroundColor: base,
        backgroundImage: `
          repeating-linear-gradient(0deg, rgba(255,255,255,0.06) 0 1px, transparent 1px 4px),
          repeating-linear-gradient(90deg, rgba(0,0,0,0.20) 0 1px, transparent 1px 5px),
          linear-gradient(155deg, rgba(255,255,255,0.08), rgba(0,0,0,0.18))
        `,
      },
    };
  }
  if (grain === 'gloss') {
    const base = finishColor || card.color || '#D8D6D0';
    return {
      hasPhoto: false,
      style: {
        backgroundColor: base,
        backgroundImage: `
          linear-gradient(132deg, rgba(255,255,255,0.34) 0%, rgba(255,255,255,0.06) 36%, transparent 52%, rgba(0,0,0,0.16) 100%)
        `,
      },
    };
  }
  if (/弹性|optima|walton|linoleum|亚麻|卷材/i.test(hay)) {
    const tones = ['#6B7670', '#7B776E', '#5B656B', '#878277'];
    const base = finishColor || tones[h % tones.length];
    return {
      hasPhoto: false,
      style: {
        backgroundColor: base,
        backgroundImage: `
          radial-gradient(rgba(255,255,255,0.16) 0.85px, transparent 0.85px),
          radial-gradient(rgba(0,0,0,0.18) 0.85px, transparent 0.85px),
          linear-gradient(150deg, rgba(255,255,255,0.10), rgba(0,0,0,0.16))
        `,
        backgroundSize: '12px 12px, 19px 19px, 100% 100%',
        backgroundPosition: '0 0, 5px 7px, 0 0',
      },
    };
  }
  const isCustomHex = card.color && !/^#(9BA1B0|8E929B|888888|C6C5C0)$/i.test(card.color);
  const stoneTones = ['#9B978E', '#85888C', '#ACA69B', '#72777E', '#B6B1A8'];
  const base = finishColor || (isCustomHex ? card.color : stoneTones[h % stoneTones.length]);
  return {
    hasPhoto: !finish && Boolean(card.imageUrl),
    style: {
      backgroundColor: base,
      backgroundImage: `
        linear-gradient(145deg, rgba(255,255,255,0.14) 0%, transparent 46%, rgba(0,0,0,0.18) 100%),
        repeating-linear-gradient(0deg, rgba(255,255,255,0.04) 0 1px, transparent 1px 46px),
        repeating-linear-gradient(90deg, rgba(0,0,0,0.07) 0 1px, transparent 1px 46px)
      `,
    },
  };
}

function FireBadge({ card, canEnrich = false }: { card: NovaCard; canEnrich?: boolean }) {
  const rating = card.fireRating && card.fireRating !== '待补充'
    ? card.fireRating.replace(/（模拟基准）$/, '')
    : null;
  if (!rating) {
    return (
      <span
        className="rn-fire-pill is-pending"
        title={canEnrich ? '暂无公开防火检测报告引用，建议点击「联网补缺」检索 TDS' : '暂无公开防火检测报告引用'}
      >
        防火 待补充
      </span>
    );
  }
  const cited = card.fireEvidence === 'cited' && Boolean(card.fireCiteUrl || card.sourceUrl);
  const citeUrl = card.fireCiteUrl || card.sourceUrl || undefined;
  const tip = card.fireCite || (cited ? '已核对官方标准/手册出处' : '未见明确检测报告引用，采购前须核验官方 TDS');
  if (cited && citeUrl) {
    return (
      <a
        href={citeUrl}
        target="_blank"
        rel="noreferrer"
        className="rn-fire-pill is-cited"
        title={`已核出处：${tip}`}
      >
        <ShieldCheck size={10} />
        <span>防火 {rating}</span>
        <ExternalLink size={9} />
      </a>
    );
  }
  return (
    <span className="rn-fire-pill is-unverified" title={tip}>
      <ShieldAlert size={10} />
      <span>防火 {rating} · 待核报告</span>
    </span>
  );
}

function currencySymbol(cur?: string): string {
  const c = (cur || 'CNY').toUpperCase();
  if (c === 'CNY' || c === 'RMB') return '¥';
  if (c === 'HKD') return 'HK$';
  if (c === 'JPY') return 'JP¥';
  if (c === 'USD') return '$';
  if (c === 'EUR') return '€';
  if (c === 'GBP') return '£';
  return `${c} `;
}

function quoteUnitSuffix(unit?: string): string {
  if (!unit || unit === 'm2') return '/m²';
  if (unit === 'm3') return '/m³';
  if (unit === 'm2/day') return '/m²·天';
  if (unit === 'm2/month') return '/m²·月';
  if (unit === 'ton') return '/吨';
  if (unit === 'sheet') return '/张';
  if (unit === 'bucket') return '/桶';
  if (unit === 'box') return '/箱';
  if (unit === 'lot') return '/批';
  if (unit === 'kg') return '/kg';
  return `/${unit}`;
}

export function formatPriceBadge(
  card: NovaCard,
  regionFactor = 1.0,
  costLens: CostLensId = 'material_only',
): {
  main: string;
  sub?: string;
  isAnchor?: boolean;
  tone?: 'verified' | 'converted' | 'market' | 'gov' | 'baseline';
} {
  const pa = card.priceAnchor ?? fallbackAnchorFor(card);
  const cal = resolveCalibratedAnchor(pa, regionFactor, costLens);
  if (card.unitPrice != null) {
    const val =
      costLens === 'installed_ref' && pa.scope !== 'installed'
        ? Math.round((card.unitPrice + (pa.installAddonM2 || 0) * regionFactor) * 10) / 10
        : card.unitPrice;
    const isDemo = card.sourceKind === 'study_mock' || card.sourceKind === 'wall_library';
    return {
      main: fmtUnitPrice(val, 'm²'),
      sub: costLens === 'installed_ref' ? '含辅工参考' : isDemo ? '示例参考价' : '已填实价',
      isAnchor: false,
      tone: 'verified',
    };
  }
  if (cal) {
    const tierMap: Record<string, { prefix: string; tone: 'verified' | 'converted' | 'market' | 'gov' | 'baseline' }> = {
      sku_verified: { prefix: '', tone: 'verified' },
      sku_converted: { prefix: '≈ ', tone: 'converted' },
      market_quote: { prefix: '市场参考 ≈ ', tone: 'market' },
      gov_info: { prefix: '信息价 ≈ ', tone: 'gov' },
      category_baseline: { prefix: '同类区间 ≈ ', tone: 'baseline' },
      surface_reserve: { prefix: '同类区间 ≈ ', tone: 'baseline' },
    };
    const spec = tierMap[cal.anchorTier] ?? { prefix: '≈ ', tone: 'baseline' };
    return {
      main: `${spec.prefix}${fmtUnitPrice(cal.anchorM2, 'm²')}`,
      sub: costLens === 'installed_ref' ? `${cal.basisLabel} +辅工` : cal.basisLabel,
      isAnchor: cal.anchorTier !== 'sku_verified',
      tone: spec.tone,
    };
  }
  const firstQuote = card.priceQuotes?.[0];
  if (firstQuote && firstQuote.amount != null) {
    const sym = currencySymbol(firstQuote.currency);
    const unit = quoteUnitSuffix(firstQuote.priceUnit);
    return {
      main: `${sym}${firstQuote.amount}${unit}`,
      sub: card.priceQuotes && card.priceQuotes.length > 1 ? '多口径参考' : '参考标价',
      isAnchor: true,
      tone: 'converted',
    };
  }
  return { main: '锚点待算', isAnchor: true, tone: 'baseline' };
}

export function PriceSpectrumBar({
  card,
  regionFactor = 1.0,
  costLens = 'material_only',
  compact = false,
}: {
  card: NovaCard;
  regionFactor?: number;
  costLens?: CostLensId;
  compact?: boolean;
}) {
  // Never draw a synthetic range bar when an explicit unit price is already entered
  if (card.unitPrice != null) return null;
  const pa = card.priceAnchor ?? fallbackAnchorFor(card);
  const cal = resolveCalibratedAnchor(pa, regionFactor, costLens);
  if (!cal) return null;
  const span = Math.max(1, cal.highM2 - cal.lowM2);
  const rawPct = cal.highM2 > cal.lowM2 ? ((cal.anchorM2 - cal.lowM2) / span) * 100 : 50;
  const pct = Math.max(8, Math.min(92, rawPct));
  const tierTone =
    cal.anchorTier === 'sku_verified' || cal.anchorTier === 'sku_converted'
      ? 'is-verified'
      : cal.anchorTier === 'market_quote' || cal.anchorTier === 'gov_info'
        ? 'is-evidenced'
        : 'is-baseline';
  const tipParts = [
    `${cal.basisLabel}：¥${cal.lowM2}–${cal.highM2}/m²（锚点 ¥${cal.anchorM2}/m²）`,
    pa.formulaNote || '',
    costLens === 'installed_ref' && cal.addonM2 > 0 ? `已含典型辅工参考 +¥${cal.addonM2}/m²` : '',
    pa.taxMode === 'excluded' ? '市政除税口径' : '',
    pa.scope === 'with_subframe' ? '含配套龙骨/干挂系统' : '',
  ].filter(Boolean);
  return (
    <div className={`rn-price-spectrum ${tierTone} ${compact ? 'is-compact' : ''}`} title={tipParts.join(' · ')}>
      <div className="rn-ps-head code-mono">
        <span className="rn-ps-tier">{cal.basisLabel}</span>
        <span className="rn-ps-range">
          {Math.round(cal.lowM2) === Math.round(cal.highM2)
            ? `≈ ¥${Math.round(cal.anchorM2)}/m²`
            : `¥${Math.round(cal.lowM2)}–${Math.round(cal.highM2)}/m²`}
        </span>
      </div>
      <div className="rn-ps-track" aria-hidden="true">
        <span className="rn-ps-fill" style={{ width: `${pct}%` }} />
        <i className="rn-ps-marker" style={{ left: `${pct}%` }} />
      </div>
      {!compact && pa.formulaNote && (
        <div className="rn-ps-formula code-mono">{pa.formulaNote}</div>
      )}
    </div>
  );
}

/* ==========================================================================
 * MODE 1: TRUE SPATIAL 3D COVERFLOW EXHIBITION RACK (立体漫游)
 *
 * Key upgrades over flat scroll carousels:
 * - True per-card `perspective(960px)` directly in each slab's GPU transform
 *   (no `overflow` / `mask-image` flattening!).
 * - Tight architectural spatial fan (7-9 slabs visible simultaneously with
 *   realistic overlapping Z-depth, dynamic brightness lighting, and floor reflection).
 * - Continuous 60fps damped spring physics (`currentPos` -> `targetPos`) with
 *   wheel momentum, drag-to-flick inertia, click-to-focus, and velocity lean.
 * - Interactive cursor micro-tilt + moving specular studio sheen on hero slab.
 * - Rauno dock-magnified interactive tick scrub rail below the stage.
 * ========================================================================== */
export function MaterialCarousel3D({
  items,
  actions,
}: {
  items: NovaCard[];
  actions: LibraryViewActions;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const cardRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const sheenRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const railRef = useRef<HTMLDivElement>(null);

  const initialIdx = items.length > 5 ? 3 : Math.floor(items.length / 2);
  const [activeIdx, setActiveIdx] = useState(initialIdx);
  const [preview3DId, setPreview3DId] = useState<string | null>(null);
  const [hoverRailIdx, setHoverRailIdx] = useState<number | null>(null);
  const [selectedFinishes, setSelectedFinishes] = useState<Record<string, string>>({});
  const [expandedQuotesId, setExpandedQuotesId] = useState<string | null>(null);

  // Physics engine state (kept in refs for zero-alloc 60fps rAF loop)
  const phys = useRef({
    current: initialIdx,
    target: initialIdx,
    velocity: 0,
    dragging: false,
    dragStartX: 0,
    dragStartTarget: initialIdx,
    dragMoved: false,
    lastPointerX: 0,
    lastPointerT: 0,
    tiltX: 0,
    tiltY: 0,
    sheenX: 50,
    sheenY: 25,
    rafId: null as number | null,
    wheelSnapTimer: null as number | null,
  });

  const clampTarget = useCallback(
    (v: number) => Math.max(0, Math.min(Math.max(0, items.length - 1), v)),
    [items.length],
  );

  // Paint every slab's 3D transform & studio lighting directly to DOM at 60fps
  const paintFrame = useCallback(() => {
    const p = phys.current;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const n = items.length;
    if (n === 0) return;

    const stageW = stageRef.current?.clientWidth ?? 1200;
    const compact = stageW < 860;
    const heroSpread = compact ? 156 : 212;
    const outerStep = compact ? 86 : 114;

    const pos = p.current;
    const velLean = reduced ? 0 : Math.max(-7, Math.min(7, p.velocity * 18));

    for (let i = 0; i < n; i++) {
      const el = cardRefs.current[i];
      if (!el) continue;
      const d = i - pos;
      const absD = Math.abs(d);

      // Cull distant slabs beyond +/- 4.6 for crisp 60fps compositing
      if (absD > 4.8) {
        el.style.visibility = 'hidden';
        el.style.pointerEvents = 'none';
        continue;
      }
      el.style.visibility = 'visible';
      el.style.pointerEvents = absD < 3.6 ? 'auto' : 'none';

      const sign = d < 0 ? -1 : d > 0 ? 1 : 0;

      // Non-linear spatial fan curve: hero breathes cleanly, neighbors tuck into overlapping depth
      let tx: number;
      if (absD <= 1) {
        tx = d * heroSpread;
      } else {
        tx = sign * (heroSpread + (absD - 1) * outerStep);
      }

      if (reduced) {
        const scale = Math.max(0.74, 1 - absD * 0.1);
        el.style.transform = `translate3d(${tx.toFixed(1)}px, 0, 0) scale(${scale.toFixed(3)})`;
        el.style.opacity = String(Math.max(0, 1 - Math.max(0, absD - 2.2) * 0.45).toFixed(3));
        el.style.filter = absD < 0.35 ? 'none' : `brightness(${Math.max(0.5, 1 - absD * 0.16).toFixed(2)})`;
        el.style.zIndex = String(100 - Math.round(absD * 18));
        continue;
      }

      // Smooth CoverFlow rotation curve: 0deg at center -> ~46deg at |d|=1 -> ~58deg at outer cascade
      const angleBase = sign * (Math.min(1, absD) * 46 + Math.max(0, absD - 1) * 5.2);
      const isHero = absD < 0.35;
      const heroWeight = Math.max(0, 1 - absD * 2.8);
      const rotateY = -angleBase + velLean + (isHero ? p.tiltY * heroWeight : 0);
      const rotateX = isHero ? p.tiltX * heroWeight : 0;

      // Receding Z depth + subtle vertical arc
      const tz = -(Math.min(1, absD) * 145 + Math.max(0, absD - 1) * 56);
      const ty = Math.min(1, absD) * 12 + Math.max(0, absD - 1) * 4;
      const scale = Math.max(0.68, 1 - Math.min(1, absD) * 0.12 - Math.max(0, absD - 1) * 0.055);

      // Perspective directly inside each card's transform guarantees true 3D trapezoidal foreshortening!
      el.style.transform = `perspective(960px) translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, ${tz.toFixed(1)}px) rotateY(${rotateY.toFixed(2)}deg) rotateX(${rotateX.toFixed(2)}deg) scale(${scale.toFixed(3)})`;

      // Studio lighting falloff: center slab illuminated cleanly, flanking slabs recede into ambient shade
      const brightness = Math.max(0.36, 1 - Math.min(1, absD) * 0.26 - Math.max(0, absD - 1) * 0.12);
      const opacity = absD > 3.2 ? Math.max(0, 1 - (absD - 3.2) * 0.72) : 1;
      el.style.opacity = opacity.toFixed(3);
      el.style.filter = absD < 0.04 ? 'none' : `brightness(${brightness.toFixed(3)})`;
      el.style.zIndex = String(100 - Math.round(absD * 18));

      // Directional studio sheen on the hero specimen plate
      const sheen = sheenRefs.current[i];
      if (sheen) {
        if (heroWeight > 0.05) {
          sheen.style.opacity = (heroWeight * 0.75).toFixed(2);
          sheen.style.background = `radial-gradient(circle at ${p.sheenX.toFixed(1)}% ${p.sheenY.toFixed(1)}%, rgba(255,255,255,0.28) 0%, rgba(255,255,255,0.06) 34%, transparent 68%)`;
        } else {
          sheen.style.opacity = '0';
        }
      }
    }

    const nearest = Math.max(0, Math.min(n - 1, Math.round(pos)));
    setActiveIdx((prev) => (prev === nearest ? prev : nearest));
  }, [items.length]);

  const startLoop = useCallback(() => {
    const p = phys.current;
    if (p.rafId !== null) return;
    const step = () => {
      const diff = p.target - p.current;
      const stiffness = p.dragging ? 0.28 : 0.14;
      const prev = p.current;
      p.current += diff * stiffness;
      p.velocity = p.current - prev;

      paintFrame();

      const settled = !p.dragging && Math.abs(diff) < 0.0012 && Math.abs(p.velocity) < 0.0012;
      if (settled) {
        p.current = p.target;
        p.velocity = 0;
        paintFrame();
        p.rafId = null;
      } else {
        p.rafId = requestAnimationFrame(step);
      }
    };
    p.rafId = requestAnimationFrame(step);
  }, [paintFrame]);

  const goTo = useCallback(
    (idx: number) => {
      phys.current.target = clampTarget(Math.round(idx));
      startLoop();
    },
    [clampTarget, startLoop],
  );

  // Sync on dataset changes & resize
  useLayoutEffect(() => {
    const p = phys.current;
    const nextInit = items.length > 5 ? 3 : Math.floor(items.length / 2);
    const clamped = Math.max(0, Math.min(Math.max(0, items.length - 1), nextInit));
    p.current = clamped;
    p.target = clamped;
    p.velocity = 0;
    setActiveIdx(clamped);
    paintFrame();

    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(paintFrame) : null;
    if (ro && stageRef.current) ro.observe(stageRef.current);
    return () => {
      ro?.disconnect();
      if (p.rafId !== null) {
        cancelAnimationFrame(p.rafId);
        p.rafId = null;
      }
      if (p.wheelSnapTimer !== null) clearTimeout(p.wheelSnapTimer);
    };
  }, [items, paintFrame]);

  // Smooth mouse wheel glide + soft magnetic snap to nearest slab after wheel settles
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      const p = phys.current;
      p.target = clampTarget(p.target + delta * 0.0038);
      startLoop();
      if (p.wheelSnapTimer !== null) clearTimeout(p.wheelSnapTimer);
      p.wheelSnapTimer = window.setTimeout(() => {
        p.target = clampTarget(Math.round(p.target));
        startLoop();
      }, 150);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [clampTarget, startLoop]);

  const active = items[activeIdx] ?? items[0];
  if (!active) return null;

  const activeAdded = actions.poolIds.has(active.id);
  const activeProv = actions.provOf(active);
  const show3D = preview3DId === active.id;

  const scrubFromRail = (clientX: number, snap = false) => {
    const rail = railRef.current;
    if (!rail || items.length <= 1) return;
    const rect = rail.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const idx = ratio * (items.length - 1);
    phys.current.target = snap ? Math.round(idx) : idx;
    startLoop();
  };

  return (
    <div
      className="rn-c3d-root"
      tabIndex={0}
      aria-label="材料库立体横向漫游"
      onKeyDown={(e) => {
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          goTo(Math.round(phys.current.target) + 1);
        } else if (e.key === 'ArrowLeft') {
          e.preventDefault();
          goTo(Math.round(phys.current.target) - 1);
        } else if (e.key === 'Home') {
          e.preventDefault();
          goTo(0);
        } else if (e.key === 'End') {
          e.preventDefault();
          goTo(items.length - 1);
        }
      }}
    >
      {/* Borderless Spatial 3D Exhibition Stage */}
      <div
        ref={stageRef}
        className="rn-c3d-theater"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          if ((e.target as HTMLElement).closest('button.rn-c3d-nav, .rn-c3d-3dbox')) return;
          const p = phys.current;
          p.dragging = true;
          p.dragMoved = false;
          p.dragStartX = e.clientX;
          p.dragStartTarget = p.target;
          p.lastPointerX = e.clientX;
          p.lastPointerT = performance.now();
        }}
        onPointerMove={(e) => {
          const p = phys.current;
          const rect = e.currentTarget.getBoundingClientRect();
          if (p.dragging) {
            const dx = e.clientX - p.dragStartX;
            if (!p.dragMoved && Math.abs(dx) > 6) {
              p.dragMoved = true;
              if (!e.currentTarget.hasPointerCapture(e.pointerId)) {
                e.currentTarget.setPointerCapture(e.pointerId);
              }
            }
            if (!p.dragMoved) return;
            // Subtle rubber-band past edges
            const raw = p.dragStartTarget - dx / 185;
            const maxIdx = Math.max(0, items.length - 1);
            if (raw < 0) p.target = raw * 0.28;
            else if (raw > maxIdx) p.target = maxIdx + (raw - maxIdx) * 0.28;
            else p.target = raw;
            const now = performance.now();
            const dt = Math.max(8, now - p.lastPointerT);
            p.velocity = -(e.clientX - p.lastPointerX) / dt * 0.08;
            p.lastPointerX = e.clientX;
            p.lastPointerT = now;
            startLoop();
          } else {
            // Subtle cursor micro-tilt & studio specular sheen on center hero slab
            const nx = ((e.clientX - rect.left) / rect.width - 0.5) * 2;
            const ny = ((e.clientY - rect.top) / rect.height - 0.5) * 2;
            p.tiltY = nx * 5.5;
            p.tiltX = -ny * 4.0;
            p.sheenX = 50 + nx * 36;
            p.sheenY = 38 + ny * 32;
            paintFrame();
          }
        }}
        onPointerUp={(e) => {
          const p = phys.current;
          if (!p.dragging) return;
          p.dragging = false;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          // Momentum flick + magnetic snap to integer slab
          const flickBoost = p.dragMoved ? Math.max(-2.2, Math.min(2.2, p.velocity * 4.5)) : 0;
          p.target = clampTarget(Math.round(p.target + flickBoost));
          startLoop();
        }}
        onPointerCancel={() => {
          const p = phys.current;
          p.dragging = false;
          p.target = clampTarget(Math.round(p.target));
          startLoop();
        }}
        onPointerLeave={() => {
          const p = phys.current;
          p.tiltX = 0;
          p.tiltY = 0;
          p.sheenX = 50;
          p.sheenY = 25;
          paintFrame();
        }}
      >
        {/* Subtle Studio Exhibition Plinth Horizon Glow */}
        <div className="rn-c3d-plinth" aria-hidden="true" />

        <button
          type="button"
          className="rn-c3d-nav is-prev"
          aria-label="上一个材料"
          disabled={activeIdx <= 0}
          onClick={() => goTo(activeIdx - 1)}
        >
          <ChevronLeft size={16} />
        </button>

        <div className="rn-c3d-deck">
          {items.map((card, i) => {
            const isCenter = i === activeIdx;
            const added = actions.poolIds.has(card.id);
            const activeFin = card.finishes?.find((f) => f.id === selectedFinishes[card.id]) ?? null;
            const visual = plateAppearance(card, activeFin);
            const priceTag = formatPriceBadge(card, actions.regionFactor, actions.costLens);
            return (
              <button
                key={card.id}
                ref={(el) => {
                  cardRefs.current[i] = el;
                }}
                type="button"
                className={`rn-c3d-slab ${isCenter ? 'is-center' : ''} ${added ? 'is-added' : ''}`}
                onClick={() => {
                  if (phys.current.dragMoved) return;
                  if (!isCenter) goTo(i);
                }}
              >
                <div className="rn-c3d-slab-face" style={visual.style}>
                  {isCenter && show3D ? (
                    <div
                      className="rn-c3d-3dbox"
                      onClick={(e) => e.stopPropagation()}
                      onPointerDown={(e) => e.stopPropagation()}
                    >
                      <Suspense fallback={<div className="code-mono rn-muted-tag" style={{ padding: 12 }}>加载 3D…</div>}>
                        <MaterialSwatch3D
                          imageUrl={ensureSwatchUrl(activeFin ? undefined : card.imageUrl, activeFin?.color ?? card.color)}
                          name={activeFin ? `${card.name} · ${activeFin.label}` : card.name}
                          color={activeFin?.color ?? card.color}
                        />
                      </Suspense>
                    </div>
                  ) : visual.hasPhoto && card.imageUrl ? (
                    <img
                      src={card.imageUrl}
                      alt={card.name}
                      draggable={false}
                      onError={(e) => {
                        e.currentTarget.hidden = true;
                      }}
                    />
                  ) : null}
                  {/* Dynamic Studio Specular Reflection Layer */}
                  <span
                    ref={(el) => {
                      sheenRefs.current[i] = el;
                    }}
                    className="rn-c3d-sheen"
                    aria-hidden="true"
                  />
                  <span className="rn-c3d-idx code-mono">{String(i + 1).padStart(2, '0')}</span>
                  {added && <span className="rn-c3d-pin code-mono">已入池</span>}
                </div>

                <div className="rn-c3d-slab-foot">
                  <div className="rn-c3d-slab-meta">
                    <strong title={card.name}>{card.name}</strong>
                    <small className="code-mono">
                      {card.brand || actions.categoryOf(card)}
                      {card.finishes && card.finishes.length > 1 ? ` · ${card.finishes.length}色` : ''}
                    </small>
                  </div>
                  <span className="code-mono rn-c3d-slab-price">
                    {priceTag.main}
                  </span>
                </div>
              </button>
            );
          })}
        </div>

        <button
          type="button"
          className="rn-c3d-nav is-next"
          aria-label="下一个材料"
          disabled={activeIdx >= items.length - 1}
          onClick={() => goTo(activeIdx + 1)}
        >
          <ChevronRight size={16} />
        </button>
      </div>

      {/* Rauno Magnified Interactive Scrub Tick Rail */}
      <div className="rn-c3d-rail-wrap">
        <span className="code-mono rn-c3d-counter">
          {String(activeIdx + 1).padStart(2, '0')} / {String(items.length).padStart(2, '0')}
        </span>

        <div
          ref={railRef}
          className="rn-c3d-rail"
          role="slider"
          tabIndex={0}
          aria-label="拖动快速切换材料标本"
          aria-valuemin={1}
          aria-valuemax={items.length}
          aria-valuenow={activeIdx + 1}
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
              e.preventDefault();
              goTo(activeIdx + 1);
            } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
              e.preventDefault();
              goTo(activeIdx - 1);
            } else if (e.key === 'Home') {
              e.preventDefault();
              goTo(0);
            } else if (e.key === 'End') {
              e.preventDefault();
              goTo(items.length - 1);
            }
          }}
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            scrubFromRail(e.clientX, false);
          }}
          onPointerMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            setHoverRailIdx(Math.round(ratio * (items.length - 1)));
            if (e.buttons === 1) scrubFromRail(e.clientX, false);
          }}
          onPointerUp={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
            scrubFromRail(e.clientX, true);
          }}
          onPointerLeave={() => setHoverRailIdx(null)}
        >
          {items.map((card, i) => {
            const distActive = Math.abs(i - activeIdx);
            const distHover = hoverRailIdx == null ? 99 : Math.abs(i - hoverRailIdx);
            const lift = Math.max(
              distActive === 0 ? 1 : distActive === 1 ? 0.45 : 0,
              distHover === 0 ? 0.9 : distHover === 1 ? 0.55 : distHover === 2 ? 0.25 : 0,
            );
            return (
              <span
                key={card.id}
                className={`rn-c3d-tick ${i === activeIdx ? 'is-active' : ''}`}
                style={{ transform: `scaleY(${(0.45 + lift * 0.95).toFixed(2)})` }}
                title={`${String(i + 1).padStart(2, '0')} · ${card.name}`}
              />
            );
          })}
        </div>

        <span className="code-mono rn-muted-tag">滚轮 · 拖拽 · 键控</span>
      </div>

      {/* Ultra-Clean Floating Specimen Ledger (All Key Boxes: Material, Fire Citation, Colorways, PDF, Price Range) */}
      <div className="rn-c3d-ledger">
        <div className="rn-c3d-ledger-left">
          <div className="rn-c3d-ledger-title">
            <h3>{active.name}</h3>
            <span className="code-mono rn-muted-tag">
              {active.brand || '未标注供应商'} · {active.spec}
              {active.materialComposition ? ` · ${active.materialComposition}` : ''}
            </span>
          </div>
          {/* Row 1: Identity (category · thickness · pack · coverage · EPD) */}
          <div className="rn-c3d-ledger-specs rn-c3d-ledger-identity code-mono">
            <span>{actions.categoryOf(active)}</span>
            {active.thickness && active.thickness !== '待补充' && <span>厚 {active.thickness}</span>}
            {active.packSizeM2 != null ? (
              <span title={active.packSizeFormula || '包装覆盖面积'}>
                {fmtArea(active.packSizeM2)}/{active.packUnit || '箱'}
                {active.packSizeDerived ? ' (推算)' : ''}
              </span>
            ) : active.packPiecesPerBox != null ? (
              <span title="原件仅列每箱片数，缺单片尺寸，未自动推算面积">每箱 {active.packPiecesPerBox} 片</span>
            ) : null}
            {active.domain === 'floor' && active.slipGrade !== 'unknown' && (
              <span title={active.slipCite || '防滑等级'}>
                防滑 {active.slipGrade}{active.slipEvidence === 'cited' ? ' ✓' : ''}
              </span>
            )}
            {active.domain === 'ceiling' && active.nrc && <span>NRC {active.nrc}</span>}
            {active.coverage && <span title="理论涂布率（涂料施工参考）">涂布 {active.coverage}</span>}
            {active.epdGwpA1A3 != null && (
              <span>
                碳排 {active.epdGwpA1A3} kg CO₂e{active.epdUnit ? `/${active.epdUnit}` : ' (单位待核)'}
                {active.epdNode ? ` · ${active.epdNode.toUpperCase()}` : ''}
              </span>
            )}
          </div>
          {/* Row 2: Evidence (fire · provenance · brochure · source · subtle live-enrich link) */}
          <div className="rn-c3d-ledger-specs rn-c3d-ledger-evidence code-mono">
            <FireBadge card={active} canEnrich={Boolean(actions.onEnrich)} />
            {active.evidenceConflicts && active.evidenceConflicts.length > 0 && (
              <span
                className="rn-conflict-tag"
                title={active.evidenceConflicts.map((c) => c.note).join('；')}
              >
                ⚠ {active.evidenceConflicts[0].field.toUpperCase()} 多值待核
              </span>
            )}
            <span className={`ed-prov-tag is-${activeProv.tone}`}>● {activeProv.label}</span>
            {active.brochureUrl && (
              <a
                href={active.brochureUrl}
                target="_blank"
                rel="noreferrer"
                className="rn-inline-src is-pdf"
                title={active.brochureTitle || '打开电子样册 / 色卡 PDF'}
              >
                <FileText size={10} /> 样册/色卡 PDF <ExternalLink size={9} />
              </a>
            )}
            {active.sources[0]?.url && active.sources[0].url !== active.brochureUrl && (
              <a href={active.sources[0].url} target="_blank" rel="noreferrer" className="rn-inline-src">
                {active.sources[0].kind || '规格来源'} <ExternalLink size={9} />
              </a>
            )}
            {(() => {
              const gaps = actions.onEnrich ? enrichGaps(active) : [];
              if (!actions.onEnrich || gaps.length === 0) return null;
              const busyThis = actions.enrichingId === active.id;
              return (
                <button
                  type="button"
                  className="rn-enrich-link code-mono"
                  aria-busy={busyThis || undefined}
                  disabled={actions.enrichingId !== null && actions.enrichingId !== undefined}
                  title={`联网补缺：${gaps.join('、')}`}
                  onClick={() => actions.onEnrich?.(active)}
                >
                  <Sparkles size={11} />
                  {busyThis ? '补缺中…' : `联网补缺 · ${gaps.join(' / ')}`}
                </button>
              );
            })()}
          </div>

          {active.priceQuotes && active.priceQuotes.length > 0 && (() => {
            const expanded = expandedQuotesId === active.id;
            const visibleQuotes = expanded ? active.priceQuotes : active.priceQuotes.slice(0, 3);
            return (
              <div className="rn-quote-ledger code-mono" aria-label="多口径价格记录">
                {visibleQuotes.map((q, idx) => {
                  const kindLabel =
                    q.priceKind === 'manufacturer_list' ? '厂家表价' :
                    q.priceKind === 'gov_info' ? '政府信息价' :
                    q.priceKind === 'bid_line' ? '中标价' :
                    q.priceKind === 'retail_snapshot' ? '零售快照' : '供应商报价';
                  const sym = currencySymbol(q.currency);
                  const unitLabel = quoteUnitSuffix(q.priceUnit);
                  const valText = q.amount != null
                    ? `${sym}${q.amount}${unitLabel}`
                    : q.priceLow != null && q.priceHigh != null
                      ? `${sym}${q.priceLow}–${q.priceHigh}${unitLabel}`
                      : q.note || '见原件';
                  const taxTxt = q.taxMode === 'included' ? '含税' : q.taxMode === 'excluded' ? '除税' : '';
                  return (
                    <span key={`${q.id}-${idx}`} className="rn-quote-pill" title={q.note || q.sourceLabel || kindLabel}>
                      <strong>{kindLabel}</strong>
                      <span>{valText}</span>
                      {(q.region || taxTxt) && <em>{[q.region, taxTxt].filter(Boolean).join('·')}</em>}
                      {q.validUntil && <em>至 {q.validUntil}</em>}
                      {q.sourceUrl && (
                        <a href={q.sourceUrl} target="_blank" rel="noreferrer" aria-label={`打开${kindLabel}来源`}>
                          <ExternalLink size={9} />
                        </a>
                      )}
                    </span>
                  );
                })}
                {active.priceQuotes.length > 3 && (
                  <button
                    type="button"
                    className="rn-scope-pill"
                    onClick={() => setExpandedQuotesId(expanded ? null : active.id)}
                  >
                    {expanded ? '收起报价' : `展开全部 ${active.priceQuotes.length} 笔`}
                  </button>
                )}
              </div>
            );
          })()}

          {active.finishes && active.finishes.length > 0 && (() => {
            const curFin = active.finishes.find((f) => f.id === selectedFinishes[active.id]) ?? active.finishes[0];
            return (
              <div className="rn-swatch-strip">
                <span className="code-mono rn-swatch-label">标准色卡 ({active.finishes.length})</span>
                <div className="rn-swatch-dots" role="radiogroup" aria-label="切换标准色卡纹样">
                  {active.finishes.map((f) => {
                    const isSel = curFin?.id === f.id;
                    return (
                      <button
                        key={f.id}
                        type="button"
                        role="radio"
                        aria-checked={isSel}
                        aria-label={`切换色卡 ${f.label}${f.code ? ` ${f.code}` : ''}`}
                        className={`rn-swatch-dot ${isSel ? 'is-on' : ''}`}
                        style={{ backgroundColor: f.color }}
                        title={`${f.label}${f.code ? ` (${f.code})` : ''} · ${f.feelNote || f.grain}`}
                        onClick={() => setSelectedFinishes((prev) => ({ ...prev, [active.id]: f.id }))}
                      />
                    );
                  })}
                </div>
                {curFin && (
                  <span className="code-mono rn-swatch-active">
                    {curFin.label}{curFin.code ? ` · ${curFin.code}` : ''}{curFin.feelNote && curFin.feelNote !== curFin.label ? ` (${curFin.feelNote})` : ''}
                  </span>
                )}
              </div>
            );
          })()}
        </div>

        <div className="rn-c3d-ledger-right">
          {(() => {
            const p = formatPriceBadge(active, actions.regionFactor, actions.costLens);
            const hasExact = active.unitPrice != null;
            return (
              <div className={`rn-c3d-price ${hasExact ? 'display-light' : 'rn-price-range-box'}`}>
                <span className={hasExact ? undefined : 'code-mono rn-price-range-val'}>{p.main}</span>
                <PriceSpectrumBar
                  card={active}
                  regionFactor={actions.regionFactor}
                  costLens={actions.costLens}
                />
                {active.priceSourceUrl && (
                  <a href={active.priceSourceUrl} target="_blank" rel="noreferrer" className="code-mono rn-price-range-sub">
                    查看价格出处 <ExternalLink size={9} />
                  </a>
                )}
              </div>
            );
          })()}
          <div className="rn-c3d-actions">
            {actions.onFindSubstitutes && (
              <button
                type="button"
                className="ed-act-btn"
                title="寻找同质感、更低预算的替代材料（平替）"
                onClick={() => actions.onFindSubstitutes?.(active)}
              >
                <ArrowDownWideNarrow size={12} /> 找平替
              </button>
            )}
            {actions.onHuntPrices && (
              <button
                type="button"
                className={`ed-act-btn ${actions.huntingPriceId === active.id ? 'is-on' : ''}`}
                disabled={Boolean(actions.huntingPriceId)}
                title="实时检索公开市场价表、选材网与中标单价证据"
                onClick={() => actions.onHuntPrices?.(active)}
              >
                <Coins size={12} /> {actions.huntingPriceId === active.id ? '寻价中…' : '全网寻价'}
              </button>
            )}
            <button
              type="button"
              className={`ed-act-btn ${show3D ? 'is-on' : ''}`}
              title="切换 3D 材质小样"
              onClick={() => setPreview3DId((id) => (id === active.id ? null : active.id))}
            >
              <Box size={12} /> {show3D ? '2D' : '3D'}
            </button>
            <button
              type="button"
              className="ed-act-btn"
              disabled={actions.disabled || actions.editBlocked}
              title={actions.editBlocked ? '请先保存或撤销当前画布草稿后再编辑参数' : '编辑参数'}
              aria-label={`编辑 ${active.name} 参数`}
              onClick={() => actions.onEdit(active)}
            >
              <Pencil size={12} />
            </button>
            {active.sourceKind === 'team_private' && actions.onDeleteTeam && (!actions.teamIds || actions.teamIds.has(active.id)) && (
              <button
                type="button"
                className="ed-act-btn"
                title="从团队私有库删除"
                aria-label={`从团队私有库删除 ${active.name}`}
                onClick={() => actions.onDeleteTeam?.(active)}
              >
                <Trash2 size={12} />
              </button>
            )}
            <button
              type="button"
              className="ed-act-btn"
              disabled={activeAdded || actions.disabled}
              onClick={() => actions.onAdd(active)}
            >
              {activeAdded ? <Check size={12} /> : <Plus size={12} />}
              {activeAdded ? '已入池' : '入池'}
            </button>
            <button
              type="button"
              className="ed-act-btn is-primary"
              disabled={actions.disabled || actions.canApplyZone === false}
              title={actions.canApplyZone === false ? '当前底图尚未划分房间，请先提取轮廓或手动画区' : undefined}
              onClick={() => actions.onApply(active)}
            >
              <Pin size={12} /> 应用至 {actions.zoneName}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ==========================================================================
 * MODE 2: MINIMALIST OVERVIEW (极简总览 — 1px Hairline Architectural Index)
 * ========================================================================== */
export function MaterialMinimalOverview({
  groups,
  actions,
}: {
  groups: { title: string; items: NovaCard[] }[];
  actions: LibraryViewActions;
}) {
  return (
    <div className="rn-ov-root">
      <div className="rn-ov-head code-mono">
        <span>材料与品牌</span>
        <span>规格 / 厚度</span>
        <span>性能指标</span>
        <span>溯源</span>
        <span className="is-right">单价</span>
        <span className="is-right">操作</span>
      </div>
      {groups.map((group) => (
        <div key={group.title || 'all'} className="rn-ov-group">
          {group.title && (
            <div className="rn-ov-group-bar code-mono">
              <span>{group.title}</span>
              <span>{group.items.length}</span>
            </div>
          )}
          {group.items.map((card) => {
            const added = actions.poolIds.has(card.id);
            const prov = actions.provOf(card);
            const visual = plateAppearance(card);
            return (
              <div key={card.id} className={`rn-ov-row ${added ? 'is-added' : ''}`}>
                <div className="rn-ov-name-cell">
                  <span className="rn-ov-swatch" style={visual.style}>
                    {visual.hasPhoto && card.imageUrl && (
                      <img
                        src={card.imageUrl}
                        alt={card.name}
                        onError={(e) => {
                          e.currentTarget.hidden = true;
                        }}
                      />
                    )}
                  </span>
                  <div className="rn-ov-title-wrap">
                    <strong title={card.name}>{card.name}</strong>
                    <small className="code-mono">{card.brand || '未标注供应商'}</small>
                  </div>
                </div>

                <div className="rn-ov-spec-cell code-mono">
                  <span>{card.spec}</span>
                  {card.thickness && card.thickness !== '待补充' && <small>{card.thickness}</small>}
                </div>

                <div className="rn-ov-perf-cell code-mono">
                  <FireBadge card={card} canEnrich={Boolean(actions.onEnrich)} />
                  {card.domain === 'floor' && card.slipGrade !== 'unknown' && <span>{card.slipGrade}</span>}
                  {card.domain === 'ceiling' && card.nrc && <span>NRC {card.nrc}</span>}
                  {card.epdGwpA1A3 != null && <span>{card.epdGwpA1A3} kg CO₂e{card.epdUnit ? `/${card.epdUnit}` : ' (单位待核)'}</span>}
                </div>

                <div className="rn-ov-prov-cell code-mono">
                  <span className={`ed-prov-tag is-${prov.tone}`}>● {prov.label}</span>
                  {card.brochureUrl && (
                    <a href={card.brochureUrl} target="_blank" rel="noreferrer" className="rn-inline-src is-pdf" title={card.brochureTitle || '打开样册 PDF'}>
                      PDF ↗
                    </a>
                  )}
                </div>

                <div className="rn-ov-price-cell code-mono is-right">
                  {(() => {
                    const pb = formatPriceBadge(card, actions.regionFactor, actions.costLens);
                    return (
                      <div className="rn-ov-price-stack">
                        <strong>{pb.main}</strong>
                        {pb.sub && <small>{pb.sub}</small>}
                      </div>
                    );
                  })()}
                </div>

                <div className="rn-ov-act-cell is-right">
                  {actions.onFindSubstitutes && (
                    <button
                      type="button"
                      className="ed-mini-icon"
                      title="寻找同质感降本平替"
                      aria-label={`为 ${card.name} 寻找同质感平替`}
                      onClick={() => actions.onFindSubstitutes?.(card)}
                    >
                      <ArrowDownWideNarrow size={12} />
                    </button>
                  )}
                  {(() => {
                    const gaps = actions.onEnrich ? enrichGaps(card) : [];
                    if (!actions.onEnrich || gaps.length === 0) return null;
                    return (
                      <button
                        type="button"
                        className={`ed-mini-icon rn-enrich-btn ${actions.enrichingId === card.id ? 'is-on' : ''}`}
                        disabled={actions.enrichingId !== null && actions.enrichingId !== undefined}
                        title={`联网补缺：${gaps.join('、')}`}
                        aria-label={`联网补缺 ${card.name}：${gaps.join('、')}`}
                        onClick={() => actions.onEnrich?.(card)}
                      >
                        <Sparkles size={12} />
                      </button>
                    );
                  })()}
                  <button
                    type="button"
                    className="ed-mini-icon"
                    disabled={actions.disabled || actions.editBlocked}
                    title={actions.editBlocked ? '请先保存或撤销当前画布草稿后再编辑参数' : '编辑参数'}
                    aria-label={`编辑 ${card.name}`}
                    onClick={() => actions.onEdit(card)}
                  >
                    <Pencil size={12} />
                  </button>
                  {card.sourceKind === 'team_private' && actions.onDeleteTeam && (!actions.teamIds || actions.teamIds.has(card.id)) && (
                    <button
                      type="button"
                      className="ed-mini-icon"
                      title="从团队私有库删除"
                      aria-label={`从团队私有库删除 ${card.name}`}
                      onClick={() => actions.onDeleteTeam?.(card)}
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="ed-mini-icon"
                    disabled={added || actions.disabled}
                    title={added ? '已在比选池' : '加入比选池'}
                    aria-label={`将 ${card.name} 加入比选池`}
                    onClick={() => actions.onAdd(card)}
                  >
                    {added ? <Check size={12} /> : <Plus size={12} />}
                  </button>
                  <button
                    type="button"
                    className="rn-ov-apply"
                    disabled={actions.disabled || actions.canApplyZone === false}
                    title={actions.canApplyZone === false ? '当前底图尚未划分房间' : undefined}
                    onClick={() => actions.onApply(card)}
                  >
                    应用
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/* ==========================================================================
 * MODE 3: LARGE-IMAGE EXHIBITION GALLERY (大图展陈)
 * ========================================================================== */
export function MaterialLargeGallery({
  items,
  actions,
}: {
  items: NovaCard[];
  actions: LibraryViewActions;
}) {
  const [threeIds, setThreeIds] = useState<Set<string>>(() => new Set());
  const toggle3D = (id: string) =>
    setThreeIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div className="rn-lg-grid">
      {items.map((card) => {
        const added = actions.poolIds.has(card.id);
        const show3D = threeIds.has(card.id);
        const visual = plateAppearance(card);
        return (
          <article key={card.id} className={`rn-lg-card ${added ? 'is-added' : ''}`}>
            <div className="rn-lg-plate" style={visual.style}>
              {show3D ? (
                <Suspense fallback={<div className="code-mono rn-muted-tag" style={{ padding: 12 }}>加载 3D…</div>}>
                  <MaterialSwatch3D
                    imageUrl={ensureSwatchUrl(card.imageUrl, card.color)}
                    name={card.name}
                    color={card.color}
                  />
                </Suspense>
              ) : visual.hasPhoto && card.imageUrl ? (
                <img
                  src={card.imageUrl}
                  alt={card.name}
                  onError={(e) => {
                    e.currentTarget.hidden = true;
                  }}
                />
              ) : null}
              <div className="rn-lg-overlay-top">
                <span className="rn-lg-cat code-mono">{actions.categoryOf(card)}</span>
                <button
                  type="button"
                  className={`rn-lg-3d-btn code-mono ${show3D ? 'is-on' : ''}`}
                  title="切换 3D 样板"
                  onClick={() => toggle3D(card.id)}
                >
                  <Box size={11} /> {show3D ? '2D' : '3D'}
                </button>
              </div>
            </div>

            <div className="rn-lg-meta">
              <div className="rn-lg-row1">
                <strong title={card.name}>{card.name}</strong>
                <span className="display-light rn-lg-price">
                  {formatPriceBadge(card, actions.regionFactor, actions.costLens).main}
                </span>
              </div>
              <PriceSpectrumBar
                card={card}
                regionFactor={actions.regionFactor}
                costLens={actions.costLens}
                compact
              />
              <div className="rn-lg-row2">
                <span className="code-mono rn-lg-sub">
                  {card.brand || '公开目录'} · {card.spec}
                  {card.fireEvidence === 'cited' ? ` · 防火 ${card.fireRating}` : ''}
                  {card.finishes && card.finishes.length > 1 ? ` · ${card.finishes.length}色卡` : ''}
                  {card.domain === 'floor' && card.slipGrade !== 'unknown' ? ` · ${card.slipGrade}` : ''}
                  {card.domain === 'ceiling' && card.nrc ? ` · NRC ${card.nrc}` : ''}
                  {card.coverage ? ` · ${card.coverage}` : ''}
                  {card.packSizeM2 != null && card.packSizeDerived ? ` · ${fmtArea(card.packSizeM2)} (推算)` : ''}
                  {card.evidenceConflicts && card.evidenceConflicts.length > 0 ? ' · ⚠多值待核' : ''}
                  {card.epdGwpA1A3 != null ? ` · ${card.epdGwpA1A3} kg CO₂e${card.epdUnit ? `/${card.epdUnit}` : ' (单位待核)'}` : ''}
                </span>
                <div className="rn-lg-acts">
                  {actions.onFindSubstitutes && (
                    <button
                      type="button"
                      className="ed-mini-icon rn-sub-btn"
                      title="寻找同质感、更低预算的替代材料（平替）"
                      aria-label={`为 ${card.name} 寻找同质感平替`}
                      onClick={() => actions.onFindSubstitutes?.(card)}
                    >
                      <ArrowDownWideNarrow size={11} />
                    </button>
                  )}
                  {actions.onHuntPrices && (
                    <button
                      type="button"
                      className={`ed-mini-icon ${actions.huntingPriceId === card.id ? 'is-on' : ''}`}
                      disabled={Boolean(actions.huntingPriceId)}
                      title="实时联网检索该材料公开市场价与中标证据"
                      aria-label={`为 ${card.name} 全网寻价`}
                      onClick={() => actions.onHuntPrices?.(card)}
                    >
                      <Coins size={11} />
                    </button>
                  )}
                  {card.brochureUrl && (
                    <a
                      href={card.brochureUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="ed-mini-icon"
                      title={card.brochureTitle || '打开 PDF 技术手册'}
                      aria-label={`打开 ${card.name} 手册 PDF`}
                    >
                      <FileText size={11} />
                    </a>
                  )}
                  {(() => {
                    const gaps = actions.onEnrich ? enrichGaps(card) : [];
                    if (!actions.onEnrich || gaps.length === 0) return null;
                    return (
                      <button
                        type="button"
                        className={`ed-mini-icon rn-enrich-btn ${actions.enrichingId === card.id ? 'is-on' : ''}`}
                        disabled={actions.enrichingId !== null && actions.enrichingId !== undefined}
                        title={`联网补缺：${gaps.join('、')}`}
                        aria-label={`联网补缺 ${card.name}：${gaps.join('、')}`}
                        onClick={() => actions.onEnrich?.(card)}
                      >
                        <Sparkles size={11} />
                      </button>
                    );
                  })()}
                  <button
                    type="button"
                    className="ed-mini-icon"
                    disabled={actions.disabled || actions.editBlocked}
                    title={actions.editBlocked ? '请先保存或撤销当前画布草稿后再编辑参数' : '编辑参数'}
                    aria-label={`编辑 ${card.name}`}
                    onClick={() => actions.onEdit(card)}
                  >
                    <Pencil size={11} />
                  </button>
                  {card.sourceKind === 'team_private' && actions.onDeleteTeam && (!actions.teamIds || actions.teamIds.has(card.id)) && (
                    <button
                      type="button"
                      className="ed-mini-icon"
                      title="从团队私有库删除"
                      aria-label={`从团队私有库删除 ${card.name}`}
                      onClick={() => actions.onDeleteTeam?.(card)}
                    >
                      <Trash2 size={11} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="ed-mini-icon"
                    disabled={added || actions.disabled}
                    title={added ? '已在比选池' : '加入比选池'}
                    aria-label={`将 ${card.name} 加入比选池`}
                    onClick={() => actions.onAdd(card)}
                  >
                    {added ? <Check size={11} /> : <Plus size={11} />}
                  </button>
                  <button
                    type="button"
                    className="rn-lg-apply"
                    disabled={actions.disabled || actions.canApplyZone === false}
                    title={actions.canApplyZone === false ? '当前底图尚未划分房间' : undefined}
                    onClick={() => actions.onApply(card)}
                  >
                    应用
                  </button>
                </div>
              </div>
            </div>
          </article>
        );
      })}
    </div>
  );
}
