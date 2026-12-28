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
import { getStudioThemeDef, type StudioThemeId } from '@/studioThemes';
import { StudioBadge, StudioButton, StudioPopover, StudioPopoverContent, StudioPopoverTrigger } from '@/components/ui/primitives';
import { cn } from '@/lib/utils';

const ArchitecturalAxon3D = lazy(() => import('@/ArchitecturalAxon3D'));
const MaterialSwatch3D = lazy(() => import('@/MaterialSwatch3D'));

export interface CompareStudioProps {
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
  studioTheme: StudioThemeId;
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
      { id: 'tier-custom', label: '自填', unitPrice: null, basisNote: '手动录入价', custom: true },
    ];
  }
  return [
    { id: 'tier-std', label: '参考价', unitPrice: scaled, basisNote: card.priceBasis },
    { id: 'tier-bulk', label: '集采 -8%', unitPrice: roundMoney(scaled * 0.92), basisNote: '大宗集采预估' },
    { id: 'tier-custom', label: '自填', unitPrice: scaled, basisNote: '手动录入价', custom: true },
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

function escapeHtml(raw: string): string {
  return raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function cleanThickness(raw: string): string {
  return (raw || '常规').replace(/（.*?）|\(.*?\)/g, '').trim() || '常规';
}

export default function CompareStudio({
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
  studioTheme,
  studyFloorCards,
  customPoolCards,
  isConfirmedStudy,
  onAdoptFloor,
  onAdoptWall,
  onOpenDiscover,
  onBackToPlan,
}: CompareStudioProps) {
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
  const themeDef = getStudioThemeDef(studioTheme);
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

  // Automatically surface newly imported custom materials into comparison if room (< 4)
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
        slipGrade: activeFinish.slipGrade,
        slipEvidence: card.slipEvidence === 'verified_report' && activeFinish.id === finishes[0].id
          ? 'verified_report'
          : activeFinish.slipGrade === 'unknown' ? 'unknown' : 'category_baseline',
        isMirrorGloss: activeFinish.isMirrorGloss,
      });

      return {
        card, activeFormat, activeFinish, activeTier, effectiveUnitPrice,
        effectivePackSizeM2: pack, boxes, purchaseM2, totalCost, safety,
        detail: getDetailAssembly(card.recommendedDetailId),
      };
    });

    const baselineCost = raw[0]?.totalCost ?? null;
    const maxCost = Math.max(1, ...raw.map(r => r.totalCost ?? 0));
    const eligibleSavings = raw.slice(1).filter(r => r.safety.canRecommend && r.totalCost != null && baselineCost != null && r.totalCost < baselineCost);
    const recommendedAlt = eligibleSavings.length
      ? eligibleSavings.reduce((min, cur) => (cur.totalCost! < min.totalCost! ? cur : min), eligibleSavings[0])
      : null;

    return raw.map((item, idx) => {
      const deltaCost = idx > 0 && item.totalCost != null && baselineCost != null ? roundMoney(item.totalCost - baselineCost) : null;
      const deltaPct = deltaCost != null && baselineCost && baselineCost > 0 ? (deltaCost / baselineCost) * 100 : null;
      let verdictLabel = '基准';
      let verdictTone: EvaluatedCard['verdictTone'] = 'baseline';
      if (item.safety.fireStatus === 'hard_fail') {
        verdictLabel = '防火否决';
        verdictTone = 'veto';
      } else if (idx > 0) {
        if (item.totalCost == null) { verdictLabel = '待补价'; verdictTone = 'pending'; }
        else if (recommendedAlt && item.card.id === recommendedAlt.card.id) { verdictLabel = '推荐平替'; verdictTone = 'recommended'; }
        else if (deltaCost != null && deltaCost < 0) { verdictLabel = '降本可选'; verdictTone = 'savings'; }
        else { verdictLabel = '品质升级'; verdictTone = 'upgrade'; }
      }
      return {
        ...item,
        deltaCost,
        deltaPct,
        costBarPct: item.totalCost != null ? Math.max(12, Math.round((item.totalCost / maxCost) * 100)) : 0,
        verdictLabel,
        verdictTone,
      };
    });
  }, [activeCards, colChoices, globalTier, activeAreaM2, scenarioId]);

  const hudBaseline = evaluated[0] ?? null;
  const hudActive = evaluated.find(e => e.card.id === focusedColId)
    ?? evaluated.find(e => e.verdictTone === 'recommended')
    ?? evaluated[1]
    ?? evaluated[0]
    ?? null;

  const complianceStats = useMemo(() => {
    const blockedCount = evaluated.filter(e => e.safety.summaryLevel === 'blocked').length;
    const needsReportCount = evaluated.filter(e => e.safety.summaryLevel === 'caution_report').length;
    const status = blockedCount > 0 ? 'alert' : needsReportCount > 0 ? 'caution' : 'clear';
    const badgeLabel = blockedCount > 0 ? `拦截 ${blockedCount}` : needsReportCount > 0 ? `待核 ${needsReportCount}/${evaluated.length}` : '全部合规';
    return { blockedCount, needsReportCount, status, badgeLabel };
  }, [evaluated]);

  const aiConclusion = useMemo(() => {
    const rec = evaluated.find(e => e.verdictTone === 'recommended');
    if (rec && rec.deltaCost != null && rec.deltaPct != null) {
      return `推荐「${rec.card.name}」（${rec.activeFormat.label} · ${rec.activeFinish.label}）：实买 ${rec.boxes ?? '—'} 箱，较基准节省 ${formatMoneyFast(Math.abs(rec.deltaCost))}（${rec.deltaPct.toFixed(1)}%）；大货前请核验 GB 8624 防火与防滑报告。`;
    }
    if (complianceStats.blockedCount > 0) {
      return `当前空间场景（${activeScenario.shortLabel}）已触发 ${complianceStats.blockedCount} 项强制防火红线拦截，请切换满足 ${activeScenario.minFireFloor} 级标准的替代方案。`;
    }
    return `共横向对比 ${evaluated.length} 款${domain === 'floor' ? '地面' : '墙面'}方案（${scopeLabel} ${activeAreaM2.toFixed(1)} m²），可点击任意方案卡片调整规格、表面工艺或自填单价。`;
  }, [evaluated, complianceStats.blockedCount, activeScenario, domain, scopeLabel, activeAreaM2]);

  const hudBudgetUtilPct = budget != null && budget > 0 && hudActive?.totalCost != null
    ? Math.min(100, (hudActive.totalCost / budget) * 100)
    : null;
  const hudBudgetGap = budget != null && hudActive?.totalCost != null
    ? roundMoney(budget - hudActive.totalCost)
    : null;

  const availableToAdd = allPool.filter(c => !selectedIds.includes(c.id));
  const defaultFloorPreview = studyFloorCards[0];
  const spatialFloorColor = domain === 'floor' ? (hudActive?.activeFinish.color ?? '#8E9094') : (defaultFloorPreview?.color ?? '#8E9094');
  const spatialFloorGrain = domain === 'floor' ? (hudActive?.activeFinish.grain ?? 'matte') : 'matte';
  const spatialFloorFormat = domain === 'floor' ? (hudActive?.activeFormat.label ?? '600×600') : (defaultFloorPreview?.spec || '600×600');
  const spatialFloorImage = domain === 'floor' ? hudActive?.card.imageUrl : defaultFloorPreview?.imageUrl;
  const spatialWallColor = domain === 'wall' ? (hudActive?.activeFinish.color ?? activeWallColor) : activeWallColor;
  const spatialWallCat = domain === 'wall'
    ? (hudActive?.card.materialType.includes('木') ? 'wood' : hudActive?.card.materialType.includes('砖') ? 'tile' : 'paint')
    : activeWallCategory;

  const exportEvidenceHtml = () => {
    const cols = evaluated.map((ev, i) => `
      <div class="col col-${ev.verdictTone}">
        <div class="top"><span>0${i + 1}</span><b>${escapeHtml(ev.verdictLabel)}</b></div>
        <div class="sw" style="background:${escapeHtml(ev.activeFinish.color)}"><span>${escapeHtml(ev.activeFormat.label)} · ${escapeHtml(cleanThickness(ev.activeFormat.thickness))}</span></div>
        <div class="name">${escapeHtml(ev.card.name)}</div>
        <div class="sub">${escapeHtml(ev.card.brand)} · ${escapeHtml(ev.activeFinish.label)}</div>
        <div class="price-row">
          <span class="price">${ev.totalCost != null ? escapeHtml(formatMoneyFast(ev.totalCost)) : '待补价'}</span>
          ${i === 0 ? '<span class="delta">基准</span>' : ev.deltaPct != null ? `<span class="delta ${ev.deltaCost != null && ev.deltaCost < 0 ? 'save' : ''}">${ev.deltaPct > 0 ? `+${ev.deltaPct.toFixed(1)}%` : `${ev.deltaPct.toFixed(1)}%`}</span>` : ''}
        </div>
        <div class="meta">${ev.boxes != null ? `${ev.boxes} 箱 · 实买 ${ev.purchaseM2?.toFixed(1)}m²` : '包装待核'} · ${ev.effectiveUnitPrice != null ? `¥${ev.effectiveUnitPrice}/m²` : '待补价'}</div>
        <div class="spec-grid">
          <div><small>厚度</small><b>${escapeHtml(cleanThickness(ev.activeFormat.thickness))}</b></div>
          <div><small>防火 / 防滑</small><b>${escapeHtml(ev.safety.fireClass)}级 · ${escapeHtml(ev.activeFinish.slipGrade)}</b></div>
          <div><small>收口</small><b>${escapeHtml(ev.detail.code)}</b></div>
        </div>
        <div class="note">${escapeHtml(ev.card.wearAndJoint)}</div>
      </div>`).join('');

    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(studyName)} · 材研证据汇报</title>
<style>@page{size:A4 landscape;margin:11mm}*{box-sizing:border-box}body{margin:0;padding:28px 38px;background:#F6F5F0;color:#14171C;font:12.5px/1.55 "Inter","PingFang SC","Microsoft YaHei UI",sans-serif}.head{display:flex;justify-content:space-between;align-items:flex-end;border-bottom:1.5px solid #14171C;padding-bottom:12px;margin-bottom:20px}.head h1{margin:0;font-size:20px}.head small{display:block;color:#666E78;margin-top:3px}.grid{display:grid;grid-template-columns:repeat(${evaluated.length},minmax(0,1fr));gap:18px}.col{background:#fff;border:1px solid rgba(20,23,28,.14);border-top:2.5px solid #14171C;padding:15px;display:flex;flex-direction:column;gap:8px}.col-recommended{border-top-color:#C95D2B}.col-veto{border-top-color:#B43228}.top{display:flex;justify-content:space-between;font-family:monospace;font-size:11px;font-weight:700;border-bottom:1px solid rgba(20,23,28,.08);padding-bottom:6px}.sw{height:84px;border-radius:4px;position:relative}.sw span{position:absolute;left:8px;bottom:6px;background:rgba(255,255,255,.92);padding:2px 6px;font-family:monospace;font-size:10px;font-weight:700}.name{font-size:15px;font-weight:700}.sub{font-size:11px;color:#666E78}.price-row{display:flex;justify-content:space-between;align-items:baseline;border-top:1px solid rgba(20,23,28,.16);padding-top:8px}.price{font-size:22px;font-weight:300;font-variant-numeric:tabular-nums}.delta{font-family:monospace;font-size:11px;font-weight:600}.delta.save{color:#1B6E46}.meta{font-family:monospace;font-size:10.5px;color:#5E6670}.spec-grid{display:grid;grid-template-columns:repeat(3,1fr);border-top:1px solid rgba(20,23,28,.12);border-bottom:1px solid rgba(20,23,28,.12);padding:6px 0;gap:6px}.spec-grid small{display:block;font-size:9px;color:#666E78}.spec-grid b{font-family:monospace;font-size:10.5px}.note{font-size:11px;color:#4E5660;margin-top:auto}.verdict{margin-top:18px;padding:10px 14px;border-left:3px solid #C95D2B;background:#fff;font-weight:600}</style></head>
<body><div class="head"><div><h1>${escapeHtml(studyName)} (v${studyRevision})</h1><small>${escapeHtml(scopeLabel)} · ${activeAreaM2.toFixed(2)} m² · ${escapeHtml(activeScenario.label)} (${escapeHtml(activeScenario.fireCodeRef)})</small></div><div style="font-family:monospace;font-size:11px;color:#666E78">AURORA // 材研证据汇报 · ${new Date().toLocaleDateString('zh-CN')}</div></div><div class="grid">${cols}</div><div class="verdict">${escapeHtml(aiConclusion)}</div></body></html>`;
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = `材研-横向对比汇报-${domain === 'floor' ? '地面' : '墙面'}-v${studyRevision}.html`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(href), 5000);
  };

  const plan2DPoints = useMemo(() => {
    const CX = 110, CY = 92, S = 115;
    return pts.map(p => `${(CX + p.x * S).toFixed(1)},${(CY + p.y * S).toFixed(1)}`).join(' ');
  }, [pts]);

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden" data-testid="compare-evidence-sheet">
      {/* Sub-Toolbar (or Clean Presentation Banner — ZERO overlap!) */}
      {presentationMode ? (
        <div className="no-print shrink-0 flex items-center justify-between px-5 py-2 border-b border-border bg-card">
          <div className="flex items-center gap-2.5 text-xs">
            <span className="font-mono font-semibold tracking-wider text-[var(--studio-signal-strong)]">AURORA // 证据汇报视图</span>
            <span className="text-muted-foreground">·</span>
            <span className="font-medium">{studyName} · {scopeLabel} ({activeAreaM2.toFixed(1)} m²)</span>
          </div>
          <div className="flex items-center gap-2">
            <StudioButton tone="surface" density="xs" onClick={() => window.print()}><Printer size={12} />导出 PDF</StudioButton>
            <StudioButton tone="surface" density="xs" onClick={exportEvidenceHtml}><FileCode2 size={12} />导出 HTML</StudioButton>
            <StudioButton tone="signal" density="xs" onClick={() => setPresentationMode(false)}><X size={12} />退出汇报</StudioButton>
          </div>
        </div>
      ) : (
        <div className="no-print shrink-0 flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-border studio-glass">
          <div className="flex flex-wrap items-center gap-2">
            {/* Domain switcher */}
            <div className="inline-flex rounded-[var(--studio-radius-ctrl)] bg-secondary p-0.5 border border-border">
              <button
                type="button"
                onClick={() => switchDomain('floor')}
                className={cn(
                  'inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded-[calc(var(--studio-radius-ctrl)-2px)] cursor-pointer transition-all',
                  domain === 'floor' ? 'bg-primary text-primary-foreground font-semibold' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <Layers size={12} />地面
              </button>
              <button
                type="button"
                onClick={() => switchDomain('wall')}
                className={cn(
                  'inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded-[calc(var(--studio-radius-ctrl)-2px)] cursor-pointer transition-all',
                  domain === 'wall' ? 'bg-accent text-accent-foreground font-semibold' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <PaintBucket size={12} />墙面
              </button>
            </div>

            {/* Scope switcher */}
            <div className="inline-flex rounded-[var(--studio-radius-ctrl)] bg-secondary p-0.5 border border-border">
              <button
                type="button"
                onClick={() => setScope('zone')}
                className={cn(
                  'px-2.5 py-1 text-xs rounded-[calc(var(--studio-radius-ctrl)-2px)] cursor-pointer tabular-nums transition-all',
                  scope === 'zone' ? 'bg-card text-foreground font-semibold shadow-xs' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {zoneName.split(' · ')[0]} · {(domain === 'floor' ? zoneFloorAreaM2 : zoneWallAreaM2).toFixed(1)}m²
              </button>
              <button
                type="button"
                onClick={() => setScope('total')}
                className={cn(
                  'px-2.5 py-1 text-xs rounded-[calc(var(--studio-radius-ctrl)-2px)] cursor-pointer tabular-nums transition-all',
                  scope === 'total' ? 'bg-card text-foreground font-semibold shadow-xs' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                全空间 · {(domain === 'floor' ? totalFloorAreaM2 : totalWallAreaM2).toFixed(1)}m²
              </button>
            </div>

            {/* Price tier switcher */}
            <div className="inline-flex rounded-[var(--studio-radius-ctrl)] bg-secondary p-0.5 border border-border">
              <button
                type="button"
                onClick={() => setGlobalTier('tier-std')}
                className={cn(
                  'px-2.5 py-1 text-xs rounded-[calc(var(--studio-radius-ctrl)-2px)] cursor-pointer transition-all',
                  globalTier === 'tier-std' ? 'bg-card text-foreground font-semibold shadow-xs' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                参考价
              </button>
              <button
                type="button"
                onClick={() => setGlobalTier('tier-bulk')}
                className={cn(
                  'px-2.5 py-1 text-xs rounded-[calc(var(--studio-radius-ctrl)-2px)] cursor-pointer transition-all',
                  globalTier === 'tier-bulk' ? 'bg-[var(--studio-save-soft)] text-[var(--studio-save)] font-semibold' : 'text-muted-foreground hover:text-foreground',
                )}
              >
                集采 -8%
              </button>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {domain === 'floor' && (
              <StudioButton tone={show3DSwatch ? 'primary' : 'surface'} density="sm" onClick={() => setShow3DSwatch(v => !v)}>
                <Box size={12} />{show3DSwatch ? '2D 小样' : '3D 小样'}
              </StudioButton>
            )}

            <StudioPopover>
              <StudioPopoverTrigger asChild>
                <StudioButton tone="surface" density="sm" disabled={selectedIds.length >= 4 || !availableToAdd.length}>
                  <Plus size={12} />加选 ({selectedIds.length}/4)
                </StudioButton>
              </StudioPopoverTrigger>
              <StudioPopoverContent className="w-80 max-h-96 overflow-auto p-2 space-y-1">
                <div className="flex items-center justify-between px-2 py-1 text-[11px] font-semibold text-muted-foreground">
                  <span>从项目 / 公开目录添加（最多 4 款）</span>
                  {onOpenDiscover && (
                    <button type="button" onClick={onOpenDiscover} className="text-[var(--studio-signal-strong)] hover:underline cursor-pointer">
                      + AI 搜材
                    </button>
                  )}
                </div>
                {availableToAdd.slice(0, 14).map(c => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => {
                      setSelectedIds(prev => (prev.length < 4 && !prev.includes(c.id) ? [...prev, c.id] : prev));
                      setFocusedColId(c.id);
                    }}
                    className="w-full flex items-center gap-2.5 p-2 rounded-[var(--studio-radius-ctrl)] hover:bg-secondary text-left cursor-pointer transition-colors"
                  >
                    <span className="w-7 h-7 rounded border border-black/10 shrink-0 overflow-hidden" style={{ background: c.color }}>
                      {c.imageUrl && <img src={c.imageUrl} alt={c.name} className="w-full h-full object-cover" />}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-medium truncate">{c.name}</div>
                      <div className="text-[10.5px] text-muted-foreground truncate">{c.brand} · {c.unitPrice != null ? `¥${c.unitPrice}/m²` : c.priceRangeNote || '待补价'}</div>
                    </div>
                    <StudioBadge kind={c.sourceKind === 'official_catalog' ? 'web' : 'neutral'}>
                      {c.sourceKind === 'official_catalog' ? '公开' : c.sourceKind === 'wall_library' ? '墙面' : '项目'}
                    </StudioBadge>
                  </button>
                ))}
              </StudioPopoverContent>
            </StudioPopover>

            <StudioButton tone="primary" density="sm" onClick={() => setPresentationMode(true)}>
              <MonitorPlay size={12} />汇报模式
            </StudioButton>
          </div>
        </div>
      )}

      {/* Main 2-Column Content: Left Hero 3D GTAO + Aligned Swiss Matrix | Right Schedule Rail */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        <div className="flex-1 min-w-0 overflow-auto p-4 md:p-5 space-y-4">
          {/* 1. HERO BAND: RHINO ARCTIC × GTAO 3D CUTAWAY + 2D PLAN SCHEMATIC */}
          <section className="studio-surface overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b border-border bg-[var(--studio-card-subtle)]">
              <div className="flex items-center gap-2.5">
                <span className="w-1 h-3.5 bg-[var(--studio-signal)]" />
                <span className="font-display text-base font-extrabold tracking-wide uppercase">
                  {zoneName.split(' · ')[0]} // 3D GTAO 剖切光学台
                </span>
                <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                  {activeAreaM2.toFixed(1)} m² · H {wallHeightM.toFixed(2)} m · {hudActive?.card.name}
                </span>
              </div>
              <div className="flex items-center gap-2 no-print">
                <div className="inline-flex rounded-[var(--studio-radius-ctrl)] bg-secondary p-0.5 border border-border text-[11px]">
                  <button
                    type="button"
                    onClick={() => setSpatialMode('split')}
                    className={cn('px-2 py-0.5 rounded-[calc(var(--studio-radius-ctrl)-2px)] cursor-pointer', spatialMode === 'split' ? 'bg-card text-foreground font-semibold shadow-xs' : 'text-muted-foreground')}
                  >
                    平面 + 轴测
                  </button>
                  <button
                    type="button"
                    onClick={() => setSpatialMode('3d')}
                    className={cn('px-2 py-0.5 rounded-[calc(var(--studio-radius-ctrl)-2px)] cursor-pointer', spatialMode === '3d' ? 'bg-card text-foreground font-semibold shadow-xs' : 'text-muted-foreground')}
                  >
                    全宽 3D
                  </button>
                </div>
                <label className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[var(--studio-radius-ctrl)] bg-secondary border border-border text-[11px] text-muted-foreground">
                  <RotateCw size={11} />
                  <input
                    type="range"
                    min={0}
                    max={359}
                    value={yawDeg}
                    aria-label="旋转 3D 空间视角"
                    onChange={e => setYawDeg(Number(e.target.value))}
                    className="w-20 accent-[var(--studio-signal)] cursor-ew-resize"
                  />
                  <span className="font-mono tabular-nums w-7 text-right text-foreground">{yawDeg}°</span>
                </label>
              </div>
            </div>

            <div className={cn('grid gap-3 p-3', spatialMode === 'split' ? 'grid-cols-1 md:grid-cols-12' : 'grid-cols-1')}>
              {spatialMode === 'split' && (
                <div className="md:col-span-4 rounded-[var(--studio-radius-ctrl)] border border-border bg-[var(--studio-card-subtle)] p-3 flex flex-col justify-between">
                  <div className="flex items-center justify-between font-mono text-[10px] text-muted-foreground uppercase tracking-wider">
                    <span>PLAN // 铺装平面示意</span>
                    <span>{spatialFloorFormat}</span>
                  </div>
                  <svg viewBox="0 0 220 184" className="w-full h-[215px]">
                    <polygon
                      points={plan2DPoints}
                      fill={spatialFloorColor}
                      fillOpacity="0.82"
                      stroke="var(--la-draw-ink)"
                      strokeWidth="1.2"
                    />
                    <rect x="74" y="76" width="72" height="28" rx="3" fill="var(--la-draw-paper)" fillOpacity="0.92" stroke="var(--la-draw-axis)" strokeWidth="0.8" />
                    <text x="110" y="90" textAnchor="middle" fill="var(--la-draw-ink)" fontSize="10" fontWeight="600" fontFamily="monospace">
                      {activeAreaM2.toFixed(1)} m²
                    </text>
                    <text x="110" y="100" textAnchor="middle" fill="var(--la-draw-muted)" fontSize="7.5" fontFamily="monospace">
                      FFL ±0.000
                    </text>
                  </svg>
                  <div className="flex items-center justify-between text-[10.5px] text-muted-foreground border-t border-border pt-2">
                    <span className="truncate">地：{hudActive?.card.name}</span>
                    <span className="font-mono shrink-0">{hudActive?.detail.code}</span>
                  </div>
                </div>
              )}

              <div className={cn('studio-laser-stage relative rounded-[var(--studio-radius-ctrl)] border border-border overflow-hidden h-[274px]', spatialMode === 'split' ? 'md:col-span-8' : 'col-span-1')}>
                <div className="tech-scanline" aria-hidden="true" />
                <Suspense fallback={<div className="grid h-full place-items-center text-xs text-muted-foreground font-mono">初始化 GTAO 白模光影…</div>}>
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
                    uiPalette={themeDef.axonPalette}
                  />
                </Suspense>
                {/* Floating architectural telemetry pill */}
                {hudActive && (
                  <div className="pointer-events-none absolute right-3 bottom-3 studio-float px-3 py-1.5 flex items-center gap-2.5 text-xs">
                    <span className="w-2.5 h-2.5 rounded-full bg-[var(--studio-signal)]" />
                    <div>
                      <div className="text-[10.5px] text-muted-foreground leading-tight">{hudActive.card.name} · {hudActive.activeFormat.label}</div>
                      <div className="font-mono text-sm font-semibold tabular-nums leading-tight mt-0.5">
                        {hudActive.totalCost != null ? formatMoneyFast(hudActive.totalCost) : '待补价'}
                        {hudActive.deltaPct != null && (
                          <span className={cn('ml-1.5 text-[11px]', hudActive.deltaCost != null && hudActive.deltaCost < 0 ? 'text-[var(--studio-save)]' : 'text-muted-foreground')}>
                            {hudActive.deltaPct > 0 ? `+${hudActive.deltaPct.toFixed(1)}%` : `${hudActive.deltaPct.toFixed(1)}%`}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                )}
                <div className="pointer-events-none absolute right-3 top-2.5 rounded-full px-2.5 py-0.5 text-[10px] font-mono bg-card/85 border border-border text-muted-foreground backdrop-blur-md">
                  {hudActive?.detail.code} · 拖动画布 360° 旋转
                </div>
              </div>
            </div>
          </section>

          {/* 2. STRICT ROW-ALIGNED SWISS-GRID MATERIAL COMPARISON MATRIX */}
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
                    'studio-surface p-4 flex flex-col gap-3 transition-all cursor-pointer relative overflow-hidden',
                    isRec && 'border-[var(--studio-signal)] ring-1 ring-[var(--studio-signal)]/30',
                    isFocused && !isRec && 'border-[var(--studio-border-strong)]',
                    blockedByFire && 'border-[var(--studio-veto)]/60 bg-[var(--studio-veto-soft)]/30',
                  )}
                >
                  {/* Top Swiss / Techwear Plate Header */}
                  <div className="flex items-center justify-between gap-2 pb-2 border-b border-border">
                    <div className="flex items-center gap-2">
                      <span className="font-display text-lg font-extrabold leading-none text-muted-foreground tabular-nums">0{idx + 1}</span>
                      <StudioBadge
                        kind={
                          ev.verdictTone === 'recommended' ? 'signal'
                            : ev.verdictTone === 'baseline' ? 'primary'
                              : ev.verdictTone === 'savings' ? 'save'
                                : ev.verdictTone === 'veto' ? 'veto'
                                  : 'neutral'
                        }
                      >
                        {ev.verdictLabel}{isRec ? ' ★' : ''}
                      </StudioBadge>
                    </div>
                    {!presentationMode && (
                      <div className="flex items-center gap-1 no-print" onClick={e => e.stopPropagation()}>
                        {idx > 0 && (
                          <StudioButton
                            tone="ghost"
                            density="xs"
                            onClick={() => setSelectedIds(prev => [ev.card.id, ...prev.filter(x => x !== ev.card.id)])}
                          >
                            设为基准
                          </StudioButton>
                        )}
                        {evaluated.length > 2 && (
                          <StudioButton
                            tone="ghost"
                            density="square"
                            className="h-6 w-6"
                            aria-label={`移除 ${ev.card.name}`}
                            onClick={() => setSelectedIds(prev => prev.filter(x => x !== ev.card.id))}
                          >
                            <X size={12} />
                          </StudioButton>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Material Swatch Window */}
                  <div className="relative rounded-[var(--studio-radius-ctrl)] overflow-hidden border border-border bg-secondary aspect-[16/9]">
                    {show3DSwatch && ev.card.imageUrl && !presentationMode ? (
                      <Suspense fallback={<div className="w-full h-full" style={{ background: ev.activeFinish.color }} />}>
                        <MaterialSwatch3D imageUrl={ev.card.imageUrl} name={ev.card.name} color={ev.activeFinish.color} />
                      </Suspense>
                    ) : (
                      <div className="relative w-full h-full" style={{ background: ev.activeFinish.color }}>
                        {ev.card.imageUrl && ev.activeFinish.id === finishes[0].id && (
                          <img src={ev.card.imageUrl} alt={ev.card.name} className="absolute inset-0 w-full h-full object-cover" />
                        )}
                        {/* Subtle architectural tile joint overlay */}
                        <svg className="absolute inset-0 w-full h-full pointer-events-none" viewBox="0 0 200 112" preserveAspectRatio="none">
                          <line x1="66.6" y1="0" x2="66.6" y2="112" stroke="rgba(20,22,26,0.22)" strokeWidth="0.7" />
                          <line x1="133.3" y1="0" x2="133.3" y2="112" stroke="rgba(20,22,26,0.22)" strokeWidth="0.7" />
                          <line x1="0" y1="56" x2="200" y2="56" stroke="rgba(20,22,26,0.22)" strokeWidth="0.7" />
                        </svg>
                        <span className="absolute left-2 bottom-2 px-2 py-0.5 rounded text-[10px] font-mono font-semibold bg-white/90 text-[#14171c] shadow-xs">
                          {ev.activeFormat.label} · {ev.activeFinish.label}
                        </span>
                        {blockedByFire && (
                          <div className="absolute inset-0 bg-[var(--studio-veto)]/75 text-white grid place-items-center text-xs font-bold tracking-wider">
                            FIRE VETO // 防火禁选
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Identity + Source Link */}
                  <div>
                    <div className="flex items-baseline justify-between gap-2">
                      <h3 className="text-[15px] font-semibold tracking-tight truncate">{ev.card.name}</h3>
                      {ev.card.sources[0]?.url && (
                        <a
                          href={ev.card.sources[0].url}
                          target="_blank"
                          rel="noreferrer"
                          onClick={e => e.stopPropagation()}
                          className="inline-flex items-center gap-0.5 font-mono text-[10.5px] text-muted-foreground hover:text-foreground shrink-0"
                        >
                          来源 <ExternalLink size={10} />
                        </a>
                      )}
                    </div>
                    <p className="text-[11.5px] text-muted-foreground truncate mt-0.5">
                      {ev.card.brand} · {ev.card.sku}
                    </p>
                  </div>

                  {/* Hero Real Purchase Cost Block */}
                  <div className="pt-2.5 border-t border-border space-y-1.5">
                    <div className="flex items-baseline justify-between gap-2">
                      <strong
                        className={cn(
                          'studio-hero-num font-display text-[28px] font-extrabold tracking-tight tabular-nums leading-none',
                          isRec ? 'text-[var(--studio-signal-strong)]' : 'text-foreground',
                        )}
                        data-testid={`compare-col-total-${idx}`}
                      >
                        {ev.totalCost != null ? formatMoneyFast(ev.totalCost) : '待补价'}
                      </strong>
                      {idx === 0 ? (
                        <StudioBadge kind="neutral">基准</StudioBadge>
                      ) : ev.deltaCost != null && ev.deltaPct != null ? (
                        <StudioBadge kind={ev.deltaCost < 0 ? 'save' : 'neutral'} className="font-mono tabular-nums">
                          {ev.deltaCost < 0 ? <ArrowDownRight size={11} /> : <ArrowUpRight size={11} />}
                          {ev.deltaPct > 0 ? `+${ev.deltaPct.toFixed(1)}%` : `${ev.deltaPct.toFixed(1)}%`}
                        </StudioBadge>
                      ) : null}
                    </div>
                    <div className="flex items-center justify-between font-mono text-[11px] text-muted-foreground tabular-nums">
                      <span>{ev.boxes != null ? `${ev.boxes} 箱 · ${ev.purchaseM2?.toFixed(1)} m²` : '包装待核'}</span>
                      <span>{ev.effectiveUnitPrice != null ? `¥${ev.effectiveUnitPrice.toFixed(0)}/m²` : '待询价'}</span>
                    </div>
                    <div className="h-1.5 w-full rounded-full bg-secondary overflow-hidden">
                      <div
                        className={cn(
                          'h-full rounded-full transition-all duration-300',
                          blockedByFire ? 'bg-[var(--studio-veto)]' : isRec || ev.verdictTone === 'savings' ? 'bg-[var(--studio-save)]' : 'bg-primary',
                        )}
                        style={{ width: `${ev.costBarPct}%` }}
                      />
                    </div>
                  </div>

                  {/* 3-Column Swiss Physical Spec Strip (Always Visible in Edit & Presentation Mode) */}
                  <div className="grid grid-cols-3 border-y border-border py-2 font-mono">
                    <div className="pr-2 border-r border-border">
                      <div className="text-[9.5px] text-muted-foreground">厚度</div>
                      <div className="text-[11px] font-semibold mt-0.5 truncate">{cleanThickness(ev.activeFormat.thickness)}</div>
                    </div>
                    <div className="px-2 border-r border-border">
                      <div className="text-[9.5px] text-muted-foreground">防火 / {domain === 'floor' ? '防滑' : '材质'}</div>
                      <div className={cn('text-[11px] font-semibold mt-0.5 truncate', blockedByFire && 'text-[var(--studio-veto)]')}>
                        {ev.safety.fireClass === 'unknown' ? '待核' : `${ev.safety.fireClass}级`} · {domain === 'floor' ? ev.activeFinish.slipGrade : ev.card.materialType.slice(0, 3)}
                      </div>
                    </div>
                    <div className="pl-2">
                      <div className="text-[9.5px] text-muted-foreground">收口做法</div>
                      <div className="text-[11px] font-semibold mt-0.5 truncate">{ev.detail.code}</div>
                    </div>
                  </div>

                  {/* Judgment Note in Presentation Mode, or Collapsible Editor in Edit Mode */}
                  {presentationMode ? (
                    <p className="text-[11.5px] text-muted-foreground leading-relaxed line-clamp-2 mt-auto">
                      {ev.card.wearAndJoint}
                    </p>
                  ) : (
                    <div className="no-print space-y-2 mt-auto" onClick={e => e.stopPropagation()}>
                      <button
                        type="button"
                        data-testid={`spec-edit-toggle-${idx}`}
                        onClick={() => setEditingCardId(cur => (cur === ev.card.id ? null : ev.card.id))}
                        className="w-full flex items-center justify-between py-1 text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
                      >
                        <span className="inline-flex items-center gap-1"><SlidersHorizontal size={11} />规格 / 表面 / 手动录入价</span>
                        <ChevronDown size={12} className={cn('transition-transform', editingCardId === ev.card.id && 'rotate-180')} />
                      </button>

                      {editingCardId === ev.card.id && (
                        <div className="rounded-[var(--studio-radius-ctrl)] bg-secondary/70 border border-border p-2.5 space-y-2 text-[11px]">
                          {formats.length > 1 && (
                            <div className="flex items-center gap-2">
                              <span className="w-8 text-muted-foreground shrink-0">规格</span>
                              <div className="flex flex-wrap gap-1 flex-1">
                                {formats.map(f => (
                                  <button
                                    key={f.id}
                                    type="button"
                                    onClick={() => updateCol(ev.card.id, { formatId: f.id })}
                                    className={cn(
                                      'px-2 py-0.5 rounded border text-[10.5px] cursor-pointer',
                                      ev.activeFormat.id === f.id ? 'bg-primary text-primary-foreground border-transparent font-semibold' : 'bg-card border-border text-muted-foreground',
                                    )}
                                  >
                                    {f.label}
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                          <div className="flex items-center gap-2">
                            <span className="w-8 text-muted-foreground shrink-0">表面</span>
                            <div className="flex flex-wrap gap-1 flex-1">
                              {finishes.map(fin => (
                                <button
                                  key={fin.id}
                                  type="button"
                                  onClick={() => updateCol(ev.card.id, { finishId: fin.id })}
                                  className={cn(
                                    'px-2 py-0.5 rounded border text-[10.5px] cursor-pointer',
                                    ev.activeFinish.id === fin.id
                                      ? fin.isMirrorGloss && activeScenario.forbidMirrorGlare
                                        ? 'bg-[var(--studio-veto)] text-white border-transparent font-semibold'
                                        : 'bg-primary text-primary-foreground border-transparent font-semibold'
                                      : 'bg-card border-border text-muted-foreground',
                                  )}
                                >
                                  {fin.label}
                                </button>
                              ))}
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <span className="w-8 text-muted-foreground shrink-0">单价</span>
                            <div className="inline-flex items-center gap-1 px-2 h-6 rounded border border-border bg-card font-mono">
                              <span className="text-muted-foreground">¥</span>
                              <input
                                value={choice.customPrice ?? ''}
                                placeholder={ev.effectiveUnitPrice != null ? String(ev.effectiveUnitPrice) : '自填'}
                                onChange={e => updateCol(ev.card.id, { tierId: e.target.value.trim() ? 'tier-custom' : undefined, customPrice: e.target.value })}
                                className="w-16 bg-transparent text-right text-xs font-semibold outline-none tabular-nums"
                              />
                              <span className="text-muted-foreground">/m²</span>
                            </div>
                          </div>
                        </div>
                      )}

                      <StudioButton
                        tone={blockedByFire ? 'veto' : isRec ? 'signal' : 'surface'}
                        density="md"
                        className="w-full"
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
                      >
                        {blockedByFire ? <><ShieldX size={13} />防火拦截</> : <><Check size={13} />采纳此方案</>}
                      </StudioButton>
                    </div>
                  )}
                </article>
              );
            })}
          </section>
        </div>

        {/* RIGHT SCHEDULE RAIL: COMPLIANCE GUARDRAIL + DETAIL SECTION + AI VERDICT */}
        <aside className="w-[348px] shrink-0 border-l border-border bg-[var(--studio-card-subtle)] overflow-auto p-4 flex flex-col gap-4" data-testid="compliance-artifact">
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="font-mono text-[10px] tracking-widest text-muted-foreground uppercase">SCHEDULE // 规范与做法表</div>
              <h3 className="text-sm font-semibold mt-0.5">规范符合度核验</h3>
            </div>
            <StudioBadge kind={complianceStats.status === 'alert' ? 'veto' : complianceStats.status === 'caution' ? 'signal' : 'save'}>
              {complianceStats.status === 'alert' ? <ShieldX size={11} /> : complianceStats.status === 'caution' ? <ShieldAlert size={11} /> : <ShieldCheck size={11} />}
              {complianceStats.badgeLabel}
            </StudioBadge>
          </div>

          {/* Editorial KPI */}
          <div className="rounded-[var(--studio-radius-ctrl)] border border-border bg-card p-3 flex items-end justify-between">
            <div>
              <div className="text-[10.5px] text-muted-foreground">
                {hudActive?.deltaPct != null && hudActive.deltaPct < 0 ? '较基准降本幅度' : '预算占用进度'}
              </div>
              <div className="text-2xl font-light tracking-tight tabular-nums mt-0.5">
                {hudActive?.deltaPct != null && hudActive.deltaPct < 0
                  ? `${Math.abs(hudActive.deltaPct).toFixed(1)}%`
                  : hudBudgetUtilPct != null ? `${hudBudgetUtilPct.toFixed(1)}%` : '0.0%'}
              </div>
            </div>
            <div className="flex items-center gap-3 font-mono text-xs tabular-nums">
              <span className="text-amber-600 dark:text-amber-400">待核 {String(complianceStats.needsReportCount).padStart(2, '0')}</span>
              <span className={complianceStats.blockedCount > 0 ? 'text-[var(--studio-veto)] font-bold' : 'text-muted-foreground'}>
                拦截 {String(complianceStats.blockedCount).padStart(2, '0')}
              </span>
            </div>
          </div>

          {/* Space Safety Scenario Selector */}
          {!presentationMode && (
            <div className="grid grid-cols-2 gap-1.5 no-print">
              {SPACE_SAFETY_SCENARIOS.map(sc => (
                <button
                  key={sc.id}
                  type="button"
                  onClick={() => setScenarioId(sc.id)}
                  className={cn(
                    'px-2.5 py-1.5 rounded-[var(--studio-radius-ctrl)] border text-[11px] font-medium truncate cursor-pointer transition-all last:odd:col-span-2',
                    scenarioId === sc.id
                      ? sc.minFireFloor === 'A'
                        ? 'bg-[var(--studio-veto)] text-white border-transparent font-semibold'
                        : 'bg-primary text-primary-foreground border-transparent font-semibold'
                      : 'bg-card border-border text-[var(--studio-fg-soft)] hover:border-[var(--studio-border-strong)]',
                  )}
                >
                  {sc.shortLabel}
                </button>
              ))}
            </div>
          )}

          <div className="rounded-[var(--studio-radius-ctrl)] bg-secondary/80 border border-border px-3 py-2 text-[11px] font-mono space-y-0.5">
            <div className="flex flex-wrap gap-x-3 gap-y-0.5 font-semibold">
              <span>防火 ≥ {domain === 'floor' ? activeScenario.minFireFloor : activeScenario.minFireWall}级</span>
              {domain === 'floor' && <span>防滑 ≥ {activeScenario.minSlipFloor}</span>}
              {activeScenario.forbidMirrorGlare && <span className="text-[var(--studio-veto)]">禁镜面反光</span>}
            </div>
            <div className="text-[10px] text-muted-foreground">{activeScenario.fireCodeRef}</div>
          </div>

          {/* Hairline Compliance Table */}
          <div className="border-y border-border divide-y divide-border text-xs">
            <div className="grid grid-cols-[minmax(0,1.5fr)_46px_46px_38px] gap-1 py-1.5 font-mono text-[10px] text-muted-foreground">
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
                  'grid grid-cols-[minmax(0,1.5fr)_46px_46px_38px] items-center gap-1 py-2 px-1 cursor-pointer transition-colors',
                  hudActive?.card.id === ev.card.id && 'bg-[var(--studio-signal-soft)]',
                  ev.safety.summaryLevel === 'blocked' && 'bg-[var(--studio-veto-soft)]',
                )}
              >
                <span className="truncate font-medium">
                  <em className="not-italic font-mono text-[10px] text-muted-foreground mr-1.5">0{idx + 1}</em>
                  {ev.card.name}
                </span>
                <span className={cn('font-mono text-[11px]', ev.safety.fireStatus === 'hard_fail' && 'text-[var(--studio-veto)] font-bold')}>
                  {ev.safety.fireStatus === 'hard_fail' ? '否决' : `${ev.safety.fireClass}级`}
                </span>
                <span className="font-mono text-[11px]">
                  {domain === 'floor' ? ev.activeFinish.slipGrade : ev.detail.code.replace('DT-', '')}
                </span>
                <span className={cn(
                  'justify-self-end w-5 h-5 rounded-full grid place-items-center font-mono text-[10px] font-bold border',
                  ev.safety.summaryLevel === 'blocked' ? 'bg-[var(--studio-veto)] text-white border-transparent'
                    : ev.safety.summaryLevel === 'verified' ? 'text-[var(--studio-save)] border-[var(--studio-save)]/40'
                      : 'text-amber-600 border-amber-500/40',
                )}>
                  {ev.safety.summaryLevel === 'blocked' ? '!' : ev.safety.summaryLevel === 'verified' ? '✓' : '?'}
                </span>
              </div>
            ))}
          </div>

          {/* Active Detail Cross-Section */}
          {hudActive && (
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <div className="text-xs font-semibold">{hudActive.detail.code} · {hudActive.detail.name}</div>
                <span className="font-mono text-[10.5px] text-muted-foreground">¥{hudActive.detail.unitPrice}/m</span>
              </div>
              <div className="rounded-[var(--studio-radius-ctrl)] border border-border bg-card p-2">
                <DetailDiagram svgKey={hudActive.detail.svgKey} />
              </div>
              <p className="text-[11px] text-muted-foreground leading-relaxed">{hudActive.detail.constructionNote}</p>
            </div>
          )}

          {/* AI Decision Verdict */}
          <div className="mt-auto rounded-[var(--studio-radius-ctrl)] border border-[var(--studio-signal)]/30 border-l-[3px] border-l-[var(--studio-signal)] bg-card p-3 space-y-1">
            <div className="font-mono text-[10px] font-semibold tracking-wider text-[var(--studio-signal-strong)] uppercase">NOTE // 选材纪要</div>
            <p className="text-xs leading-relaxed text-[var(--studio-fg-soft)]">{aiConclusion}</p>
          </div>
        </aside>
      </div>

      {/* BOTTOM ARCHITECTURAL TITLEBLOCK HUD */}
      <footer className="shrink-0 px-4 pb-3 pt-2" data-testid="budget-hud">
        <div className="studio-hud px-4 py-2.5 flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-6">
            <div>
              <div className="font-mono text-[9.5px] tracking-wider opacity-70 uppercase">PROJECT / AREA</div>
              <div className="text-sm font-semibold tabular-nums">{scopeLabel} · {activeAreaM2.toFixed(2)} m²</div>
            </div>
            <div className="h-7 w-px bg-current opacity-15 hidden sm:block" />
            <div>
              <div className="font-mono text-[9.5px] tracking-wider opacity-70 uppercase">BASELINE ({hudBaseline?.card.sku})</div>
              <div className="text-sm font-semibold tabular-nums">{hudBaseline?.totalCost != null ? formatMoneyFast(hudBaseline.totalCost) : '待补'}</div>
            </div>
            <div className="h-7 w-px bg-current opacity-15 hidden sm:block" />
            <div>
              <div className="font-mono text-[9.5px] tracking-wider opacity-70 uppercase">ACTIVE · {hudActive?.card.name}</div>
              <div className="flex items-center gap-2">
                <strong className="text-base font-bold tabular-nums text-[var(--studio-signal)]" data-testid="hud-active-total">
                  {hudActive?.totalCost != null ? formatMoneyFast(hudActive.totalCost) : '待补价'}
                </strong>
                {hudActive?.deltaCost != null && hudActive.deltaPct != null && (
                  <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-400 tabular-nums">
                    {hudActive.deltaCost <= 0 ? `省 ${formatMoneyFast(Math.abs(hudActive.deltaCost))} (${hudActive.deltaPct.toFixed(1)}%)` : `+${formatMoneyFast(hudActive.deltaCost)}`}
                  </span>
                )}
              </div>
            </div>
            <div className="h-7 w-px bg-current opacity-15 hidden md:block" />
            <div className="hidden md:block">
              <div className="font-mono text-[9.5px] tracking-wider opacity-70 uppercase">PROCUREMENT / BUDGET</div>
              <div className="flex items-center gap-2 text-sm font-semibold tabular-nums">
                <span>{hudActive?.boxes != null ? `${hudActive.boxes} 箱` : '待核'}</span>
                {budget != null && hudBudgetGap != null && (
                  <span className={cn('font-mono text-[11px]', hudBudgetGap < 0 ? 'text-rose-400' : 'text-emerald-400')}>
                    {hudBudgetGap < 0 ? `超 ¥${Math.abs(hudBudgetGap).toFixed(0)}` : `余 ¥${hudBudgetGap.toFixed(0)}`}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 no-print">
            <span className="font-mono text-[10.5px] opacity-75 hidden lg:inline">A-MAT-01 · v{studyRevision} · {costBoundaryLabel.split(' · ')[0]}</span>
            <StudioButton tone="surface" density="xs" onClick={() => window.print()}><Printer size={12} />PDF</StudioButton>
            <StudioButton tone="surface" density="xs" onClick={exportEvidenceHtml}><FileCode2 size={12} />证据 HTML</StudioButton>
          </div>
        </div>
      </footer>
    </div>
  );
}
