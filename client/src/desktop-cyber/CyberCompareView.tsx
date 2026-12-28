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

export type CyberChassisId = 'ceramic-01' | 'gunmetal-02';

export interface CyberCompareViewProps {
  studyName: string;
  studyRevision: number;
  zoneName: string;
  zonePolygon?: [number, number][];
  activeWallColor?: string;
  activeWallName?: string;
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
  chassis: CyberChassisId;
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

export default function CyberCompareView({
  studyName,
  studyRevision,
  zoneName,
  zonePolygon,
  activeWallColor = '#E2DED6',
  activeWallName = '哑光无机内墙乳胶漆',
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
  chassis,
  studyFloorCards,
  customPoolCards,
  isConfirmedStudy,
  onAdoptFloor,
  onAdoptWall,
  onOpenDiscover,
  onBackToPlan,
}: CyberCompareViewProps) {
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
  const axonPalette = chassis === 'ceramic-01' ? 'nordic-fjord' : 'laser-optics';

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
      return `推荐「${rec.card.name}」（${rec.activeFormat.label} · ${rec.activeFinish.label}）：实买 ${rec.boxes} 箱，较基准节省 ${formatMoneyFast(Math.abs(rec.deltaCost))}（${rec.deltaPct.toFixed(1)}%）；大货前请核验 GB 8624 防火与防滑报告。`;
    }
    if (complianceStats.blockedCount > 0) {
      return `当前「${activeScenario.shortLabel}」场景存在 ${complianceStats.blockedCount} 项规范红线否决，请优先选择满足 A/B1 级不燃条件的候选。`;
    }
    return `同面积（${activeAreaM2.toFixed(1)} m²）、整箱实买与 ${costBoundaryLabel} 口径对齐完成；未知项诚实标注不置 ¥0。`;
  }, [evaluated, complianceStats, activeScenario, activeAreaM2, costBoundaryLabel]);

  const exportEvidenceHtml = () => {
    const cardsHtml = evaluated.map((ev, i) => `
      <div style="border:1px solid #cbd5e1;padding:14px;background:#fff;">
        <div style="font-family:monospace;font-size:11px;color:#64748b;">0${i + 1} · ${escapeHtml(ev.verdictLabel)}</div>
        <div style="height:108px;margin:8px 0;background:${escapeHtml(ev.activeFinish.color)};overflow:hidden;border:1px solid #e2e8f0;">
          ${ev.card.imageUrl ? `<img src="${escapeHtml(ev.card.imageUrl)}" style="width:100%;height:100%;object-fit:cover;" />` : ''}
        </div>
        <h3 style="margin:4px 0;font-size:15px;">${escapeHtml(ev.card.name)}</h3>
        <div style="font-size:11px;color:#64748b;">${escapeHtml(ev.card.brand)} · ${escapeHtml(ev.activeFormat.spec)} · ${escapeHtml(ev.activeFinish.label)}</div>
        <div style="margin:10px 0;font-size:20px;font-weight:700;font-family:monospace;">${ev.totalCost != null ? formatMoneyFast(ev.totalCost) : '待补价'}</div>
        <div style="font-size:11px;color:#475569;">采购：${ev.boxes ?? '—'} 箱 (${ev.purchaseM2?.toFixed(1) ?? '—'} m²) · 厚度 ${escapeHtml(cleanThickness(ev.activeFormat.thickness))} · 防火 ${escapeHtml(ev.safety.fireClass)}级</div>
      </div>`).join('');
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><title>Aurora CYBER-CAD · ${escapeHtml(studyName)}</title></head><body style="font-family:system-ui,sans-serif;background:#eef2f7;color:#141923;padding:24px;max-width:1280px;margin:auto;"><h1 style="font-size:20px;margin:0 0 6px;">AURORA // SPEC-MATRIX · ${escapeHtml(studyName)} (v${studyRevision})</h1><p style="font-size:12px;color:#64748b;margin:0 0 18px;">${escapeHtml(scopeLabel)} · ${activeAreaM2.toFixed(1)} m² · ${escapeHtml(costBoundaryLabel)} · ${escapeHtml(aiSummary)}</p><div style="display:grid;grid-template-columns:repeat(${evaluated.length},1fr);gap:14px;">${cardsHtml}</div></body></html>`;
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const link = document.createElement('a');
    const url = URL.createObjectURL(blob);
    link.href = url;
    link.download = `Aurora-CyberSpec-${zoneName.split(' · ')[0]}-v${studyRevision}.html`;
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
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-[var(--cy-shell)]">
      {/* Desktop Sub-Control Dock */}
      {presentationMode ? (
        <div className="no-print h-9 shrink-0 px-4 flex items-center justify-between border-b border-[var(--cy-border)] bg-[var(--cy-titlebar)] text-[var(--cy-titlebar-fg)]">
          <div className="flex items-center gap-2.5 text-xs">
            <span className="px-2 py-0.5 bg-[var(--cy-volt)] text-[var(--cy-volt-ink)] font-mono text-[10px] font-bold tracking-wider">汇报模式</span>
            <span className="font-mono text-[11px] opacity-80">{studyName} · {scopeLabel} ({activeAreaM2.toFixed(1)} m²)</span>
          </div>
          <div className="flex items-center gap-1.5">
            <button type="button" onClick={() => window.print()} className="h-6 px-2.5 border border-white/20 bg-white/10 hover:bg-white/20 font-mono text-[11px] inline-flex items-center gap-1 cursor-pointer">
              <Printer size={11} />PDF
            </button>
            <button type="button" onClick={exportEvidenceHtml} className="h-6 px-2.5 border border-white/20 bg-white/10 hover:bg-white/20 font-mono text-[11px] inline-flex items-center gap-1 cursor-pointer">
              <FileCode2 size={11} />HTML
            </button>
            <button type="button" onClick={() => setPresentationMode(false)} className="cy-cut-btn h-6 px-3 bg-[var(--cy-crimson)] text-white font-mono text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer">
              <X size={11} />退出汇报
            </button>
          </div>
        </div>
      ) : (
        <div className="no-print h-10 shrink-0 px-3.5 flex items-center justify-between gap-2 border-b border-[var(--cy-border)] bg-[var(--cy-panel)]">
          <div className="flex items-center gap-2 flex-wrap">
            <div className="inline-flex border border-[var(--cy-border-strong)] bg-[var(--cy-well)] p-0.5 text-[11px] font-mono">
              <button
                type="button"
                onClick={() => switchDomain('floor')}
                className={cn('px-2.5 py-0.5 inline-flex items-center gap-1 cursor-pointer transition-colors', domain === 'floor' ? 'bg-[var(--cy-titlebar)] text-[var(--cy-volt)] font-bold' : 'text-[var(--cy-muted)] hover:text-[var(--cy-fg)]')}
              >
                <Layers size={11} />FLOOR 地面
              </button>
              <button
                type="button"
                onClick={() => switchDomain('wall')}
                className={cn('px-2.5 py-0.5 inline-flex items-center gap-1 cursor-pointer transition-colors', domain === 'wall' ? 'bg-[var(--cy-titlebar)] text-[var(--cy-volt)] font-bold' : 'text-[var(--cy-muted)] hover:text-[var(--cy-fg)]')}
              >
                <PaintBucket size={11} />WALL 墙面
              </button>
            </div>

            <div className="inline-flex border border-[var(--cy-border)] bg-[var(--cy-well)] p-0.5 text-[11px] font-mono">
              <button type="button" onClick={() => setScope('zone')} className={cn('px-2.5 py-0.5 cursor-pointer', scope === 'zone' ? 'bg-[var(--cy-elevated)] text-[var(--cy-fg)] font-bold' : 'text-[var(--cy-muted)]')}>
                {zoneName.split(' · ')[0]} · {activeAreaM2.toFixed(1)}m²
              </button>
              <button type="button" onClick={() => setScope('total')} className={cn('px-2.5 py-0.5 cursor-pointer', scope === 'total' ? 'bg-[var(--cy-elevated)] text-[var(--cy-fg)] font-bold' : 'text-[var(--cy-muted)]')}>
                全空间 · {(domain === 'floor' ? totalFloorAreaM2 : totalWallAreaM2).toFixed(1)}m²
              </button>
            </div>

            <div className="hidden md:inline-flex border border-[var(--cy-border)] bg-[var(--cy-well)] p-0.5 text-[11px] font-mono">
              <button type="button" onClick={() => setGlobalTier('tier-std')} className={cn('px-2 py-0.5 cursor-pointer', globalTier === 'tier-std' ? 'bg-[var(--cy-elevated)] text-[var(--cy-fg)] font-bold' : 'text-[var(--cy-muted)]')}>
                参考价
              </button>
              <button type="button" onClick={() => setGlobalTier('tier-bulk')} className={cn('px-2 py-0.5 cursor-pointer', globalTier === 'tier-bulk' ? 'bg-[var(--cy-elevated)] text-[var(--cy-fg)] font-bold' : 'text-[var(--cy-muted)]')}>
                集采 -8%
              </button>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setShow3DSwatch(v => !v)}
              className={cn(
                'h-7 px-2.5 border font-mono text-[11px] inline-flex items-center gap-1 cursor-pointer transition-colors',
                show3DSwatch
                  ? 'border-[var(--cy-cyan)] bg-[var(--cy-cyan-soft)] text-[var(--cy-fg)] font-bold'
                  : 'border-[var(--cy-border-strong)] bg-[var(--cy-elevated)] text-[var(--cy-fg-soft)] hover:text-[var(--cy-fg)]',
              )}
            >
              <Box size={11} />3D 小样
            </button>

            <StudioPopover>
              <StudioPopoverTrigger asChild>
                <button
                  type="button"
                  disabled={selectedIds.length >= 4 || availableToAdd.length === 0}
                  className="h-7 px-2.5 border border-[var(--cy-border-strong)] bg-[var(--cy-elevated)] text-[var(--cy-fg)] font-mono text-[11px] inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
                >
                  <Plus size={11} />加选 ({selectedIds.length}/4)
                </button>
              </StudioPopoverTrigger>
              <StudioPopoverContent align="end" className="w-72 p-2.5 bg-[var(--cy-titlebar)] text-[var(--cy-titlebar-fg)] border-[var(--cy-cyan)]/40">
                <div className="font-mono text-[10px] tracking-widest uppercase text-[var(--cy-cyan-bright)] px-1 pb-2 border-b border-white/10">
                  加入比选
                </div>
                <div className="max-h-60 overflow-auto divide-y divide-white/10 mt-1">
                  {availableToAdd.slice(0, 12).map(c => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => setSelectedIds(prev => (prev.length < 4 ? [...prev, c.id] : prev))}
                      className="w-full flex items-center gap-2.5 px-2 py-2 text-left hover:bg-white/10 transition-colors cursor-pointer"
                    >
                      <span className="w-6 h-6 border border-white/20 shrink-0" style={{ background: c.color }} />
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-semibold truncate">{c.name}</div>
                        <div className="font-mono text-[10px] text-white/60 truncate">{c.brand} · {c.unitPrice != null ? `¥${c.unitPrice}/m²` : '待询价'}</div>
                      </div>
                    </button>
                  ))}
                </div>
                {onOpenDiscover && (
                  <button
                    type="button"
                    onClick={onOpenDiscover}
                    className="mt-2 w-full h-7 bg-[var(--cy-volt)] text-[var(--cy-volt-ink)] font-mono text-[11px] font-bold cursor-pointer"
                  >
                    + 打开 AI 搜材与小样扫描仪
                  </button>
                )}
              </StudioPopoverContent>
            </StudioPopover>

            <button
              type="button"
              onClick={() => setPresentationMode(true)}
              className="cy-cut-btn h-7 px-3 bg-[var(--cy-titlebar)] text-[var(--cy-volt)] border border-[var(--cy-cyan)]/40 font-mono text-[11px] font-bold inline-flex items-center gap-1.5 cursor-pointer hover:brightness-110"
            >
              <MonitorPlay size={12} />汇报模式
            </button>
          </div>
        </div>
      )}

      {/* Main Split Body */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        {/* Left Scrollable Optical Stage + Chamfered Cartridge Grid */}
        <div className="flex-1 min-w-0 overflow-auto p-3.5 space-y-3.5">
          {/* 1. OPTICAL 3D GTAO CHAMBER + 2D SCHEMATIC */}
          <section className="border border-[var(--cy-border-strong)] bg-[var(--cy-elevated)] shadow-[var(--cy-shadow)] overflow-hidden">
            <div className="h-8 px-3 flex items-center justify-between gap-2 bg-[var(--cy-titlebar)] text-[var(--cy-titlebar-fg)] border-b border-[var(--cy-cyan)]/25">
              <div className="flex items-center gap-2 min-w-0">
                <span className="w-2 h-2 bg-[var(--cy-volt)] shrink-0" />
                <span className="font-display text-[15px] font-extrabold tracking-wider uppercase cy-prism truncate">
                  {zoneName.split(' · ')[0]} · 3D 预览
                </span>
                <span className="hidden xl:inline font-mono text-[10.5px] text-[var(--cy-titlebar-muted)] tabular-nums">
                  {activeAreaM2.toFixed(1)} m² · H {wallHeightM.toFixed(2)} m · {hudActive?.card.name}
                </span>
              </div>
              <div className="flex items-center gap-2 no-print shrink-0">
                <div className="inline-flex border border-white/15 bg-black/30 p-0.5 font-mono text-[10.5px]">
                  <button type="button" onClick={() => setSpatialMode('split')} className={cn('px-2 py-0.5 cursor-pointer', spatialMode === 'split' ? 'bg-[var(--cy-cyan)] text-[#07111a] font-bold' : 'text-white/65')}>
                    SPLIT
                  </button>
                  <button type="button" onClick={() => setSpatialMode('3d')} className={cn('px-2 py-0.5 cursor-pointer', spatialMode === '3d' ? 'bg-[var(--cy-cyan)] text-[#07111a] font-bold' : 'text-white/65')}>
                    FULL 3D
                  </button>
                </div>
                <label className="inline-flex items-center gap-1.5 px-2 py-0.5 border border-white/15 bg-black/30 font-mono text-[10.5px] text-white/80">
                  <RotateCw size={10} className="text-[var(--cy-cyan-bright)]" />
                  <input
                    type="range"
                    min={0}
                    max={359}
                    value={yawDeg}
                    aria-label="旋转 3D 空间视角"
                    onChange={e => setYawDeg(Number(e.target.value))}
                    className="w-18 accent-[#00e5ff] cursor-ew-resize"
                  />
                  <span className="tabular-nums w-7 text-right text-[var(--cy-volt)] font-bold">{yawDeg}°</span>
                </label>
              </div>
            </div>

            <div className={cn('grid gap-2.5 p-2.5 bg-[var(--cy-panel)]', spatialMode === 'split' ? 'grid-cols-1 md:grid-cols-12' : 'grid-cols-1')}>
              {spatialMode === 'split' && (
                <div className="md:col-span-4 border border-[var(--cy-border)] bg-[var(--cy-elevated)] p-2.5 flex flex-col justify-between">
                  <div className="flex items-center justify-between font-mono text-[9.5px] text-[var(--cy-muted)] uppercase tracking-widest">
                    <span>铺装示意</span>
                    <span className="text-[var(--cy-cyan)] font-bold">{spatialFloorFormat}</span>
                  </div>
                  <svg viewBox="0 0 220 184" className="w-full h-[200px]">
                    <polygon
                      points={plan2DPoints}
                      fill={spatialFloorColor}
                      fillOpacity="0.86"
                      stroke="var(--la-draw-ink)"
                      strokeWidth="1.4"
                    />
                    <rect x="72" y="76" width="76" height="28" fill="#141a24" fillOpacity="0.92" stroke="#00d4ff" strokeWidth="1" />
                    <text x="110" y="90" textAnchor="middle" fill="#f0fbff" fontSize="10" fontWeight="700" fontFamily="monospace">
                      {activeAreaM2.toFixed(1)} m²
                    </text>
                    <text x="110" y="100" textAnchor="middle" fill="#d8ff00" fontSize="7.5" fontFamily="monospace">
                      FFL ±0.000
                    </text>
                  </svg>
                  <div className="flex items-center justify-between font-mono text-[10px] text-[var(--cy-muted)] border-t border-[var(--cy-border)] pt-1.5">
                    <span className="truncate">地：{hudActive?.card.name}</span>
                    <span className="font-bold text-[var(--cy-fg)] shrink-0">{hudActive?.detail.code}</span>
                  </div>
                </div>
              )}

              <div className={cn('cy-optic-frame relative border border-[var(--cy-border-strong)] overflow-hidden h-[264px]', spatialMode === 'split' ? 'md:col-span-8' : 'col-span-1')}>
                <div className="cy-laser-sweep" aria-hidden="true" />
                <Suspense fallback={<div className="grid h-full place-items-center font-mono text-xs text-[var(--cy-muted)]">INIT GTAO ENGINE…</div>}>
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
                    uiPalette={axonPalette}
                  />
                </Suspense>

                {hudActive && (
                  <div className="pointer-events-none absolute right-3 bottom-3 z-10 px-3 py-1.5 bg-[var(--cy-titlebar)]/92 text-[var(--cy-titlebar-fg)] border border-[var(--cy-cyan)]/45 shadow-lg flex items-center gap-2.5 cy-cut-btn">
                    <span className="w-2 h-6 bg-[var(--cy-volt)]" />
                    <div>
                      <div className="font-mono text-[9.5px] text-[var(--cy-cyan-bright)] uppercase tracking-wider leading-tight">
                        {hudActive.card.name} · {hudActive.activeFormat.label}
                      </div>
                      <div className="font-display text-lg font-extrabold tabular-nums leading-none mt-0.5">
                        {hudActive.totalCost != null ? formatMoneyFast(hudActive.totalCost) : '待补价'}
                        {hudActive.deltaPct != null && (
                          <span className={cn('ml-2 font-mono text-[11px]', hudActive.deltaCost != null && hudActive.deltaCost < 0 ? 'text-[var(--cy-volt)]' : 'text-white/70')}>
                            {hudActive.deltaPct > 0 ? `+${hudActive.deltaPct.toFixed(1)}%` : `${hudActive.deltaPct.toFixed(1)}%`}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                )}
                <div className="pointer-events-none absolute right-3 top-2.5 z-10 px-2 py-0.5 bg-[var(--cy-titlebar)]/88 border border-[var(--cy-cyan)]/35 font-mono text-[9.5px] text-[var(--cy-cyan-bright)]">
                  {hudActive?.detail.code} · 360°
                </div>
              </div>
            </div>
          </section>

          {/* 2. CHAMFERED SPECIMEN CARTRIDGE MATRIX */}
          <section
            className={cn(
              'grid gap-3',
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
                <div
                  key={ev.card.id}
                  onClick={() => setFocusedColId(ev.card.id)}
                  className={cn(
                    'cy-bevel-shell cursor-pointer',
                    (isRec || isFocused) && !blockedByFire && 'is-active',
                    blockedByFire && 'is-veto',
                  )}
                >
                  <article className="cy-bevel-inner p-3.5 flex flex-col gap-2.5">
                    {/* Cartridge Header */}
                    <div className="flex items-center justify-between gap-2 pb-2 border-b border-[var(--cy-border)]">
                      <div className="flex items-center gap-2">
                        <span className="font-display text-xl font-extrabold leading-none text-[var(--cy-muted)] tabular-nums">0{idx + 1}</span>
                        <span
                          className={cn(
                            'px-2 py-0.5 font-mono text-[10px] font-bold tracking-wider uppercase',
                            ev.verdictTone === 'recommended'
                              ? 'bg-[var(--cy-volt)] text-[var(--cy-volt-ink)]'
                              : ev.verdictTone === 'baseline'
                                ? 'bg-[var(--cy-titlebar)] text-[var(--cy-titlebar-fg)]'
                                : ev.verdictTone === 'veto'
                                  ? 'bg-[var(--cy-crimson)] text-white cy-caution'
                                  : ev.verdictTone === 'savings'
                                    ? 'bg-[var(--cy-ok-soft)] text-[var(--cy-ok)] border border-[var(--cy-ok)]/40'
                                    : 'bg-[var(--cy-well)] text-[var(--cy-fg-soft)]',
                          )}
                        >
                          {ev.verdictLabel}{isRec ? ' ★' : ''}
                        </span>
                      </div>
                      {!presentationMode && (
                        <div className="flex items-center gap-1 no-print" onClick={e => e.stopPropagation()}>
                          {idx > 0 && (
                            <button
                              type="button"
                              onClick={() => setSelectedIds(prev => [ev.card.id, ...prev.filter(x => x !== ev.card.id)])}
                              className="px-1.5 py-0.5 font-mono text-[10px] text-[var(--cy-muted)] hover:text-[var(--cy-fg)] hover:bg-[var(--cy-well)] cursor-pointer"
                            >
                              设为基准
                            </button>
                          )}
                          {evaluated.length > 2 && (
                            <button
                              type="button"
                              aria-label={`移除 ${ev.card.name}`}
                              onClick={() => setSelectedIds(prev => prev.filter(x => x !== ev.card.id))}
                              className="w-5 h-5 grid place-items-center text-[var(--cy-muted)] hover:text-[var(--cy-crimson)] cursor-pointer"
                            >
                              <X size={12} />
                            </button>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Full-bleed Tactile Swatch */}
                    <div
                      className="cy-cartridge-sheen relative h-36 border border-[var(--cy-border-strong)] overflow-hidden"
                      style={{ background: ev.activeFinish.color }}
                    >
                      {show3DSwatch && ev.card.imageUrl ? (
                        <Suspense fallback={<div className="grid h-full place-items-center font-mono text-[10px] text-white/75">3D…</div>}>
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
                            backgroundImage: 'linear-gradient(rgba(0,0,0,0.14) 1px, transparent 1px), linear-gradient(90deg, rgba(0,0,0,0.14) 1px, transparent 1px)',
                            backgroundSize: '33.33% 50%',
                          }}
                        />
                      )}
                      <span className="absolute top-1.5 left-1.5 px-1.5 py-0.5 bg-[var(--cy-titlebar)]/88 text-[var(--cy-cyan-bright)] font-mono text-[9.5px] font-bold tracking-wider">
                        {ev.card.sku}
                      </span>
                      <span className="absolute left-1.5 bottom-1.5 px-2 py-0.5 bg-[var(--cy-titlebar)]/88 text-white font-mono text-[10px] font-semibold">
                        {ev.activeFormat.label} · {ev.activeFinish.label}
                      </span>
                    </div>

                    {/* Identity */}
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="font-display text-[17px] font-extrabold tracking-wide truncate">{ev.card.name}</h3>
                        {ev.card.sources[0]?.url && (
                          <a href={ev.card.sources[0].url} target="_blank" rel="noreferrer" onClick={e => e.stopPropagation()} className="text-[var(--cy-muted)] hover:text-[var(--cy-cyan)] shrink-0">
                            <ExternalLink size={12} />
                          </a>
                        )}
                      </div>
                      <p className="font-mono text-[10.5px] text-[var(--cy-muted)] truncate">{ev.card.brand} · {ev.card.materialType}</p>
                    </div>

                    {/* Hero Cost */}
                    <div className="pt-2 border-t border-[var(--cy-border)] space-y-1.5">
                      <div className="flex items-baseline justify-between gap-2">
                        <strong
                          className={cn(
                            'font-display text-[28px] font-extrabold tabular-nums leading-none tracking-tight',
                            isRec ? 'text-[var(--cy-cyan)]' : 'text-[var(--cy-fg)]',
                          )}
                          data-testid={`compare-col-total-${idx}`}
                        >
                          {ev.totalCost != null ? formatMoneyFast(ev.totalCost) : '待补价'}
                        </strong>
                        {idx === 0 ? (
                          <span className="font-mono text-[10px] px-1.5 py-0.5 bg-[var(--cy-well)] text-[var(--cy-muted)]">BASE</span>
                        ) : ev.deltaCost != null && ev.deltaPct != null ? (
                          <span className={cn(
                            'inline-flex items-center gap-0.5 px-1.5 py-0.5 font-mono text-[10.5px] font-bold tabular-nums',
                            ev.deltaCost < 0 ? 'bg-[var(--cy-ok-soft)] text-[var(--cy-ok)]' : 'bg-[var(--cy-well)] text-[var(--cy-fg-soft)]',
                          )}>
                            {ev.deltaCost < 0 ? <ArrowDownRight size={11} /> : <ArrowUpRight size={11} />}
                            {ev.deltaPct > 0 ? `+${ev.deltaPct.toFixed(1)}%` : `${ev.deltaPct.toFixed(1)}%`}
                          </span>
                        ) : null}
                      </div>
                      <div className="flex items-center justify-between font-mono text-[10.5px] text-[var(--cy-muted)] tabular-nums">
                        <span>{ev.boxes != null ? `${ev.boxes} 箱 · ${ev.purchaseM2?.toFixed(1)} m²` : '包装待核'}</span>
                        <span className="font-bold text-[var(--cy-fg-soft)]">{ev.effectiveUnitPrice != null ? `¥${ev.effectiveUnitPrice.toFixed(0)}/m²` : '待询价'}</span>
                      </div>
                      <div className="h-1.5 w-full bg-[var(--cy-well)] overflow-hidden">
                        <div
                          className={cn(
                            'h-full transition-all duration-300',
                            blockedByFire ? 'bg-[var(--cy-crimson)]' : isRec ? 'bg-[var(--cy-cyan)]' : ev.verdictTone === 'savings' ? 'bg-[var(--cy-ok)]' : 'bg-[var(--cy-titlebar)]',
                          )}
                          style={{ width: `${ev.costBarPct}%` }}
                        />
                      </div>
                    </div>

                    {/* 3-Column Spec Matrix */}
                    <div className="grid grid-cols-3 border-y border-[var(--cy-border)] py-2 font-mono">
                      <div className="pr-2 border-r border-[var(--cy-border)]">
                        <div className="text-[9px] text-[var(--cy-muted)] uppercase">THICK</div>
                        <div className="text-[11px] font-bold mt-0.5 truncate">{cleanThickness(ev.activeFormat.thickness)}</div>
                      </div>
                      <div className="px-2 border-r border-[var(--cy-border)]">
                        <div className="text-[9px] text-[var(--cy-muted)] uppercase">FIRE / SLIP</div>
                        <div className={cn('text-[11px] font-bold mt-0.5 truncate', blockedByFire && 'text-[var(--cy-crimson)]')}>
                          {ev.safety.fireClass}级 · {domain === 'floor' ? ev.activeFinish.slipGrade : 'N/A'}
                        </div>
                      </div>
                      <div className="pl-2">
                        <div className="text-[9px] text-[var(--cy-muted)] uppercase">DETAIL</div>
                        <div className="text-[11px] font-bold mt-0.5 truncate">{ev.detail.code}</div>
                      </div>
                    </div>

                    {/* Collapsible Tuning + Adopt Button */}
                    {presentationMode ? (
                      <p className="text-[11px] text-[var(--cy-muted)] leading-relaxed line-clamp-2 mt-auto">{ev.card.wearAndJoint}</p>
                    ) : (
                      <div className="no-print space-y-2 mt-auto" onClick={e => e.stopPropagation()}>
                        <button
                          type="button"
                          onClick={() => setEditingCardId(cur => (cur === ev.card.id ? null : ev.card.id))}
                          className="w-full flex items-center justify-between py-0.5 font-mono text-[10.5px] text-[var(--cy-muted)] hover:text-[var(--cy-fg)] cursor-pointer"
                        >
                          <span className="inline-flex items-center gap-1"><SlidersHorizontal size={10} />规格 / 表面 / 自填价</span>
                          <ChevronDown size={11} className={cn('transition-transform', editingCardId === ev.card.id && 'rotate-180')} />
                        </button>
                        {editingCardId === ev.card.id && (
                          <div className="bg-[var(--cy-panel)] border border-[var(--cy-border)] p-2 space-y-1.5 text-[10.5px] font-mono">
                            {formats.length > 1 && (
                              <div className="flex flex-wrap gap-1">
                                {formats.map(f => (
                                  <button key={f.id} type="button" onClick={() => updateCol(ev.card.id, { formatId: f.id })} className={cn('px-1.5 py-0.5 border cursor-pointer', ev.activeFormat.id === f.id ? 'bg-[var(--cy-titlebar)] text-[var(--cy-volt)] border-[var(--cy-titlebar)] font-bold' : 'bg-[var(--cy-elevated)] border-[var(--cy-border)]')}>
                                    {f.label}
                                  </button>
                                ))}
                              </div>
                            )}
                            <div className="flex flex-wrap gap-1">
                              {finishes.map(fin => (
                                <button key={fin.id} type="button" onClick={() => updateCol(ev.card.id, { finishId: fin.id })} className={cn('px-1.5 py-0.5 border cursor-pointer', ev.activeFinish.id === fin.id ? 'bg-[var(--cy-titlebar)] text-[var(--cy-cyan-bright)] border-[var(--cy-titlebar)] font-bold' : 'bg-[var(--cy-elevated)] border-[var(--cy-border)]')}>
                                  {fin.label}
                                </button>
                              ))}
                            </div>
                            <div className="flex items-center gap-1.5">
                              <span className="text-[var(--cy-muted)]">¥</span>
                              <input
                                value={choice.customPrice ?? ''}
                                placeholder={ev.effectiveUnitPrice != null ? String(ev.effectiveUnitPrice) : '自填'}
                                onChange={e => updateCol(ev.card.id, { tierId: e.target.value.trim() ? 'tier-custom' : undefined, customPrice: e.target.value })}
                                className="w-20 h-6 px-1.5 border border-[var(--cy-border-strong)] bg-[var(--cy-elevated)] text-right font-bold outline-none tabular-nums"
                              />
                              <span className="text-[var(--cy-muted)]">/m²</span>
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
                            'cy-cut-btn w-full h-8 font-mono text-[11.5px] font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer transition-all disabled:opacity-40',
                            blockedByFire
                              ? 'bg-[var(--cy-crimson)] text-white cy-caution'
                              : isRec
                                ? 'bg-[var(--cy-volt)] text-[var(--cy-volt-ink)] hover:brightness-95'
                                : 'bg-[var(--cy-titlebar)] text-[var(--cy-titlebar-fg)] hover:bg-[var(--cy-cyan)] hover:text-[#07111a]',
                          )}
                        >
                          {blockedByFire ? <><ShieldX size={13} />红线拦截</> : <><Check size={13} />采纳此方案</>}
                        </button>
                      </div>
                    )}
                  </article>
                </div>
              );
            })}
          </section>
        </div>

        {/* Right Compliance Telemetry Console */}
        <aside className="w-[308px] shrink-0 border-l border-[var(--cy-border-strong)] bg-[var(--cy-panel)] p-3.5 overflow-auto flex flex-col gap-3">
          <div className="flex items-start justify-between gap-2 pb-2 border-b border-[var(--cy-border)]">
            <div>
              <div className="font-mono text-[9.5px] tracking-[0.16em] text-[var(--cy-cyan)] uppercase font-bold">规范红线</div>
              <h3 className="font-display text-lg font-extrabold tracking-wide uppercase mt-0.5">安全核验矩阵</h3>
            </div>
            <span className={cn(
              'px-2 py-0.5 font-mono text-[10px] font-bold',
              complianceStats.blockedCount > 0 ? 'bg-[var(--cy-crimson)] text-white cy-caution' : 'bg-[var(--cy-titlebar)] text-[var(--cy-volt)]',
            )}>
              {complianceStats.blockedCount > 0 ? `拦截 ${complianceStats.blockedCount}` : `待核 ${complianceStats.needsReportCount}/${evaluated.length}`}
            </span>
          </div>

          <div className="p-3 bg-[var(--cy-titlebar)] text-[var(--cy-titlebar-fg)] border border-[var(--cy-cyan)]/30 flex items-end justify-between">
            <div>
              <div className="font-mono text-[9.5px] text-[var(--cy-titlebar-muted)] uppercase">
                {hudActive?.deltaPct != null && hudActive.deltaPct < 0 ? 'COST REDUCTION' : 'BUDGET RATIO'}
              </div>
              <div className="font-display text-3xl font-extrabold text-[var(--cy-volt)] tabular-nums leading-none mt-1">
                {hudActive?.deltaPct != null && hudActive.deltaPct < 0
                  ? `${Math.abs(hudActive.deltaPct).toFixed(1)}%`
                  : hudBudgetUtilPct != null ? `${hudBudgetUtilPct.toFixed(1)}%` : '0.0%'}
              </div>
            </div>
            <div className="flex items-center gap-2.5 font-mono text-[11px] tabular-nums">
              <span className="text-[var(--cy-volt)]">待核 {String(complianceStats.needsReportCount).padStart(2, '0')}</span>
              <span className={complianceStats.blockedCount > 0 ? 'text-[var(--cy-crimson)] font-bold' : 'text-white/50'}>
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
                    'px-2 py-1.5 border font-mono text-[10.5px] font-semibold truncate cursor-pointer transition-all last:odd:col-span-2',
                    scenarioId === sc.id
                      ? sc.minFireFloor === 'A'
                        ? 'bg-[var(--cy-crimson)] text-white border-[var(--cy-crimson)]'
                        : 'bg-[var(--cy-titlebar)] text-[var(--cy-volt)] border-[var(--cy-titlebar)]'
                      : 'bg-[var(--cy-elevated)] border-[var(--cy-border)] text-[var(--cy-fg-soft)] hover:border-[var(--cy-cyan)]',
                  )}
                >
                  {sc.shortLabel}
                </button>
              ))}
            </div>
          )}

          <div className="bg-[var(--cy-elevated)] border-l-2 border-[var(--cy-crimson)] px-2.5 py-2 font-mono text-[10.5px] space-y-0.5">
            <div className="flex flex-wrap gap-x-2.5 font-bold">
              <span>防火 ≥ {domain === 'floor' ? activeScenario.minFireFloor : activeScenario.minFireWall}级</span>
              {domain === 'floor' && <span>防滑 ≥ {activeScenario.minSlipFloor}</span>}
              {activeScenario.forbidMirrorGlare && <span className="text-[var(--cy-crimson)]">禁镜面反光</span>}
            </div>
            <div className="text-[9.5px] text-[var(--cy-muted)]">{activeScenario.fireCodeRef}</div>
          </div>

          <div className="border-y border-[var(--cy-border)] divide-y divide-[var(--cy-border)] text-xs">
            <div className="grid grid-cols-[minmax(0,1.5fr)_44px_44px_38px] gap-1 py-1.5 font-mono text-[9.5px] text-[var(--cy-muted)] uppercase">
              <span>编号 / 材料</span>
              <span>防火</span>
              <span>{domain === 'floor' ? '防滑' : '节点'}</span>
              <span className="text-right">状态</span>
            </div>
            {evaluated.map((ev, idx) => (
              <div
                key={ev.card.id}
                onClick={() => setFocusedColId(ev.card.id)}
                className={cn(
                  'grid grid-cols-[minmax(0,1.5fr)_44px_44px_38px] items-center gap-1 py-1.5 px-1 cursor-pointer transition-colors',
                  hudActive?.card.id === ev.card.id && 'bg-[var(--cy-cyan-soft)]',
                  ev.safety.summaryLevel === 'blocked' && 'bg-[var(--cy-crimson-soft)]',
                )}
              >
                <span className="truncate font-medium">
                  <em className="not-italic font-mono text-[10px] text-[var(--cy-muted)] mr-1">0{idx + 1}</em>
                  {ev.card.name}
                </span>
                <span className={cn('font-mono text-[11px]', ev.safety.fireStatus === 'hard_fail' && 'text-[var(--cy-crimson)] font-bold')}>
                  {ev.safety.fireStatus === 'hard_fail' ? '否决' : `${ev.safety.fireClass}级`}
                </span>
                <span className="font-mono text-[11px]">
                  {domain === 'floor' ? ev.activeFinish.slipGrade : ev.detail.code.replace('DT-', '')}
                </span>
                <span className="flex justify-end">
                  {ev.safety.summaryLevel === 'blocked' ? (
                    <ShieldX size={13} className="text-[var(--cy-crimson)]" />
                  ) : ev.safety.summaryLevel === 'caution_report' ? (
                    <ShieldAlert size={13} className="text-amber-500" />
                  ) : (
                    <ShieldCheck size={13} className="text-[var(--cy-ok)]" />
                  )}
                </span>
              </div>
            ))}
          </div>

          {hudActive && (
            <div className="bg-[var(--cy-elevated)] border border-[var(--cy-border)] p-2.5 space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <span className="font-bold truncate">{hudActive.detail.code} · {hudActive.detail.name}</span>
                <span className="font-mono text-[var(--cy-cyan)] font-bold shrink-0">¥{hudActive.detail.unitPrice}/m</span>
              </div>
              <div className="flex items-center justify-center py-1 bg-[var(--cy-panel)] border border-[var(--cy-border)]">
                <DetailDiagram svgKey={hudActive.detail.svgKey} />
              </div>
              <p className="text-[10.5px] text-[var(--cy-muted)] leading-snug">{hudActive.detail.constructionNote}</p>
            </div>
          )}

          <div className="mt-auto p-2.5 bg-[var(--cy-titlebar)] text-[var(--cy-titlebar-fg)] border-l-2 border-[var(--cy-volt)] text-[11px] leading-relaxed">
            <div className="font-mono text-[9.5px] font-bold tracking-widest uppercase text-[var(--cy-volt)] mb-1">
              AI 选材纪要
            </div>
            <p className="opacity-90">{aiSummary}</p>
          </div>
        </aside>
      </div>

      {/* Bottom Desktop Export Strip */}
      <footer className="h-11 shrink-0 px-4 bg-[var(--cy-console)] text-[var(--cy-console-fg)] border-t border-[var(--cy-cyan)]/30 flex items-center justify-between gap-4">
        <div className="flex items-center gap-6 min-w-0 font-mono text-xs tabular-nums">
          <div>
            <span className="block text-[9px] text-[var(--cy-console-muted)] uppercase">区域</span>
            <strong className="font-display text-base tracking-wide">{scopeLabel} · {activeAreaM2.toFixed(1)} m²</strong>
          </div>
          {baselineEval && (
            <div className="hidden sm:block border-l border-white/15 pl-4">
              <span className="block text-[9px] text-[var(--cy-console-muted)] uppercase">BASELINE</span>
              <strong className="font-display text-base">{baselineEval.totalCost != null ? formatMoneyFast(baselineEval.totalCost) : '待补'}</strong>
            </div>
          )}
          {hudActive && (
            <div className="border-l border-white/15 pl-4">
              <span className="block text-[9px] text-[var(--cy-cyan-bright)] uppercase">ACTIVE · {hudActive.card.name}</span>
              <div className="flex items-center gap-2">
                <strong className="font-display text-lg text-[var(--cy-volt)] leading-none">
                  {hudActive.totalCost != null ? formatMoneyFast(hudActive.totalCost) : '待补'}
                </strong>
                {hudActive.deltaCost != null && hudActive.deltaPct != null && hudActive.card.id !== baselineEval?.card.id && (
                  <span className="text-[10.5px] px-1.5 py-0.2 bg-white/10 text-[var(--cy-cyan-bright)]">
                    {hudActive.deltaCost < 0 ? '省 ' : '增 '}{formatMoneyFast(Math.abs(hudActive.deltaCost))} ({hudActive.deltaPct.toFixed(1)}%)
                  </span>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="no-print flex items-center gap-2 shrink-0">
          <span className="hidden xl:inline font-mono text-[10px] text-[var(--cy-console-muted)]">AUR-SPEC · v{studyRevision} · CNY</span>
          <button type="button" onClick={() => window.print()} className="h-7 px-2.5 border border-white/20 bg-white/10 hover:bg-white/20 font-mono text-[11px] inline-flex items-center gap-1 cursor-pointer">
            <Printer size={11} />PDF
          </button>
          <button type="button" onClick={exportEvidenceHtml} className="cy-cut-btn h-7 px-3 bg-[var(--cy-volt)] text-[var(--cy-volt-ink)] font-mono text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer">
            <FileCode2 size={11} />导出证据 HTML
          </button>
        </div>
      </footer>
    </div>
  );
}
