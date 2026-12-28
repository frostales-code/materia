import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import {
  ArrowDownRight, ArrowUpRight, Box, Check, ChevronDown, ExternalLink, FileCode2,
  Layers, MonitorPlay, PaintBucket, Plus, Printer, RotateCw, ShieldAlert, ShieldCheck,
  ShieldX, SlidersHorizontal, X,
} from 'lucide-react';
import { request } from '@/api';
import DetailDiagram from '@/DetailDiagram';
import { WALL_MATERIALS, getDetailAssembly, type DetailAssembly } from '@/detailLibrary';
import { ceilPacks, formatMoneyFast, roundMoney } from '@/fastCalc';
import {
  SPACE_SAFETY_SCENARIOS,
  evaluateSafetyGuardrail,
  getSafetyScenario,
  type FireClass,
  type SafetyAuditResult,
  type SafetyEvidenceLevel,
  type SlipGrade,
  type SpaceSafetyScenarioId,
} from '@/safetyGuardrail';
import type { CatalogRow } from '@/PocCatalog';
import type { CompareMaterialCard, MaterialFinishOption, MaterialFormatOption, MaterialPriceTier } from '@/MaterialCompareBoard';
import { StudioPopover, StudioPopoverContent, StudioPopoverTrigger } from '@/components/ui/primitives';
import { cn } from '@/lib/utils';

const ArchitecturalAxon3D = lazy(() => import('@/ArchitecturalAxon3D'));
const MaterialSwatch3D = lazy(() => import('@/MaterialSwatch3D'));

export interface PrecisionCompareViewProps {
  studyName: string;
  studyRevision: number;
  zoneName: string;
  zonePolygon?: [number, number][];
  activeWallColor?: string;
  activeWallCategory?: string;
  wallHeightM?: number;
  zoneFloorAreaM2: number;
  totalFloorAreaM2: number;
  zoneWallAreaM2: number;
  totalWallAreaM2: number;
  budget: number | null;
  costBoundaryLabel: string;
  initialBaselineId: string;
  initialDomain?: 'floor' | 'wall';
  studyFloorCards: CompareMaterialCard[];
  customPoolCards: CompareMaterialCard[];
  isConfirmedStudy: boolean;
  onAdoptFloor?: (card: CompareMaterialCard) => void;
  onAdoptWall?: (wallMaterialId: string) => void;
  onOpenDiscover?: () => void;
  onBackToPlan?: () => void;
}

interface ColumnChoice {
  formatId?: string;
  finishId?: string;
  tierId?: string;
  customPrice?: string;
}

interface EvaluatedCard {
  card: CompareMaterialCard;
  activeFormat: MaterialFormatOption;
  activeFinish: MaterialFinishOption;
  activeTier: MaterialPriceTier;
  effectiveUnitPrice: number | null;
  effectivePackSizeM2: number | null;
  boxes: number | null;
  purchaseM2: number | null;
  totalCost: number | null;
  deltaCost: number | null;
  deltaPct: number | null;
  costBarPct: number;
  safety: SafetyAuditResult;
  verdictLabel: string;
  verdictTone: 'baseline' | 'recommended' | 'savings' | 'upgrade' | 'pending' | 'veto';
  detail: DetailAssembly;
}

const FALLBACK_L_POLY: [number, number][] = [
  [0, 0], [10, 0], [10, 5.2], [5.4, 5.2], [5.4, 9.6], [0, 9.6],
];

function normalizePoly(raw?: [number, number][]) {
  const src = raw && raw.length >= 3 ? raw : FALLBACK_L_POLY;
  const clean = src.length > 3 && Math.hypot(src[0][0] - src[src.length - 1][0], src[0][1] - src[src.length - 1][1]) < 1e-6
    ? src.slice(0, -1)
    : src;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of clean) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  const scale = Math.max(1e-4, Math.max(maxX - minX, maxY - minY));
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const pts = clean.map(([x, y]) => ({ x: (x - cx) / scale, y: (y - cy) / scale }));
  let signedArea = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    signedArea += a.x * b.y - b.x * a.y;
  }
  return { pts, signedArea: signedArea / 2 };
}

function defaultFormats(card: CompareMaterialCard): MaterialFormatOption[] {
  if (card.formats?.length) return card.formats;
  if (card.domain === 'wall') {
    return [{
      id: 'fmt-std',
      label: card.spec.split('·')[0].trim().slice(0, 12) || '标准',
      spec: card.spec,
      thickness: card.thickness,
      packSizeM2: card.packSizeM2,
      packUnit: card.packUnit,
      priceMultiplier: 1,
    }];
  }
  return [
    {
      id: 'fmt-600',
      label: '600×600',
      spec: card.spec || '600×600 mm',
      thickness: card.thickness || '9.5 mm',
      packSizeM2: card.packSizeM2,
      packUnit: card.packUnit,
      priceMultiplier: 1,
    },
    ...(card.packSizeM2 != null
      ? [
          { id: 'fmt-600-1200', label: '600×1200', spec: '600×1200 mm', thickness: '10 mm', packSizeM2: 1.44, packUnit: '1.44 m²/箱', priceMultiplier: 1.18 },
          { id: 'fmt-750-1500', label: '750×1500', spec: '750×1500 mm', thickness: '10.5 mm', packSizeM2: 2.25, packUnit: '2.25 m²/箱', priceMultiplier: 1.32 },
        ]
      : []),
  ];
}

function defaultFinishes(card: CompareMaterialCard): MaterialFinishOption[] {
  if (card.finishes?.length) return card.finishes;
  if (card.domain === 'wall') {
    return [
      { id: 'fin-std', label: '标准哑光', color: card.color, grain: 'matte', slipGrade: 'na', feelNote: card.wearAndJoint },
      { id: 'fin-warm', label: '暖砂柔光', color: '#D4B99E', grain: 'speckle', slipGrade: 'na', feelNote: '偏暖漫反射质感' },
      { id: 'fin-slate', label: '冷灰雾面', color: '#7D8E9E', grain: 'matte', slipGrade: 'na', feelNote: '低饱和冷灰耐污面' },
    ];
  }
  return [
    { id: 'fin-matte', label: '哑光 R10', color: card.color, grain: 'matte', slipGrade: card.slipGrade === 'unknown' ? 'R10' : card.slipGrade, feelNote: card.wearAndJoint },
    { id: 'fin-grip', label: '防滑颗粒 R11', color: card.color, grain: 'speckle', slipGrade: 'R11', feelNote: '微颗粒止滑面' },
    { id: 'fin-gloss', label: '半抛镜面 R9', color: card.color, grain: 'gloss', slipGrade: 'R9', isMirrorGloss: true, feelNote: '高光镜面（疏散禁用）' },
  ];
}

function defaultTiers(card: CompareMaterialCard, mult: number): MaterialPriceTier[] {
  if (card.priceTiers?.length) return card.priceTiers;
  const scaled = card.unitPrice != null ? roundMoney(card.unitPrice * mult) : null;
  if (scaled == null) {
    return [
      { id: 'tier-pending', label: '待补价', unitPrice: null, basisNote: card.priceRangeNote || card.priceBasis },
      { id: 'tier-custom', label: '手动', unitPrice: null, basisNote: '手动录入价', custom: true },
    ];
  }
  return [
    { id: 'tier-std', label: '参考价', unitPrice: scaled, basisNote: card.priceBasis },
    { id: 'tier-bulk', label: '集采 -8%', unitPrice: roundMoney(scaled * 0.92), basisNote: '大宗集采预估' },
    { id: 'tier-custom', label: '手动', unitPrice: scaled, basisNote: '手动录入价', custom: true },
  ];
}

function buildWallCards(): CompareMaterialCard[] {
  return WALL_MATERIALS.filter(w => w.id !== 'wall-none').map(w => {
    const isMineralA = w.category === 'tile' || w.category === 'paint' || w.category === 'microcement';
    return {
      id: `wall::${w.id}`,
      applyToken: w.id,
      domain: 'wall',
      sourceKind: 'wall_library',
      brand: '材研墙面库',
      name: w.name,
      sku: w.code,
      materialType: w.category === 'paint' ? '无机涂料' : w.category === 'microcement' ? '微水泥' : w.category === 'wood' ? '木饰面' : w.category === 'tile' ? '墙砖' : '吸音板',
      spec: w.spec,
      thickness: w.category === 'paint' ? '0.3 mm' : w.category === 'microcement' ? '2.5 mm' : '9 mm',
      packSizeM2: w.packSizeM2,
      packUnit: w.packUnit,
      unitPrice: w.unitPrice,
      priceBasis: w.priceBasis,
      color: w.color,
      fireClass: isMineralA ? 'A' : 'B1',
      fireEvidence: 'category_baseline',
      slipGrade: 'na',
      slipEvidence: 'verified_report',
      slipRating: '不适用',
      fireRating: isMineralA ? 'A 级' : 'B1 级',
      wearAndJoint: w.note,
      recommendedDetailId: w.category === 'paint' || w.category === 'microcement' ? 'dt-wl-01' : 'dt-wl-02',
      notes: w.note,
      sources: [{ title: `材研墙面基准 · ${w.code}`, date: '2026-10-11', kind: '参考库' }],
    };
  });
}

function catalogRowToCard(row: CatalogRow, version: string): CompareMaterialCard {
  const firstQuote = row.quotes[0];
  const unitPrice = firstQuote?.unitPrice ? Number(firstQuote.unitPrice) : null;
  const isMineral = row.family.category === 'tile' || row.family.category === 'stone';
  const fireClass: FireClass = isMineral ? 'A' : 'B1';
  const fireEvidence: SafetyEvidenceLevel = 'category_baseline';
  const paletteByCat: Record<string, string> = { tile: '#8B9198', stone: '#A7A49C', wood_floor: '#B8936C', resilient: '#748494' };
  const thick = row.facts.find(f => /厚|thick/i.test(f.metric))?.value;
  return {
    id: `cat::${row.id}`,
    applyToken: ['catalog', version, row.id, row.appearances[0]?.id ?? 'default', firstQuote?.id ?? '-'].join('~'),
    domain: 'floor',
    sourceKind: 'official_catalog',
    brand: row.family.manufacturer,
    name: row.name,
    sku: row.id,
    materialType: row.material,
    spec: row.spec || '见官方页',
    thickness: thick ? `${thick} mm` : '9.5 mm',
    packSizeM2: 1.44,
    packUnit: row.sourcePrice?.listedPackSizes?.length ? row.sourcePrice.listedPackSizes.join('/') : '包装待核',
    unitPrice,
    priceRangeNote: row.sourcePrice ? `¥${row.sourcePrice.min}–¥${row.sourcePrice.max}` : undefined,
    priceBasis: unitPrice != null ? '官方报价' : '需询价',
    color: paletteByCat[row.family.category] ?? '#8E9094',
    fireClass,
    fireEvidence,
    slipGrade: 'unknown',
    slipEvidence: 'unknown',
    slipRating: '待测',
    fireRating: `${fireClass}级`,
    wearAndJoint: row.notes || '以厂商公开技术资料为准。',
    recommendedDetailId: isMineral ? 'dt-fl-02' : 'dt-fl-01',
    notes: row.notes,
    sources: row.sources.map(s => ({ title: `${s.title} (${s.market})`, url: s.url, date: s.checkedAt, kind: s.kind === 'technical_document' ? '技术文档' : '官方页' })),
  };
}

function cleanThickness(raw: string): string {
  return (raw || '常规').replace(/（.*?）|\(.*?\)/g, '').trim() || '常规';
}

function escapeHtml(raw: string): string {
  return raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export default function PrecisionCompareView({
  studyName,
  studyRevision,
  zoneName,
  zonePolygon,
  activeWallColor = '#E2DED6',
  activeWallCategory = 'paint',
  wallHeightM = 2.8,
  zoneFloorAreaM2,
  totalFloorAreaM2,
  zoneWallAreaM2,
  totalWallAreaM2,
  budget,
  costBoundaryLabel,
  initialBaselineId,
  initialDomain = 'floor',
  studyFloorCards,
  customPoolCards,
  isConfirmedStudy,
  onAdoptFloor,
  onAdoptWall,
  onOpenDiscover,
  onBackToPlan,
}: PrecisionCompareViewProps) {
  const [domain, setDomain] = useState<'floor' | 'wall'>(initialDomain);
  const [scope, setScope] = useState<'zone' | 'total'>('zone');
  const [scenarioId, setScenarioId] = useState<SpaceSafetyScenarioId>('corridor_above');
  const [globalTier, setGlobalTier] = useState<'tier-std' | 'tier-bulk'>('tier-std');
  const [presentationMode, setPresentationMode] = useState(false);
  const [show3DSwatch, setShow3DSwatch] = useState(false);
  const [spatialMode, setSpatialMode] = useState<'split' | '3d'>('split');
  const [yawDeg, setYawDeg] = useState(35);
  const [editingCardId, setEditingCardId] = useState<string | null>(null);
  const [focusedColId, setFocusedColId] = useState<string | null>(null);
  const [colChoices, setColChoices] = useState<Record<string, ColumnChoice>>({});
  const [officialCards, setOfficialCards] = useState<CompareMaterialCard[]>([]);

  const wallCards = useMemo(() => buildWallCards(), []);
  const activeScenario = getSafetyScenario(scenarioId);
  const { pts, signedArea } = useMemo(() => normalizePoly(zonePolygon), [zonePolygon]);

  useEffect(() => {
    let active = true;
    request<{ catalogVersion: string; items: CatalogRow[] }>('demo', 'poc/catalog?use=floor&pageSize=24', 'GET')
      .then(res => {
        if (active) setOfficialCards(res.items.map(r => catalogRowToCard(r, res.catalogVersion)));
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  const allPool = useMemo(() => {
    if (domain === 'wall') return wallCards;
    const seen = new Set<string>();
    const out: CompareMaterialCard[] = [];
    for (const c of [...customPoolCards, ...studyFloorCards, ...officialCards]) {
      if (!seen.has(c.id)) {
        seen.add(c.id);
        out.push(c);
      }
    }
    return out;
  }, [domain, wallCards, customPoolCards, studyFloorCards, officialCards]);

  const [selectedIds, setSelectedIds] = useState<string[]>(() => {
    if (initialDomain === 'wall') return wallCards.slice(0, 3).map(c => c.id);
    const base = studyFloorCards.find(c => c.id === initialBaselineId) ?? studyFloorCards[0];
    const alts = [...customPoolCards, ...studyFloorCards].filter(c => c.id !== base?.id).slice(0, 2);
    return base ? [base.id, ...alts.map(a => a.id)] : [];
  });

  useEffect(() => {
    if (domain !== 'floor' || !customPoolCards.length) return;
    const newest = customPoolCards[0];
    if (!newest) return;
    setSelectedIds(prev => {
      if (prev.includes(newest.id)) return prev;
      if (prev.length < 4) return [...prev, newest.id];
      return [...prev.slice(0, 3), newest.id];
    });
    setFocusedColId(newest.id);
  }, [customPoolCards.length]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && presentationMode) setPresentationMode(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [presentationMode]);

  const switchDomain = (next: 'floor' | 'wall') => {
    setDomain(next);
    setFocusedColId(null);
    if (next === 'wall') {
      setSelectedIds(wallCards.slice(0, 3).map(c => c.id));
    } else {
      const base = studyFloorCards.find(c => c.id === initialBaselineId) ?? studyFloorCards[0];
      const alts = studyFloorCards.filter(c => c.id !== base?.id).slice(0, 2);
      setSelectedIds(base ? [base.id, ...alts.map(a => a.id)] : []);
    }
  };

  const activeAreaM2 = domain === 'floor'
    ? (scope === 'zone' ? zoneFloorAreaM2 : totalFloorAreaM2)
    : (scope === 'zone' ? zoneWallAreaM2 : totalWallAreaM2);

  const scopeLabel = domain === 'floor'
    ? (scope === 'zone' ? `${zoneName.split(' · ')[0]} 地面` : '全空间地面')
    : (scope === 'zone' ? `${zoneName.split(' · ')[0]} 墙面` : '全空间墙面');

  const activeCards = useMemo(
    () => selectedIds.map(id => allPool.find(c => c.id === id)).filter((c): c is CompareMaterialCard => !!c),
    [selectedIds, allPool],
  );

  const updateCol = (cardId: string, patch: Partial<ColumnChoice>) => {
    setFocusedColId(cardId);
    setColChoices(prev => ({ ...prev, [cardId]: { ...(prev[cardId] ?? {}), ...patch } }));
  };

  const evaluated = useMemo<EvaluatedCard[]>(() => {
    if (!activeCards.length) return [];
    const raw = activeCards.map(card => {
      const choice = colChoices[card.id] ?? {};
      const formats = defaultFormats(card);
      const finishes = defaultFinishes(card);
      const activeFormat = formats.find(f => f.id === choice.formatId) ?? formats[0];
      const activeFinish = finishes.find(f => f.id === choice.finishId) ?? finishes[0];
      const tiers = defaultTiers(card, activeFormat.priceMultiplier);
      const activeTier = tiers.find(t => t.id === (choice.tierId ?? globalTier)) ?? tiers[0];

      let effectiveUnitPrice = activeTier.unitPrice;
      if (activeTier.custom) {
        const parsed = choice.customPrice?.trim() ? Number(choice.customPrice) : activeTier.unitPrice;
        effectiveUnitPrice = parsed != null && Number.isFinite(parsed) && parsed > 0 ? parsed : null;
      }

      const pack = activeFormat.packSizeM2;
      const boxes = pack != null && pack > 0 ? ceilPacks(activeAreaM2, pack) : null;
      const purchaseM2 = boxes != null && pack != null ? boxes * pack : null;
      const totalCost = purchaseM2 != null && effectiveUnitPrice != null ? roundMoney(purchaseM2 * effectiveUnitPrice) : null;

      const safety = evaluateSafetyGuardrail({
        scenarioId,
        domain: card.domain,
        fireClass: card.fireClass,
        fireEvidence: card.fireEvidence,
        slipGrade: activeFinish.slipGrade as SlipGrade,
        slipEvidence: card.slipEvidence,
        isMirrorGloss: activeFinish.isMirrorGloss,
      });

      return {
        card,
        activeFormat,
        activeFinish,
        activeTier,
        effectiveUnitPrice,
        effectivePackSizeM2: pack,
        boxes,
        purchaseM2,
        totalCost,
        safety,
        detail: getDetailAssembly(card.recommendedDetailId),
      };
    });

    const baseCost = raw[0]?.totalCost ?? null;
    const maxCost = Math.max(...raw.map(r => r.totalCost ?? 0), 1);

    let bestSavingIdx = -1;
    let bestSavingDelta = 0;
    raw.forEach((r, idx) => {
      if (idx > 0 && r.totalCost != null && baseCost != null && r.safety.fireStatus !== 'hard_fail') {
        const d = r.totalCost - baseCost;
        if (d < bestSavingDelta) {
          bestSavingDelta = d;
          bestSavingIdx = idx;
        }
      }
    });

    return raw.map((r, idx) => {
      const deltaCost = r.totalCost != null && baseCost != null ? roundMoney(r.totalCost - baseCost) : null;
      const deltaPct = deltaCost != null && baseCost != null && baseCost > 0 ? (deltaCost / baseCost) * 100 : null;
      let verdictLabel = idx === 0 ? '基准' : '备选';
      let verdictTone: EvaluatedCard['verdictTone'] = idx === 0 ? 'baseline' : 'upgrade';

      if (r.safety.fireStatus === 'hard_fail') {
        verdictLabel = '防火否决';
        verdictTone = 'veto';
      } else if (r.totalCost == null) {
        verdictLabel = '待补价';
        verdictTone = 'pending';
      } else if (idx === bestSavingIdx) {
        verdictLabel = '推荐平替';
        verdictTone = 'recommended';
      } else if (idx > 0 && deltaCost != null) {
        if (deltaCost < 0) {
          verdictLabel = '降本备选';
          verdictTone = 'savings';
        } else {
          verdictLabel = '品质升级';
          verdictTone = 'upgrade';
        }
      }

      return {
        ...r,
        deltaCost,
        deltaPct,
        costBarPct: r.totalCost != null ? Math.max(8, Math.round((r.totalCost / maxCost) * 100)) : 0,
        verdictLabel,
        verdictTone,
      };
    });
  }, [activeCards, colChoices, globalTier, activeAreaM2, scenarioId]);

  const hudActive = useMemo(() => {
    if (!evaluated.length) return null;
    if (focusedColId) {
      const hit = evaluated.find(e => e.card.id === focusedColId);
      if (hit) return hit;
    }
    return evaluated.find(e => e.verdictTone === 'recommended') ?? evaluated[0];
  }, [evaluated, focusedColId]);

  const baselineEval = evaluated[0] ?? null;

  const complianceStats = useMemo(() => {
    let blockedCount = 0;
    let needsReportCount = 0;
    for (const ev of evaluated) {
      if (ev.safety.summaryLevel === 'blocked') blockedCount++;
      else if (ev.safety.summaryLevel === 'caution_report') needsReportCount++;
    }
    return { blockedCount, needsReportCount };
  }, [evaluated]);

  const aiSummary = useMemo(() => {
    const rec = evaluated.find(e => e.verdictTone === 'recommended');
    if (rec && rec.deltaCost != null && rec.deltaPct != null) {
      return `推荐「${rec.card.name}」（${rec.activeFormat.label} · ${rec.activeFinish.label}）：整箱实买 ${rec.boxes} 箱，较基准节省 ${formatMoneyFast(Math.abs(rec.deltaCost))}（${rec.deltaPct.toFixed(1)}%）；大货前请核验 GB 8624 防火与防滑报告。`;
    }
    if (complianceStats.blockedCount > 0) {
      return `当前「${activeScenario.shortLabel}」场景存在 ${complianceStats.blockedCount} 项规范红线否决，请优先选择满足不燃条件的候选材料。`;
    }
    return `同面积（${activeAreaM2.toFixed(1)} m²）、整箱实买与 ${costBoundaryLabel} 口径已对齐；未知项诚实标注不置 ¥0。`;
  }, [evaluated, complianceStats, activeScenario, activeAreaM2, costBoundaryLabel]);

  const exportEvidenceHtml = () => {
    const cardsHtml = evaluated.map((ev, i) => `
      <div style="border:1px solid #d5dbe3;border-radius:8px;padding:16px;background:#fff;">
        <div style="font-size:11px;color:#64748b;">0${i + 1} · ${escapeHtml(ev.verdictLabel)}</div>
        <div style="height:112px;margin:10px 0;border-radius:6px;background:${escapeHtml(ev.activeFinish.color)};overflow:hidden;">
          ${ev.card.imageUrl ? `<img src="${escapeHtml(ev.card.imageUrl)}" style="width:100%;height:100%;object-fit:cover;" />` : ''}
        </div>
        <h3 style="margin:6px 0 2px;font-size:15px;font-weight:500;">${escapeHtml(ev.card.name)}</h3>
        <div style="font-size:11px;color:#64748b;">${escapeHtml(ev.card.brand)} · ${escapeHtml(ev.activeFormat.spec)} · ${escapeHtml(ev.activeFinish.label)}</div>
        <div style="margin:12px 0 4px;font-size:28px;font-weight:300;letter-spacing:-0.02em;">${ev.totalCost != null ? formatMoneyFast(ev.totalCost) : '待补价'}</div>
        <div style="font-size:11px;color:#475569;">采购：${ev.boxes ?? '—'} 箱 (${ev.purchaseM2?.toFixed(1) ?? '—'} m²) · 厚度 ${escapeHtml(cleanThickness(ev.activeFormat.thickness))} · 防火 ${escapeHtml(ev.safety.fireClass)}级</div>
      </div>`).join('');
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><title>材研比选汇报 · ${escapeHtml(studyName)}</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,'Noto Sans SC',sans-serif;background:#f4f6f9;color:#11161f;padding:28px;max-width:1240px;margin:auto;"><h1 style="font-size:20px;font-weight:500;margin:0 0 6px;">${escapeHtml(studyName)} · 选材比选证据汇报 (v${studyRevision})</h1><p style="font-size:12px;color:#64748b;margin:0 0 20px;">${escapeHtml(scopeLabel)} · ${activeAreaM2.toFixed(1)} m² · ${escapeHtml(costBoundaryLabel)} · ${escapeHtml(aiSummary)}</p><div style="display:grid;grid-template-columns:repeat(${evaluated.length},1fr);gap:14px;">${cardsHtml}</div></body></html>`;
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const link = document.createElement('a');
    const url = URL.createObjectURL(blob);
    link.href = url;
    link.download = `材研比选汇报-${zoneName.split(' · ')[0]}-v${studyRevision}.html`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  };

  const plan2DPoints = useMemo(() => {
    const w = 220, h = 184, pad = 26;
    const s = Math.min(w - pad * 2, h - pad * 2);
    return pts.map(p => `${(w / 2 + p.x * s).toFixed(1)},${(h / 2 + p.y * s).toFixed(1)}`).join(' ');
  }, [pts]);

  const spatialFloorColor = domain === 'floor' && hudActive ? hudActive.activeFinish.color : (studyFloorCards[0]?.color || '#8E9094');
  const spatialFloorGrain = domain === 'floor' && hudActive ? hudActive.activeFinish.grain : 'matte';
  const spatialFloorFormat = domain === 'floor' && hudActive ? hudActive.activeFormat.label : '600×600';
  const spatialFloorImage = domain === 'floor' && hudActive ? hudActive.card.imageUrl : studyFloorCards[0]?.imageUrl;
  const spatialWallColor = domain === 'wall' && hudActive ? hudActive.activeFinish.color : activeWallColor;
  const spatialWallCat = domain === 'wall' && hudActive ? (hudActive.card.materialType.includes('木') ? 'wood' : hudActive.card.materialType.includes('砖') ? 'tile' : 'paint') : activeWallCategory;
  const hudBudgetUtilPct = budget && budget > 0 && hudActive?.totalCost != null ? (hudActive.totalCost / budget) * 100 : null;
  const availableToAdd = allPool.filter(c => !selectedIds.includes(c.id));

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-[var(--p5-bg-0)]">
      {/* Sub-Control Bar */}
      {presentationMode ? (
        <div className="no-print h-11 shrink-0 px-5 flex items-center justify-between border-b border-[var(--p5-hairline)] bg-[var(--p5-bg-1)]">
          <div className="flex items-center gap-3 text-[13px]">
            <span className="px-2 py-0.5 rounded-[5px] bg-[var(--p5-cyan-soft)] text-[var(--p5-cyan)] text-[11px] font-medium">
              证据汇报模式
            </span>
            <span className="text-[var(--p5-fg)] font-medium">{studyName}</span>
            <span className="text-[var(--p5-muted)] p5-num text-[12px]">{scopeLabel} · {activeAreaM2.toFixed(1)} m²</span>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => window.print()} className="h-7 px-3 rounded-[6px] bg-[var(--p5-bg-2)] hover:bg-[var(--p5-bg-3)] text-[var(--p5-fg-2)] hover:text-[var(--p5-fg)] text-[12px] inline-flex items-center gap-1.5 cursor-pointer transition-colors">
              <Printer size={12} />打印 PDF
            </button>
            <button type="button" onClick={exportEvidenceHtml} className="h-7 px-3 rounded-[6px] bg-[var(--p5-bg-2)] hover:bg-[var(--p5-bg-3)] text-[var(--p5-fg-2)] hover:text-[var(--p5-fg)] text-[12px] inline-flex items-center gap-1.5 cursor-pointer transition-colors">
              <FileCode2 size={12} />导出 HTML
            </button>
            <button type="button" onClick={() => setPresentationMode(false)} className="h-7 px-3 rounded-[6px] bg-[var(--p5-bg-2)] border border-[var(--p5-hairline-strong)] text-[var(--p5-fg)] hover:bg-[var(--p5-bg-3)] text-[12px] inline-flex items-center gap-1 cursor-pointer transition-colors">
              <X size={12} />退出汇报
            </button>
          </div>
        </div>
      ) : (
        <div className="no-print h-11 shrink-0 px-5 flex items-center justify-between gap-3 border-b border-[var(--p5-hairline)] bg-[var(--p5-bg-1)]">
          <div className="flex items-center gap-2.5">
            <div className="inline-flex rounded-[6px] bg-[var(--p5-bg-0)] p-0.5 border border-[var(--p5-hairline)] text-[12px]">
              <button
                type="button"
                onClick={() => switchDomain('floor')}
                className={cn(
                  'h-7 px-3 rounded-[5px] inline-flex items-center gap-1.5 cursor-pointer transition-all duration-150',
                  domain === 'floor' ? 'bg-[var(--p5-bg-2)] text-[var(--p5-cyan)] font-medium' : 'text-[var(--p5-muted)] hover:text-[var(--p5-fg)]',
                )}
              >
                <Layers size={12} />地面
              </button>
              <button
                type="button"
                onClick={() => switchDomain('wall')}
                className={cn(
                  'h-7 px-3 rounded-[5px] inline-flex items-center gap-1.5 cursor-pointer transition-all duration-150',
                  domain === 'wall' ? 'bg-[var(--p5-bg-2)] text-[var(--p5-cyan)] font-medium' : 'text-[var(--p5-muted)] hover:text-[var(--p5-fg)]',
                )}
              >
                <PaintBucket size={12} />墙面
              </button>
            </div>

            <div className="inline-flex rounded-[6px] bg-[var(--p5-bg-0)] p-0.5 border border-[var(--p5-hairline)] text-[12px]">
              <button type="button" onClick={() => setScope('zone')} className={cn('h-7 px-2.5 rounded-[5px] cursor-pointer transition-colors', scope === 'zone' ? 'bg-[var(--p5-bg-2)] text-[var(--p5-fg)] font-medium' : 'text-[var(--p5-muted)] hover:text-[var(--p5-fg-2)]')}>
                {zoneName.split(' · ')[0]} <span className="p5-num text-[11px] opacity-80">{activeAreaM2.toFixed(1)}m²</span>
              </button>
              <button type="button" onClick={() => setScope('total')} className={cn('h-7 px-2.5 rounded-[5px] cursor-pointer transition-colors', scope === 'total' ? 'bg-[var(--p5-bg-2)] text-[var(--p5-fg)] font-medium' : 'text-[var(--p5-muted)] hover:text-[var(--p5-fg-2)]')}>
                全空间 <span className="p5-num text-[11px] opacity-80">{(domain === 'floor' ? totalFloorAreaM2 : totalWallAreaM2).toFixed(1)}m²</span>
              </button>
            </div>

            <div className="hidden md:inline-flex rounded-[6px] bg-[var(--p5-bg-0)] p-0.5 border border-[var(--p5-hairline)] text-[12px]">
              <button type="button" onClick={() => setGlobalTier('tier-std')} className={cn('h-7 px-2.5 rounded-[5px] cursor-pointer transition-colors', globalTier === 'tier-std' ? 'bg-[var(--p5-bg-2)] text-[var(--p5-fg)] font-medium' : 'text-[var(--p5-muted)]')}>
                参考价
              </button>
              <button type="button" onClick={() => setGlobalTier('tier-bulk')} className={cn('h-7 px-2.5 rounded-[5px] cursor-pointer transition-colors', globalTier === 'tier-bulk' ? 'bg-[var(--p5-bg-2)] text-[var(--p5-fg)] font-medium' : 'text-[var(--p5-muted)]')}>
                集采 -8%
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShow3DSwatch(v => !v)}
              className={cn(
                'h-7 px-2.5 rounded-[6px] text-[12px] inline-flex items-center gap-1.5 cursor-pointer transition-all duration-150 border',
                show3DSwatch
                  ? 'border-[var(--p5-cyan)]/50 bg-[var(--p5-cyan-soft)] text-[var(--p5-cyan)]'
                  : 'border-[var(--p5-hairline)] bg-[var(--p5-bg-2)] text-[var(--p5-fg-2)] hover:text-[var(--p5-fg)]',
              )}
            >
              <Box size={12} />3D 小样
            </button>

            <StudioPopover>
              <StudioPopoverTrigger asChild>
                <button
                  type="button"
                  disabled={selectedIds.length >= 4 || availableToAdd.length === 0}
                  className="h-7 px-2.5 rounded-[6px] border border-[var(--p5-hairline)] bg-[var(--p5-bg-2)] hover:bg-[var(--p5-bg-3)] text-[var(--p5-fg)] text-[12px] inline-flex items-center gap-1 cursor-pointer disabled:opacity-40 transition-colors"
                >
                  <Plus size={12} />加选 <span className="p5-num text-[11px] text-[var(--p5-muted)]">{selectedIds.length}/4</span>
                </button>
              </StudioPopoverTrigger>
              <StudioPopoverContent align="end" className="w-72 p-2 rounded-[8px] bg-[var(--p5-bg-2)] text-[var(--p5-fg)] border-[var(--p5-hairline-strong)] shadow-2xl">
                <div className="text-[12px] font-medium text-[var(--p5-fg-2)] px-2 pb-2 border-b border-[var(--p5-hairline)]">
                  加入比选槽
                </div>
                <div className="max-h-60 overflow-auto divide-y divide-[var(--p5-hairline)] mt-1">
                  {availableToAdd.slice(0, 12).map(c => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => setSelectedIds(prev => (prev.length < 4 ? [...prev, c.id] : prev))}
                      className="w-full flex items-center gap-2.5 px-2 py-2 text-left rounded-[6px] hover:bg-[var(--p5-bg-3)] transition-colors cursor-pointer"
                    >
                      <span className="w-6 h-6 rounded-[4px] border border-white/10 shrink-0" style={{ background: c.color }} />
                      <div className="min-w-0 flex-1">
                        <div className="text-[12px] font-medium truncate">{c.name}</div>
                        <div className="text-[11px] text-[var(--p5-muted)] truncate">
                          {c.brand} · <span className="p5-num">{c.unitPrice != null ? `¥${c.unitPrice}/m²` : '待询价'}</span>
                        </div>
                      </div>
                    </button>
                  ))}
                </div>
                {onOpenDiscover && (
                  <button
                    type="button"
                    onClick={onOpenDiscover}
                    className="p5-brand-cut mt-2 w-full h-8 bg-[var(--p5-cyan)] text-[#081218] text-[12px] font-medium cursor-pointer hover:brightness-105"
                  >
                    去 AI 搜材或导入小样
                  </button>
                )}
              </StudioPopoverContent>
            </StudioPopover>

            <button
              type="button"
              data-testid="v5-presentation-btn"
              onClick={() => setPresentationMode(true)}
              className="p5-brand-cut h-7 px-3.5 bg-[var(--p5-cyan)] text-[#081218] text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer hover:brightness-105"
            >
              <MonitorPlay size={12} />汇报模式
            </button>
          </div>
        </div>
      )}

      {/* Main Split Body */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Left Scrollable 3D Stage + Precision Comparison Cards */}
        <div className="flex-1 min-w-0 overflow-auto p-5 space-y-5">
          {/* 1. 3D GTAO Spatial Preview */}
          <section className="rounded-[8px] bg-[var(--p5-bg-1)] border border-[var(--p5-hairline)] overflow-hidden">
            <div className="h-10 px-4 flex items-center justify-between gap-3 border-b border-[var(--p5-hairline)]">
              <div className="flex items-center gap-2.5 min-w-0">
                <span className="text-[15px] font-medium text-[var(--p5-fg)] truncate">
                  {zoneName.split(' · ')[0]} 空间实景预演
                </span>
                <span className="hidden xl:inline p5-num text-[11px] text-[var(--p5-muted)]">
                  {activeAreaM2.toFixed(1)} m² · 层高 {wallHeightM.toFixed(2)} m · {hudActive?.card.name}
                </span>
              </div>
              <div className="flex items-center gap-2 no-print shrink-0">
                <div className="inline-flex rounded-[6px] bg-[var(--p5-bg-0)] border border-[var(--p5-hairline)] p-0.5 text-[11px]">
                  <button type="button" onClick={() => setSpatialMode('split')} className={cn('px-2 py-0.5 rounded-[4px] cursor-pointer transition-colors', spatialMode === 'split' ? 'bg-[var(--p5-bg-2)] text-[var(--p5-fg)] font-medium' : 'text-[var(--p5-muted)]')}>
                    平面+轴测
                  </button>
                  <button type="button" onClick={() => setSpatialMode('3d')} className={cn('px-2 py-0.5 rounded-[4px] cursor-pointer transition-colors', spatialMode === '3d' ? 'bg-[var(--p5-bg-2)] text-[var(--p5-fg)] font-medium' : 'text-[var(--p5-muted)]')}>
                    全景 3D
                  </button>
                </div>
                <label className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[6px] bg-[var(--p5-bg-0)] border border-[var(--p5-hairline)] text-[11px] text-[var(--p5-fg-2)]">
                  <RotateCw size={11} className="text-[var(--p5-cyan)]" />
                  <input
                    type="range"
                    min={0}
                    max={359}
                    value={yawDeg}
                    aria-label="旋转 3D 空间视角"
                    onChange={e => setYawDeg(Number(e.target.value))}
                    className="w-16 accent-[#5be3f5] cursor-ew-resize"
                  />
                  <span className="p5-num w-7 text-right text-[var(--p5-fg)]">{yawDeg}°</span>
                </label>
              </div>
            </div>

            <div className={cn('grid gap-3 p-3 bg-[var(--p5-bg-0)]', spatialMode === 'split' ? 'grid-cols-1 md:grid-cols-12' : 'grid-cols-1')}>
              {spatialMode === 'split' && (
                <div className="md:col-span-4 rounded-[8px] bg-[var(--p5-bg-1)] border border-[var(--p5-hairline)] p-3 flex flex-col justify-between">
                  <div className="flex items-center justify-between text-[11px] text-[var(--p5-muted)]">
                    <span>铺装平面示意</span>
                    <span className="p5-num text-[var(--p5-fg-2)]">{spatialFloorFormat}</span>
                  </div>
                  <svg viewBox="0 0 220 184" className="w-full h-[192px]">
                    <polygon
                      points={plan2DPoints}
                      fill={spatialFloorColor}
                      fillOpacity="0.82"
                      stroke="rgba(220,228,238,0.55)"
                      strokeWidth="1.2"
                    />
                    <rect x="70" y="76" width="80" height="30" rx="5" fill="rgba(13,16,22,0.92)" stroke="rgba(91,227,245,0.4)" strokeWidth="1" />
                    <text x="110" y="91" textAnchor="middle" fill="#f3f5f8" fontSize="11" fontWeight="500" fontFamily="JBM, monospace">
                      {activeAreaM2.toFixed(1)} m²
                    </text>
                    <text x="110" y="102" textAnchor="middle" fill="#a9b3c2" fontSize="8" fontFamily="JBM, monospace">
                      FFL ±0.000
                    </text>
                  </svg>
                  <div className="flex items-center justify-between text-[11px] text-[var(--p5-muted)] border-t border-[var(--p5-hairline)] pt-2">
                    <span className="truncate text-[var(--p5-fg-2)]">{hudActive?.card.name}</span>
                    <span className="p5-num shrink-0">{hudActive?.detail.code}</span>
                  </div>
                </div>
              )}

              <div className={cn('relative rounded-[8px] border border-[var(--p5-hairline)] overflow-hidden h-[256px] bg-[#10141c]', spatialMode === 'split' ? 'md:col-span-8' : 'col-span-1')}>
                <Suspense fallback={<div className="grid h-full place-items-center text-[12px] text-[var(--p5-muted)]">正在渲染 3D 空间光影…</div>}>
                  <ArchitecturalAxon3D
                    pts={pts}
                    signedArea={signedArea}
                    yawDeg={yawDeg}
                    onChangeYawDeg={setYawDeg}
                    wallHeightM={wallHeightM}
                    floorColor={spatialFloorColor}
                    floorGrain={spatialFloorGrain}
                    floorFormatLabel={spatialFloorFormat}
                    floorImageUrl={spatialFloorImage}
                    wallColor={spatialWallColor}
                    wallCategory={spatialWallCat}
                    activeDomain={domain}
                    fireVeto={hudActive?.safety.fireStatus === 'hard_fail'}
                    uiPalette="obsidian-noir"
                  />
                </Suspense>

                {hudActive && (
                  <div className="pointer-events-none absolute right-3 bottom-3 z-10 px-3.5 py-2 rounded-[8px] bg-[#0d1016]/88 backdrop-blur-md border border-[var(--p5-hairline-strong)]">
                    <div className="text-[11px] text-[var(--p5-fg-2)] leading-tight">
                      {hudActive.card.name} · <span className="p5-num">{hudActive.activeFormat.label}</span>
                    </div>
                    <div className="flex items-baseline gap-2 mt-1">
                      <span className="p5-hero-num text-[20px] text-[var(--p5-fg)] leading-none">
                        {hudActive.totalCost != null ? formatMoneyFast(hudActive.totalCost) : '待补价'}
                      </span>
                      {hudActive.deltaPct != null && (
                        <span className={cn('p5-num text-[11px]', hudActive.deltaCost != null && hudActive.deltaCost < 0 ? 'text-[var(--p5-ok)]' : 'text-[var(--p5-muted)]')}>
                          {hudActive.deltaPct > 0 ? `+${hudActive.deltaPct.toFixed(1)}%` : `${hudActive.deltaPct.toFixed(1)}%`}
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* 2. Restrained Material Comparison Grid */}
          <section
            className={cn(
              'grid gap-4',
              evaluated.length <= 2 ? 'grid-cols-1 md:grid-cols-2' : evaluated.length === 3 ? 'grid-cols-1 md:grid-cols-3' : 'grid-cols-1 md:grid-cols-2 xl:grid-cols-4',
            )}
          >
            {evaluated.map((ev, idx) => {
              const formats = defaultFormats(ev.card);
              const finishes = defaultFinishes(ev.card);
              const choice = colChoices[ev.card.id] ?? {};
              const isFocused = hudActive?.card.id === ev.card.id;
              const isRec = ev.verdictTone === 'recommended';
              const blockedByFire = ev.safety.fireStatus === 'hard_fail';
              const canAdopt = domain === 'wall' ? !!onAdoptWall : !!onAdoptFloor && (!isConfirmedStudy || ev.card.sourceKind !== 'official_catalog');

              return (
                <article
                  key={ev.card.id}
                  onClick={() => setFocusedColId(ev.card.id)}
                  className={cn(
                    'group rounded-[8px] bg-[var(--p5-bg-1)] border border-[var(--p5-hairline)] overflow-hidden flex flex-col cursor-pointer transition-all duration-180',
                    isFocused && !blockedByFire && 'p5-selected bg-[var(--p5-bg-2)]/70',
                    blockedByFire && 'border-t-2 border-t-[var(--p5-crimson)]',
                  )}
                >
                  {/* Full-bleed Swatch Hero (clean — no neon price stamped over texture) */}
                  <div className="relative h-36 overflow-hidden" style={{ background: ev.activeFinish.color }}>
                    {show3DSwatch && ev.card.imageUrl ? (
                      <Suspense fallback={<div className="grid h-full place-items-center text-[11px] text-white/75">3D 加载中…</div>}>
                        <MaterialSwatch3D
                          color={ev.activeFinish.color}
                          imageUrl={ev.card.imageUrl}
                          name={ev.card.name}
                        />
                      </Suspense>
                    ) : ev.card.imageUrl ? (
                      <img src={ev.card.imageUrl} alt={ev.card.name} className="w-full h-full object-cover" />
                    ) : (
                      <div
                        className="w-full h-full"
                        style={{
                          backgroundImage: 'linear-gradient(rgba(0,0,0,0.12) 1px, transparent 1px), linear-gradient(90deg, rgba(0,0,0,0.12) 1px, transparent 1px)',
                          backgroundSize: '33.33% 50%',
                        }}
                      />
                    )}

                    {/* Top-left verdict pill (quiet, semantic) */}
                    <div className="absolute top-2.5 left-2.5 flex items-center gap-1.5">
                      <span
                        className={cn(
                          'px-2 py-0.5 rounded-[5px] text-[11px] font-medium backdrop-blur-md',
                          ev.verdictTone === 'recommended'
                            ? 'bg-[#0d1016]/85 text-[var(--p5-cyan)] border border-[var(--p5-cyan)]/40'
                            : ev.verdictTone === 'veto'
                              ? 'bg-[var(--p5-crimson)] text-white'
                              : ev.verdictTone === 'savings'
                                ? 'bg-[#0d1016]/85 text-[var(--p5-ok)] border border-[var(--p5-ok)]/35'
                                : 'bg-[#0d1016]/80 text-[var(--p5-fg-2)] border border-white/10',
                        )}
                      >
                        {ev.verdictLabel}
                      </span>
                      <span
                        className={cn(
                          'p5-num text-[11px] px-1.5 py-0.5 rounded-[4px] bg-[#0d1016]/75 text-[var(--p5-fg-2)] transition-opacity duration-150',
                          presentationMode ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
                        )}
                      >
                        0{idx + 1} · {ev.card.sku}
                      </span>
                    </div>

                    {/* Top-right hover actions */}
                    {!presentationMode && (
                      <div className="no-print absolute top-2.5 right-2.5 flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity duration-150" onClick={e => e.stopPropagation()}>
                        {idx > 0 && (
                          <button
                            type="button"
                            onClick={() => setSelectedIds(prev => [ev.card.id, ...prev.filter(x => x !== ev.card.id)])}
                            className="px-2 py-0.5 rounded-[5px] bg-[#0d1016]/85 text-[11px] text-[var(--p5-fg-2)] hover:text-white cursor-pointer"
                          >
                            设为基准
                          </button>
                        )}
                        {evaluated.length > 2 && (
                          <button
                            type="button"
                            aria-label={`移除 ${ev.card.name}`}
                            onClick={() => setSelectedIds(prev => prev.filter(x => x !== ev.card.id))}
                            className="w-6 h-6 rounded-[5px] bg-[#0d1016]/85 grid place-items-center text-[var(--p5-fg-2)] hover:text-[var(--p5-crimson)] cursor-pointer"
                          >
                            <X size={12} />
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Card Body — Clean Neutral Typography Below Swatch */}
                  <div className="p-4 flex-1 flex flex-col gap-3.5">
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="text-[15px] font-medium text-[var(--p5-fg)] truncate">{ev.card.name}</h3>
                        {ev.card.sources[0]?.url && (
                          <a href={ev.card.sources[0].url} target="_blank" rel="noreferrer" onClick={e => e.stopPropagation()} className="text-[var(--p5-muted)] hover:text-[var(--p5-cyan)] shrink-0">
                            <ExternalLink size={12} />
                          </a>
                        )}
                      </div>
                      <p className="text-[12px] text-[var(--p5-muted)] truncate mt-0.5">
                        {ev.card.brand} · <span className="p5-num">{ev.activeFormat.label}</span> · {ev.activeFinish.label}
                      </p>
                    </div>

                    {/* Hero Total Price: 32px Light Weight Neutral White */}
                    <div className="space-y-2">
                      <div className="flex items-baseline justify-between gap-2">
                        <strong
                          className="p5-hero-num text-[32px] leading-none text-[var(--p5-fg)]"
                          data-testid={`compare-col-total-${idx}`}
                        >
                          {ev.totalCost != null ? formatMoneyFast(ev.totalCost) : '待补价'}
                        </strong>
                        {idx === 0 ? (
                          <span className="text-[11px] text-[var(--p5-muted)]">基准</span>
                        ) : ev.deltaCost != null && ev.deltaPct != null ? (
                          <span className={cn(
                            'p5-num inline-flex items-center gap-0.5 text-[12px]',
                            ev.deltaCost < 0 ? 'text-[var(--p5-ok)]' : 'text-[var(--p5-fg-2)]',
                          )}>
                            {ev.deltaCost < 0 ? <ArrowDownRight size={12} /> : <ArrowUpRight size={12} />}
                            {ev.deltaPct > 0 ? `+${ev.deltaPct.toFixed(1)}%` : `${ev.deltaPct.toFixed(1)}%`}
                          </span>
                        ) : null}
                      </div>

                      <div className="flex items-center justify-between p5-num text-[11px] text-[var(--p5-muted)]">
                        <span>{ev.boxes != null ? `${ev.boxes} 箱 · ${ev.purchaseM2?.toFixed(1)} m²` : '包装待核'}</span>
                        <span className="text-[var(--p5-fg-2)]">{ev.effectiveUnitPrice != null ? `¥${ev.effectiveUnitPrice.toFixed(0)}/m²` : '待询价'}</span>
                      </div>

                      <div className="h-[2px] w-full rounded-full bg-[var(--p5-bg-3)] overflow-hidden">
                        <div
                          className={cn(
                            'h-full transition-all duration-300',
                            blockedByFire ? 'bg-[var(--p5-crimson)]' : isRec ? 'bg-[var(--p5-cyan)]' : ev.verdictTone === 'savings' ? 'bg-[var(--p5-ok)]' : 'bg-[var(--p5-fg-2)]/50',
                          )}
                          style={{ width: `${ev.costBarPct}%` }}
                        />
                      </div>
                    </div>

                    {/* Clean 3-Column Spec Summary */}
                    <div className="grid grid-cols-3 gap-2 pt-3 border-t border-[var(--p5-hairline)] text-[11px]">
                      <div>
                        <div className="text-[var(--p5-muted)]">厚度</div>
                        <div className="p5-num text-[12px] text-[var(--p5-fg)] mt-0.5 truncate">{cleanThickness(ev.activeFormat.thickness)}</div>
                      </div>
                      <div>
                        <div className="text-[var(--p5-muted)]">防火防滑</div>
                        <div className={cn('p5-num text-[12px] mt-0.5 truncate', blockedByFire ? 'text-[var(--p5-crimson)]' : 'text-[var(--p5-fg)]')}>
                          {ev.safety.fireClass}级 · {domain === 'floor' ? ev.activeFinish.slipGrade : '—'}
                        </div>
                      </div>
                      <div>
                        <div className="text-[var(--p5-muted)]">推荐节点</div>
                        <div className="p5-num text-[12px] text-[var(--p5-fg)] mt-0.5 truncate">{ev.detail.code}</div>
                      </div>
                    </div>

                    {/* Tuning & Primary Adopt CTA */}
                    {presentationMode ? (
                      <p className="text-[12px] text-[var(--p5-fg-2)] leading-relaxed line-clamp-2 mt-auto pt-2 border-t border-[var(--p5-hairline)]">
                        {ev.card.wearAndJoint}
                      </p>
                    ) : (
                      <div className="no-print space-y-2.5 mt-auto pt-1" onClick={e => e.stopPropagation()}>
                        <button
                          type="button"
                          onClick={() => setEditingCardId(cur => (cur === ev.card.id ? null : ev.card.id))}
                          className="w-full flex items-center justify-between py-1 text-[12px] text-[var(--p5-muted)] hover:text-[var(--p5-fg)] cursor-pointer transition-colors"
                        >
                          <span className="inline-flex items-center gap-1.5"><SlidersHorizontal size={11} />规格、表面与自填价</span>
                          <ChevronDown size={12} className={cn('transition-transform duration-150', editingCardId === ev.card.id && 'rotate-180')} />
                        </button>
                        {editingCardId === ev.card.id && (
                          <div className="rounded-[6px] bg-[var(--p5-bg-0)] border border-[var(--p5-hairline)] p-2.5 space-y-2 text-[11px]">
                            {formats.length > 1 && (
                              <div className="flex flex-wrap gap-1">
                                {formats.map(f => (
                                  <button key={f.id} type="button" onClick={() => updateCol(ev.card.id, { formatId: f.id })} className={cn('p5-num px-2 py-0.5 rounded-[4px] border cursor-pointer transition-colors', ev.activeFormat.id === f.id ? 'bg-[var(--p5-cyan-soft)] text-[var(--p5-cyan)] border-[var(--p5-cyan)]/45' : 'bg-[var(--p5-bg-2)] border-transparent text-[var(--p5-fg-2)]')}>
                                    {f.label}
                                  </button>
                                ))}
                              </div>
                            )}
                            <div className="flex flex-wrap gap-1">
                              {finishes.map(fin => (
                                <button key={fin.id} type="button" onClick={() => updateCol(ev.card.id, { finishId: fin.id })} className={cn('px-2 py-0.5 rounded-[4px] border cursor-pointer transition-colors', ev.activeFinish.id === fin.id ? 'bg-[var(--p5-cyan-soft)] text-[var(--p5-cyan)] border-[var(--p5-cyan)]/45' : 'bg-[var(--p5-bg-2)] border-transparent text-[var(--p5-fg-2)]')}>
                                  {fin.label}
                                </button>
                              ))}
                            </div>
                            <div className="flex items-center gap-1.5">
                              <span className="text-[var(--p5-muted)]">自填价 ¥</span>
                              <input
                                value={choice.customPrice ?? ''}
                                placeholder={ev.effectiveUnitPrice != null ? String(ev.effectiveUnitPrice) : '留空'}
                                onChange={e => updateCol(ev.card.id, { tierId: e.target.value.trim() ? 'tier-custom' : undefined, customPrice: e.target.value })}
                                className="p5-num w-20 h-6 px-2 rounded-[4px] border border-[var(--p5-hairline-strong)] bg-[var(--p5-bg-1)] text-right text-[var(--p5-fg)] outline-none focus:border-[var(--p5-cyan)]"
                              />
                              <span className="p5-num text-[var(--p5-muted)]">/m²</span>
                            </div>
                          </div>
                        )}
                        <button
                          type="button"
                          disabled={!canAdopt || blockedByFire}
                          onClick={() => {
                            if (blockedByFire) return;
                            if (domain === 'wall' && ev.card.applyToken) {
                              onAdoptWall?.(ev.card.applyToken);
                              onBackToPlan?.();
                            } else if (domain === 'floor') {
                              onAdoptFloor?.(ev.card);
                              onBackToPlan?.();
                            }
                          }}
                          className={cn(
                            'w-full h-8 text-[12px] font-medium inline-flex items-center justify-center gap-1.5 cursor-pointer transition-all disabled:opacity-40',
                            blockedByFire
                              ? 'rounded-[6px] bg-[var(--p5-crimson-soft)] text-[var(--p5-crimson)] border border-[var(--p5-crimson)]/35'
                              : isRec
                                ? 'p5-brand-cut bg-[var(--p5-cyan)] text-[#081218] hover:brightness-105'
                                : 'rounded-[6px] bg-[var(--p5-bg-2)] hover:bg-[var(--p5-bg-3)] text-[var(--p5-fg)] border border-[var(--p5-hairline-strong)]',
                          )}
                        >
                          {blockedByFire ? <><ShieldX size={13} />规范红线拦截</> : <><Check size={13} />采纳此方案</>}
                        </button>
                      </div>
                    )}
                  </div>
                </article>
              );
            })}
          </section>
        </div>

        {/* Right Compliance & Detail Sidebar */}
        <aside className="w-[316px] shrink-0 border-l border-[var(--p5-hairline)] bg-[var(--p5-bg-1)] p-4 overflow-auto flex flex-col gap-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="p5-num text-[11px] uppercase tracking-[0.12em] text-[var(--p5-muted)]">COMPLIANCE</div>
              <h3 className="text-[15px] font-medium text-[var(--p5-fg)] mt-0.5">规范安全核验</h3>
            </div>
            <span className={cn(
              'px-2 py-0.5 rounded-[5px] p5-num text-[11px]',
              complianceStats.blockedCount > 0
                ? 'bg-[var(--p5-crimson-soft)] text-[var(--p5-crimson)] border border-[var(--p5-crimson)]/35'
                : 'bg-[var(--p5-bg-2)] text-[var(--p5-fg-2)]',
            )}>
              {complianceStats.blockedCount > 0 ? `拦截 ${complianceStats.blockedCount}` : `待核 ${complianceStats.needsReportCount}/${evaluated.length}`}
            </span>
          </div>

          <div className="rounded-[8px] p-3.5 bg-[var(--p5-bg-2)] flex items-end justify-between">
            <div>
              <div className="text-[11px] text-[var(--p5-muted)]">
                {hudActive?.deltaPct != null && hudActive.deltaPct < 0 ? '较基准降本幅度' : '预算占用比例'}
              </div>
              <div className="p5-hero-num text-[32px] text-[var(--p5-fg)] leading-none mt-1.5">
                {hudActive?.deltaPct != null && hudActive.deltaPct < 0
                  ? `${Math.abs(hudActive.deltaPct).toFixed(1)}%`
                  : hudBudgetUtilPct != null ? `${hudBudgetUtilPct.toFixed(1)}%` : '0.0%'}
              </div>
            </div>
            <div className="flex items-center gap-3 p5-num text-[11px]">
              <span className="text-[var(--p5-fg-2)]">待核 {String(complianceStats.needsReportCount).padStart(2, '0')}</span>
              <span className={complianceStats.blockedCount > 0 ? 'text-[var(--p5-crimson)]' : 'text-[var(--p5-muted)]'}>
                拦截 {String(complianceStats.blockedCount).padStart(2, '0')}
              </span>
            </div>
          </div>

          {!presentationMode && (
            <div className="grid grid-cols-2 gap-1.5 no-print">
              {SPACE_SAFETY_SCENARIOS.map(sc => (
                <button
                  key={sc.id}
                  type="button"
                  onClick={() => setScenarioId(sc.id)}
                  className={cn(
                    'px-2.5 py-1.5 rounded-[6px] text-[12px] truncate cursor-pointer transition-all duration-150 last:odd:col-span-2 border',
                    scenarioId === sc.id
                      ? sc.minFireFloor === 'A'
                        ? 'bg-[var(--p5-crimson-soft)] text-[var(--p5-crimson)] border-[var(--p5-crimson)]/40 font-medium'
                        : 'bg-[var(--p5-cyan-soft)] text-[var(--p5-cyan)] border-[var(--p5-cyan)]/40 font-medium'
                      : 'bg-[var(--p5-bg-2)] border-transparent text-[var(--p5-fg-2)] hover:text-[var(--p5-fg)]',
                  )}
                >
                  {sc.shortLabel}
                </button>
              ))}
            </div>
          )}

          <div className="rounded-[6px] bg-[var(--p5-bg-2)] border-l-2 border-[var(--p5-crimson)] px-3 py-2 text-[12px] space-y-0.5">
            <div className="flex flex-wrap gap-x-2.5 text-[var(--p5-fg)]">
              <span>防火 ≥ <b className="p5-num font-medium">{domain === 'floor' ? activeScenario.minFireFloor : activeScenario.minFireWall}级</b></span>
              {domain === 'floor' && <span>防滑 ≥ <b className="p5-num font-medium">{activeScenario.minSlipFloor}</b></span>}
              {activeScenario.forbidMirrorGlare && <span className="text-[var(--p5-crimson)]">禁镜面反光</span>}
            </div>
            <div className="p5-num text-[11px] text-[var(--p5-muted)]">{activeScenario.fireCodeRef}</div>
          </div>

          <div className="border-y border-[var(--p5-hairline)] divide-y divide-[var(--p5-hairline)] text-[12px]">
            <div className="grid grid-cols-[minmax(0,1.5fr)_42px_44px_32px] gap-1 py-2 text-[11px] text-[var(--p5-muted)]">
              <span>材料</span>
              <span>防火</span>
              <span>{domain === 'floor' ? '防滑' : '节点'}</span>
              <span className="text-right">状态</span>
            </div>
            {evaluated.map(ev => (
              <div
                key={ev.card.id}
                onClick={() => setFocusedColId(ev.card.id)}
                className={cn(
                  'grid grid-cols-[minmax(0,1.5fr)_42px_44px_32px] items-center gap-1 py-2 px-1.5 rounded-[5px] cursor-pointer transition-colors',
                  hudActive?.card.id === ev.card.id && 'bg-[var(--p5-cyan-soft)]',
                  ev.safety.summaryLevel === 'blocked' && 'bg-[var(--p5-crimson-soft)]',
                )}
              >
                <span className="truncate text-[var(--p5-fg)]">{ev.card.name}</span>
                <span className={cn('p5-num text-[11px]', ev.safety.fireStatus === 'hard_fail' ? 'text-[var(--p5-crimson)]' : 'text-[var(--p5-fg-2)]')}>
                  {ev.safety.fireStatus === 'hard_fail' ? '否决' : `${ev.safety.fireClass}级`}
                </span>
                <span className="p5-num text-[11px] text-[var(--p5-fg-2)]">
                  {domain === 'floor' ? ev.activeFinish.slipGrade : ev.detail.code.replace('DT-', '')}
                </span>
                <span className="flex justify-end">
                  {ev.safety.summaryLevel === 'blocked' ? (
                    <ShieldX size={13} className="text-[var(--p5-crimson)]" />
                  ) : ev.safety.summaryLevel === 'caution_report' ? (
                    <ShieldAlert size={13} className="text-amber-400" />
                  ) : (
                    <ShieldCheck size={13} className="text-[var(--p5-ok)]" />
                  )}
                </span>
              </div>
            ))}
          </div>

          {hudActive && (
            <div className="rounded-[8px] bg-[var(--p5-bg-2)] p-3 space-y-2">
              <div className="flex items-center justify-between gap-2 text-[12px]">
                <span className="font-medium text-[var(--p5-fg)] truncate">{hudActive.detail.name}</span>
                <span className="p5-num text-[var(--p5-cyan)] shrink-0">¥{hudActive.detail.unitPrice}/m</span>
              </div>
              <div className="flex items-center justify-center py-1.5 rounded-[6px] bg-[var(--p5-bg-0)] border border-[var(--p5-hairline)]">
                <DetailDiagram svgKey={hudActive.detail.svgKey} />
              </div>
              <p className="text-[11px] text-[var(--p5-muted)] leading-relaxed">{hudActive.detail.constructionNote}</p>
            </div>
          )}

          <div className="mt-auto rounded-[8px] p-3 bg-[var(--p5-bg-2)] border-l-2 border-[var(--p5-cyan)] text-[12px] leading-relaxed">
            <div className="text-[11px] font-medium text-[var(--p5-cyan)] mb-1">选材结论纪要</div>
            <p className="text-[var(--p5-fg-2)]">{aiSummary}</p>
          </div>
        </aside>
      </div>

      {/* Bottom Summary & Export Strip */}
      <footer className="h-12 shrink-0 px-5 bg-[var(--p5-bg-1)] border-t border-[var(--p5-hairline)] flex items-center justify-between gap-4">
        <div className="flex items-center gap-6 min-w-0">
          <div>
            <span className="block text-[11px] text-[var(--p5-muted)]">核算范围</span>
            <strong className="text-[13px] font-medium text-[var(--p5-fg)]">
              {scopeLabel} · <span className="p5-num">{activeAreaM2.toFixed(1)} m²</span>
            </strong>
          </div>
          {baselineEval && (
            <div className="hidden sm:block border-l border-[var(--p5-hairline)] pl-5">
              <span className="block text-[11px] text-[var(--p5-muted)]">基准实买</span>
              <strong className="p5-hero-num text-[15px] text-[var(--p5-fg-2)]">
                {baselineEval.totalCost != null ? formatMoneyFast(baselineEval.totalCost) : '待补价'}
              </strong>
            </div>
          )}
          {hudActive && (
            <div className="border-l border-[var(--p5-hairline)] pl-5">
              <span className="block text-[11px] text-[var(--p5-cyan)]">当前聚焦 · {hudActive.card.name}</span>
              <div className="flex items-baseline gap-2">
                <strong className="p5-hero-num text-[20px] text-[var(--p5-fg)] leading-none">
                  {hudActive.totalCost != null ? formatMoneyFast(hudActive.totalCost) : '待补价'}
                </strong>
                {hudActive.deltaCost != null && hudActive.deltaPct != null && hudActive.card.id !== baselineEval?.card.id && (
                  <span className={cn('p5-num text-[11px]', hudActive.deltaCost < 0 ? 'text-[var(--p5-ok)]' : 'text-[var(--p5-muted)]')}>
                    {hudActive.deltaCost < 0 ? '省 ' : '增 '}{formatMoneyFast(Math.abs(hudActive.deltaCost))} ({hudActive.deltaPct.toFixed(1)}%)
                  </span>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="no-print flex items-center gap-2 shrink-0">
          <span className="hidden xl:inline p5-num text-[11px] text-[var(--p5-muted)]">v{studyRevision} · CNY</span>
          <button type="button" onClick={() => window.print()} className="h-7 px-3 rounded-[6px] bg-[var(--p5-bg-2)] hover:bg-[var(--p5-bg-3)] text-[var(--p5-fg-2)] hover:text-[var(--p5-fg)] text-[12px] inline-flex items-center gap-1.5 cursor-pointer transition-colors">
            <Printer size={12} />PDF
          </button>
          <button type="button" onClick={exportEvidenceHtml} className="p5-brand-cut h-7 px-3.5 bg-[var(--p5-cyan)] text-[#081218] text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer hover:brightness-105">
            <FileCode2 size={12} />导出证据页
          </button>
        </div>
      </footer>
    </div>
  );
}
