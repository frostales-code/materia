import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownRight, ArrowLeft, ArrowUpRight, Box, Check, ChevronDown, Compass, ExternalLink, FileCode2,
  GripHorizontal, Grid3x3, Layers, LayoutGrid, Maximize2, Minus, MonitorPlay, MoreHorizontal,
  PaintBucket, Plus, Printer, Ruler, ShieldAlert, ShieldCheck, ShieldX, SlidersHorizontal,
  StickyNote, X,
} from 'lucide-react';
import { request } from './api';
import DetailDiagram from './DetailDiagram';
import { WALL_MATERIALS, getDetailAssembly, type DetailAssembly } from './detailLibrary';
import { ceilPacks, formatMoneyFast, roundMoney } from './fastCalc';
import {
  SPACE_SAFETY_SCENARIOS,
  evaluateSafetyGuardrail,
  getSafetyScenario,
  type FireClass,
  type SafetyAuditResult,
  type SafetyEvidenceLevel,
  type SlipGrade,
  type SpaceSafetyScenarioId,
} from './safetyGuardrail';
import SpatialRoomPreview, { type SpatialViewMode } from './SpatialRoomPreview';
import type { CatalogRow } from './PocCatalog';
import { UI_PALETTES, type UiPaletteId } from './uiPalettes';
import type { Workspace } from './types';
import './materialCompareBoard.css';

const MaterialSwatch3D = lazy(() => import('./MaterialSwatch3D'));

export interface MaterialFormatOption {
  id: string;
  label: string;
  spec: string;
  thickness: string;
  packSizeM2: number | null;
  packUnit: string;
  priceMultiplier: number;
}

export interface MaterialFinishOption {
  id: string;
  label: string;
  color: string;
  grain: 'matte' | 'speckle' | 'ribbed' | 'gloss' | 'wood';
  slipGrade: SlipGrade;
  isMirrorGloss?: boolean;
  feelNote: string;
}

export interface MaterialPriceTier {
  id: string;
  label: string;
  unitPrice: number | null;
  basisNote: string;
  custom?: boolean;
}

export interface CompareMaterialCard {
  id: string;
  applyToken?: string;
  domain: 'floor' | 'wall';
  sourceKind: 'study_mock' | 'study_frozen' | 'official_catalog' | 'wall_library';
  brand: string;
  name: string;
  sku: string;
  materialType: string;
  spec: string;
  thickness: string;
  packSizeM2: number | null;
  packUnit: string;
  unitPrice: number | null;
  priceRangeNote?: string;
  priceBasis: string;
  color: string;
  imageUrl?: string;
  fireClass: FireClass;
  fireEvidence: SafetyEvidenceLevel;
  slipGrade: SlipGrade;
  slipEvidence: SafetyEvidenceLevel;
  slipRating: string;
  fireRating: string;
  wearAndJoint: string;
  recommendedDetailId: string;
  notes: string;
  sources: { title: string; url?: string; date?: string; kind: string }[];
  formats?: MaterialFormatOption[];
  finishes?: MaterialFinishOption[];
  priceTiers?: MaterialPriceTier[];
}

interface CompareBoardProps {
  studyName: string;
  studyRevision: number;
  workspace: Workspace;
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
  uiSkin?: 'drawing-sheet' | 'liquid-glass' | 'neumorphic';
  onToggleUiSkin?: () => void;
  uiPalette?: UiPaletteId;
  onChangeUiPalette?: (palette: UiPaletteId) => void;
  studyFloorCards: CompareMaterialCard[];
  isConfirmedStudy: boolean;
  onAdoptFloor?: (card: CompareMaterialCard) => void;
  onAdoptWall?: (wallMaterialId: string) => void;
  onClose: () => void;
}

interface ColumnSelectionState {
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
  packSurplusM2: number | null;
  totalCost: number | null;
  deltaCost: number | null;
  deltaPct: number | null;
  costBarPct: number;
  safety: SafetyAuditResult;
  verdictLabel: string;
  verdictTone: 'baseline' | 'recommended' | 'savings' | 'upgrade' | 'pending' | 'veto';
  detail: DetailAssembly;
}

interface NodePos { x: number; y: number }

interface CanvasNoteNode {
  id: string;
  tone: 'slate' | 'warm' | 'alert';
  title: string;
  body: string;
  x: number;
  y: number;
}

interface CanvasDetailNode {
  id: string;
  detailId: string;
  linkedCardId?: string;
  x: number;
  y: number;
}

const SPATIAL_NODE_W = 1080;
const SPATIAL_NODE_H = 392;
const CARD_NODE_W = 344;
const CARD_NODE_H = 564;
const CARD_GAP = 24;
const NOTE_W = 248;
const NOTE_H = 180;
const DETAIL_W = 276;
const DETAIL_H = 270;
const GRID_STEP = 20;

function snapVal(v: number, enabled: boolean): number {
  return enabled ? Math.round(v / GRID_STEP) * GRID_STEP : Math.round(v);
}

function defaultNodeLayout(cardIds: string[]): Record<string, NodePos> {
  const layout: Record<string, NodePos> = {
    spatial: { x: 0, y: 20 },
  };
  cardIds.forEach((id, idx) => {
    const col = idx % 3;
    const row = Math.floor(idx / 3);
    layout[id] = {
      x: col * (CARD_NODE_W + CARD_GAP),
      y: 20 + SPATIAL_NODE_H + 54 + row * (CARD_NODE_H + 36),
    };
  });
  return layout;
}

function formatPriceParts(amount: number): { num: string } {
  return {
    num: amount.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
  };
}

function trackSpecular(e: React.PointerEvent<HTMLElement>) {
  const rect = e.currentTarget.getBoundingClientRect();
  const x = ((e.clientX - rect.left) / Math.max(1, rect.width)) * 100;
  const y = ((e.clientY - rect.top) / Math.max(1, rect.height)) * 100;
  e.currentTarget.style.setProperty('--mx', `${x.toFixed(1)}%`);
  e.currentTarget.style.setProperty('--my', `${y.toFixed(1)}%`);
}

function orbitNodeLayout(cardIds: string[]): Record<string, NodePos> {
  // Spatial twin centered-left; cards fanned cleanly right & below like an architectural pinboard
  const layout: Record<string, NodePos> = {
    spatial: { x: 40, y: 40 },
  };
  const slots: NodePos[] = [
    { x: 1120, y: 40 },
    { x: 40, y: 440 },
    { x: 400, y: 440 },
    { x: 760, y: 440 },
  ];
  cardIds.forEach((id, idx) => {
    layout[id] = slots[idx] ?? { x: 40 + idx * 360, y: 440 };
  });
  return layout;
}

function defaultFormatsForCard(card: CompareMaterialCard): MaterialFormatOption[] {
  if (card.formats?.length) return card.formats;
  if (card.domain === 'wall') {
    return [
      {
        id: 'fmt-std',
        label: card.spec.split('·')[0].trim().slice(0, 12) || '标准',
        spec: card.spec,
        thickness: card.thickness,
        packSizeM2: card.packSizeM2,
        packUnit: card.packUnit,
        priceMultiplier: 1,
      },
    ];
  }
  return [
    {
      id: 'fmt-600',
      label: '600×600',
      spec: card.spec || '600×600 mm',
      thickness: card.thickness || '9.5mm',
      packSizeM2: card.packSizeM2,
      packUnit: card.packUnit,
      priceMultiplier: 1,
    },
    ...(card.packSizeM2 != null
      ? [
          {
            id: 'fmt-600-1200',
            label: '600×1200',
            spec: '600×1200 mm',
            thickness: '10mm',
            packSizeM2: 1.44,
            packUnit: '1.44m²/箱',
            priceMultiplier: 1.18,
          },
          {
            id: 'fmt-750-1500',
            label: '750×1500',
            spec: '750×1500 mm',
            thickness: '10.5mm',
            packSizeM2: 2.25,
            packUnit: '2.25m²/箱',
            priceMultiplier: 1.32,
          },
        ]
      : []),
  ];
}

function defaultFinishesForCard(card: CompareMaterialCard): MaterialFinishOption[] {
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

function defaultPriceTiersForCard(card: CompareMaterialCard, formatMultiplier: number): MaterialPriceTier[] {
  if (card.priceTiers?.length) return card.priceTiers;
  const scaled = card.unitPrice != null ? roundMoney(card.unitPrice * formatMultiplier) : null;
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

function inferCatalogFire(row: CatalogRow): { fireClass: FireClass; fireEvidence: SafetyEvidenceLevel } {
  const text = `${row.family.category} ${row.material} ${row.name}`.toLowerCase();
  const explicitFact = row.facts.find(f => /防火|燃烧|fire|a1|b1/i.test(`${f.metric} ${f.value}`));
  if (explicitFact) {
    const val = explicitFact.value.toUpperCase();
    const fc: FireClass = val.includes('A') ? 'A' : val.includes('B1') ? 'B1' : val.includes('B2') ? 'B2' : 'unknown';
    return { fireClass: fc, fireEvidence: explicitFact.reviewState === 'verified' ? 'verified_report' : 'manufacturer_claim' };
  }
  if (row.family.category === 'tile' || row.family.category === 'stone') return { fireClass: 'A', fireEvidence: 'category_baseline' };
  if (row.family.category === 'wood_floor' || row.family.category === 'resilient' || /地毯|pvc|木/i.test(text)) return { fireClass: 'B1', fireEvidence: 'category_baseline' };
  return { fireClass: 'unknown', fireEvidence: 'unknown' };
}

function catalogRowToCard(row: CatalogRow, version: string): CompareMaterialCard {
  const firstQuote = row.quotes[0];
  const unitPrice = firstQuote?.unitPrice ? Number(firstQuote.unitPrice) : null;
  const appearanceId = row.appearances[0]?.id ?? 'default';
  const quoteId = firstQuote?.id ?? '-';
  const isResilient = row.family.category === 'resilient' || row.family.category === 'wood_floor';
  const paletteByCat: Record<string, string> = {
    tile: '#7B8EA1',
    stone: '#9BA2A8',
    wood_floor: '#B8936C',
    resilient: '#6F8696',
  };
  const { fireClass, fireEvidence } = inferCatalogFire(row);
  return {
    id: `cat::${row.id}`,
    applyToken: ['catalog', version, row.id, appearanceId, quoteId].join('~'),
    domain: 'floor',
    sourceKind: 'official_catalog',
    brand: row.family.manufacturer,
    name: row.name,
    sku: row.id,
    materialType: row.material,
    spec: row.spec || '见官方页',
    thickness: row.facts.find(f => /厚|thick/i.test(f.metric))?.value ? `${row.facts.find(f => /厚|thick/i.test(f.metric))!.value}mm` : '待核',
    packSizeM2: null,
    packUnit: row.sourcePrice?.listedPackSizes?.length ? row.sourcePrice.listedPackSizes.join('/') : '包装待核',
    unitPrice,
    priceRangeNote: row.sourcePrice ? `¥${row.sourcePrice.min}–¥${row.sourcePrice.max}` : undefined,
    priceBasis: unitPrice != null ? '官方报价' : '需询价',
    color: paletteByCat[row.family.category] ?? '#7E8F9F',
    fireClass,
    fireEvidence,
    slipGrade: 'unknown',
    slipEvidence: 'unknown',
    slipRating: '待测',
    fireRating: fireClass === 'unknown' ? '待核' : `${fireClass}级`,
    wearAndJoint: row.notes || '以厂商资料为准',
    recommendedDetailId: isResilient ? 'dt-fl-01' : 'dt-fl-02',
    notes: row.notes,
    sources: row.sources.map(s => ({
      title: `${s.title} (${s.market})`,
      url: s.url,
      date: s.checkedAt,
      kind: s.kind === 'technical_document' ? '技术文档' : '官方页',
    })),
  };
}

function buildWallCompareCards(): CompareMaterialCard[] {
  return WALL_MATERIALS.filter(w => w.id !== 'wall-none').map(w => {
    const isMineralA = w.category === 'tile' || w.category === 'paint' || w.category === 'microcement';
    const formats: MaterialFormatOption[] = w.category === 'tile'
      ? [
          { id: 'w-600-1200', label: '600×1200', spec: '600×1200', thickness: '9mm', packSizeM2: 1.44, packUnit: '1.44m²/箱', priceMultiplier: 1 },
          { id: 'w-800-2400', label: '800×2400', spec: '800×2400', thickness: '6mm', packSizeM2: 1.92, packUnit: '1.92m²/片', priceMultiplier: 1.45 },
        ]
      : w.category === 'wood'
        ? [
            { id: 'w-1200', label: '1200×2400', spec: '1200×2400', thickness: '12mm', packSizeM2: 2.88, packUnit: '2.88m²/张', priceMultiplier: 1 },
            { id: 'w-grille', label: '木格栅', spec: '600×2400', thickness: '18mm', packSizeM2: 1.44, packUnit: '1.44m²/片', priceMultiplier: 1.25 },
          ]
        : [
            { id: 'w-std', label: '标准系统', spec: w.spec, thickness: w.category === 'paint' ? '0.3mm' : w.category === 'microcement' ? '2.5mm' : '9mm', packSizeM2: w.packSizeM2, packUnit: w.packUnit, priceMultiplier: 1 },
            { id: 'w-pro', label: '商用抗污', spec: `${w.spec} 升级`, thickness: w.category === 'paint' ? '0.4mm' : '3.0mm', packSizeM2: w.packSizeM2, packUnit: w.packUnit, priceMultiplier: 1.18 },
          ];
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
      thickness: formats[0].thickness,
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
      formats,
    };
  });
}

function escapeHtml(raw: string): string {
  return raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function generateEvidenceHtml(params: {
  title: string;
  scopeLabel: string;
  scenarioLabel: string;
  scenarioCodeRef: string;
  areaM2: number;
  evaluated: EvaluatedCard[];
  headline: string;
  footnotes: { num: number; title: string; url?: string; date?: string }[];
}): string {
  const { title, scopeLabel, scenarioLabel, scenarioCodeRef, areaM2, evaluated, headline, footnotes } = params;
  const cols = evaluated.map((ev, i) => `
    <div class="col col-${ev.verdictTone}">
      <div class="top"><span>0${i + 1}</span><b>${escapeHtml(ev.verdictLabel)}</b></div>
      <div class="sw" style="background:${escapeHtml(ev.activeFinish.color)}"><span>${escapeHtml(ev.activeFormat.label)} · ${escapeHtml(ev.activeFormat.thickness)}</span></div>
      <div class="name">${escapeHtml(ev.card.name)}</div>
      <div class="sub">${escapeHtml(ev.card.brand)} · ${escapeHtml(ev.activeFinish.label)}</div>
      <div class="price-row">
        <span class="price">${ev.totalCost != null ? escapeHtml(formatMoneyFast(ev.totalCost)) : '待完整计价'}</span>
        ${i === 0 ? '<span class="delta">基准</span>' : ev.deltaPct != null ? `<span class="delta ${ev.deltaCost != null && ev.deltaCost < 0 ? 'save' : ''}">${ev.deltaPct > 0 ? `+${ev.deltaPct.toFixed(1)}%` : `${ev.deltaPct.toFixed(1)}%`}</span>` : ''}
      </div>
      <div class="meta">${ev.boxes != null ? `${ev.boxes} 单位 · 实买 ${ev.purchaseM2?.toFixed(1)}m²` : '包装待核'} · ${ev.effectiveUnitPrice != null ? `¥${ev.effectiveUnitPrice}/m²` : '待补价'}</div>
      <div class="spec-grid">
        <div><small>规格 / 厚度</small><b>${escapeHtml(ev.activeFormat.label)} · ${escapeHtml(ev.activeFormat.thickness)}</b></div>
        <div><small>防火等级</small><b class="st-${ev.safety.fireStatus}">${escapeHtml(ev.safety.fireClass)}级</b></div>
        <div><small>${ev.card.domain === 'floor' ? '防滑 / 收口' : '推荐收口'}</small><b>${ev.card.domain === 'floor' ? `${escapeHtml(ev.activeFinish.slipGrade)} · ` : ''}${escapeHtml(ev.detail.code)}</b></div>
      </div>
      <div class="gate g-${ev.safety.fireStatus}">① 防火：${escapeHtml(ev.safety.fireBadge)}</div>
      <div class="gate g-${ev.safety.slipStatus}">② 防滑：${escapeHtml(ev.safety.slipBadge)}</div>
      <div class="note">${escapeHtml(ev.card.wearAndJoint)}</div>
    </div>`).join('');

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(title)} · 证据汇报</title>
<style>
  @page { size: A4 landscape; margin: 11mm; }
  *{box-sizing:border-box} body{margin:0;padding:28px 38px;background:#F6F5F1;color:#171C22;font:12.5px/1.55 "Inter","PingFang SC","Microsoft YaHei UI",sans-serif;-webkit-font-smoothing:antialiased}
  .head{display:flex;justify-content:space-between;align-items:flex-end;border-bottom:1.5px solid #181A1F;padding-bottom:12px;margin-bottom:20px}
  .head h1{margin:0;font-size:20px;letter-spacing:-0.02em} .head small{display:block;color:#5D6771;margin-top:3px;font-size:11.5px}
  .head .stamp{font-family:monospace;font-size:11px;color:#5D6771;text-align:right}
  .grid{display:grid;grid-template-columns:repeat(${evaluated.length},minmax(0,1fr));gap:18px}
  .col{background:#FFFFFF;border:0.5px solid rgba(23,28,34,.18);border-top:2.5px solid #181A1F;padding:15px;display:flex;flex-direction:column;gap:8px}
  .col-recommended{border-top-color:#D96B27} .col-veto{border-top-color:#A63429;background:#FFF9F8}
  .top{display:flex;justify-content:space-between;font-family:monospace;font-size:10.5px;font-weight:700;color:#46525E;border-bottom:0.5px solid rgba(23,28,34,.12);padding-bottom:6px}
  .sw{height:76px;border-radius:3px;position:relative;border:0.5px solid rgba(23,28,34,.15)} .sw span{position:absolute;left:8px;bottom:6px;background:rgba(255,255,255,.92);color:#171C22;padding:2px 7px;font-family:monospace;font-size:10px;font-weight:700}
  .name{font-size:15.5px;font-weight:700;line-height:1.25} .sub{font-size:11px;color:#66707B}
  .price-row{display:flex;align-items:baseline;justify-content:space-between;border-top:0.75px solid rgba(23,28,34,.24);padding-top:8px}
  .price{font-size:22px;font-weight:300;letter-spacing:-0.02em;color:#171C22;font-variant-numeric:tabular-nums}
  .delta{font-family:monospace;font-size:11px;font-weight:600;color:#5A646E} .delta.save{color:#1A6E44}
  .meta{font-family:monospace;font-size:10.5px;color:#5A646E}
  .spec-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));border-top:0.5px solid rgba(23,28,34,.16);border-bottom:0.5px solid rgba(23,28,34,.16);padding:7px 0;gap:6px}
  .spec-grid>div{padding-right:6px;border-right:0.5px solid rgba(23,28,34,.12)} .spec-grid>div:last-child{border-right:0;padding-right:0}
  .spec-grid small{display:block;font-size:9px;color:#6A727B;letter-spacing:0.04em} .spec-grid b{display:block;font-size:10.5px;font-weight:600;color:#171C22;margin-top:2px;font-family:monospace}
  .st-hard_fail{color:#A63429!important} .st-verified_pass{color:#1A6E44!important}
  .gate{font-size:10.5px;font-weight:600;padding:5px 8px;border-left:2.5px solid #46637F;background:#F1F5F8}
  .g-hard_fail{border-left-color:#A63429;background:#FDF1F0;color:#A63429} .g-needs_report{border-left-color:#D9844E;background:#FCF3EA;color:#A65828}
  .note{font-size:11px;color:#525C66;line-height:1.5;margin-top:auto}
  .verdict{margin-top:18px;padding:10px 14px;border-left:3px solid #D96B27;background:#FFFFFF;border-top:0.5px solid rgba(23,28,34,.12);border-right:0.5px solid rgba(23,28,34,.12);border-bottom:0.5px solid rgba(23,28,34,.12);font-size:12.5px;font-weight:600}
  .foot{margin-top:14px;padding-top:9px;border-top:0.5px solid rgba(23,28,34,.22);font-size:10.5px;color:#5D6771}
  .foot a{color:#3F5D78;text-decoration:none}
</style></head><body>
  <div class="head">
    <div><h1>${escapeHtml(title)}</h1><small>${escapeHtml(scopeLabel)} · ${areaM2.toFixed(2)} m² · ${escapeHtml(scenarioLabel)} (${escapeHtml(scenarioCodeRef)})</small></div>
    <div class="stamp">AURORA // 材研证据汇报板<br>${new Date().toLocaleDateString('zh-CN')}</div>
  </div>
  <div class="grid">${cols}</div>
  <div class="verdict">${escapeHtml(headline)}</div>
  <div class="foot">${footnotes.map(f => `[${f.num}] ${f.url ? `<a href="${escapeHtml(f.url)}">${escapeHtml(f.title)} ↗</a>` : escapeHtml(f.title)}`).join(' · ')}</div>
</body></html>`;
}

export default function MaterialCompareBoard({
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
  uiSkin = 'liquid-glass',
  onToggleUiSkin,
  uiPalette = 'studio-horizon',
  onChangeUiPalette,
  studyFloorCards,
  isConfirmedStudy,
  onAdoptFloor,
  onAdoptWall,
  onClose,
}: CompareBoardProps) {
  const [domain, setDomain] = useState<'floor' | 'wall'>(initialDomain);
  const [scope, setScope] = useState<'zone' | 'total'>('zone');
  const [scenarioId, setScenarioId] = useState<SpaceSafetyScenarioId>('corridor_above');
  const [presentationMode, setPresentationMode] = useState(false);
  const [show3DSwatch, setShow3DSwatch] = useState(false);
  const [spatialViewMode, setSpatialViewMode] = useState<SpatialViewMode>('split');
  const [seamOpen, setSeamOpen] = useState(false);
  const [seamPct, setSeamPct] = useState(50);
  const [officialCards, setOfficialCards] = useState<CompareMaterialCard[]>([]);
  const [officialLoaded, setOfficialLoaded] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [editingCardId, setEditingCardId] = useState<string | null>(null);
  const [focusedColId, setFocusedColId] = useState<string | null>(null);
  const [globalTier, setGlobalTier] = useState<'tier-std' | 'tier-bulk'>('tier-std');
  const [colChoices, setColChoices] = useState<Record<string, ColumnSelectionState>>({});

  // Deepened Infinite Canvas state
  const canvasViewportRef = useRef<HTMLElement | null>(null);
  const initialCenteredRef = useRef(false);
  const [viewportSize, setViewportSize] = useState({ w: 1200, h: 860 });
  const [pan, setPan] = useState<NodePos>({ x: 60, y: 8 });
  const [zoom, setZoom] = useState(1);
  const [snapGrid, setSnapGrid] = useState(true);
  const [showMinimap, setShowMinimap] = useState(false);
  const [draggingNodeId, setDraggingNodeId] = useState<string | null>(null);
  const [panning, setPanning] = useState(false);

  // Additional Infinite Canvas Nodes: Architectural Sticky Notes & Pinned CAD Detail Cards
  const [notes, setNotes] = useState<CanvasNoteNode[]>([]);
  const [detailNodes, setDetailNodes] = useState<CanvasDetailNode[]>([]);

  const dragSessionRef = useRef<{
    kind: 'node' | 'note' | 'detail' | 'pan';
    nodeId?: string;
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
  } | null>(null);

  const wallCards = useMemo(() => buildWallCompareCards(), []);
  const activeScenario = getSafetyScenario(scenarioId);

  useEffect(() => {
    const el = canvasViewportRef.current;
    if (!el) return;
    const syncSize = () => {
      const w = el.clientWidth || 1200;
      const h = el.clientHeight || 860;
      setViewportSize({ w, h });
      if (!initialCenteredRef.current && w > 400) {
        initialCenteredRef.current = true;
        const sheetTotalH = 20 + SPATIAL_NODE_H + 54 + CARD_NODE_H;
        const fitW = (w - 56) / SPATIAL_NODE_W;
        const fitH = (h - 88) / sheetTotalH;
        const fit = Math.min(1, Math.max(0.66, Math.min(fitW, fitH)));
        const cx = Math.max(20, Math.round((w - SPATIAL_NODE_W * fit) / 2));
        setZoom(Number(fit.toFixed(2)));
        setPan({ x: cx, y: 12 });
      }
    };
    syncSize();
    const ro = new ResizeObserver(syncSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    let active = true;
    request<{ catalogVersion: string; items: CatalogRow[] }>('demo', 'poc/catalog?use=floor&pageSize=24', 'GET')
      .then(res => {
        if (!active) return;
        setOfficialCards(res.items.map(r => catalogRowToCard(r, res.catalogVersion)));
        setOfficialLoaded(true);
      })
      .catch(() => {
        if (active) setOfficialLoaded(true);
      });
    return () => { active = false; };
  }, []);

  const allPool = useMemo(() => (domain === 'wall' ? wallCards : [...studyFloorCards, ...officialCards]), [domain, wallCards, studyFloorCards, officialCards]);

  const [selectedIds, setSelectedIds] = useState<string[]>(() => {
    if (initialDomain === 'wall') return wallCards.slice(0, 3).map(c => c.id);
    const base = studyFloorCards.find(c => c.id === initialBaselineId) ?? studyFloorCards[0];
    const alts = studyFloorCards.filter(c => c.id !== base?.id).slice(0, 2);
    return base ? [base.id, ...alts.map(a => a.id)] : [];
  });

  const [nodePositions, setNodePositions] = useState<Record<string, NodePos>>(() => defaultNodeLayout(selectedIds));

  useEffect(() => {
    setNodePositions(prev => {
      const defaults = defaultNodeLayout(selectedIds);
      const next: Record<string, NodePos> = { spatial: prev.spatial ?? defaults.spatial };
      let changed = !prev.spatial;
      selectedIds.forEach(id => {
        if (prev[id]) {
          next[id] = prev[id];
        } else {
          next[id] = defaults[id];
          changed = true;
        }
      });
      return changed ? next : prev;
    });
  }, [selectedIds]);

  // Compute bounding box of ALL items on infinite canvas for Fit-to-View & Minimap
  const canvasBounds = useMemo(() => {
    const rects: { x: number; y: number; w: number; h: number }[] = [];
    const sp = nodePositions.spatial ?? { x: 40, y: 20 };
    rects.push({ x: sp.x, y: sp.y, w: SPATIAL_NODE_W, h: SPATIAL_NODE_H });
    selectedIds.forEach((id, idx) => {
      const p = nodePositions[id] ?? { x: 40 + idx * (CARD_NODE_W + CARD_GAP), y: 420 };
      rects.push({ x: p.x, y: p.y, w: CARD_NODE_W, h: CARD_NODE_H });
    });
    notes.forEach(n => rects.push({ x: n.x, y: n.y, w: NOTE_W, h: NOTE_H }));
    detailNodes.forEach(d => rects.push({ x: d.x, y: d.y, w: DETAIL_W, h: DETAIL_H }));

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const r of rects) {
      if (r.x < minX) minX = r.x;
      if (r.y < minY) minY = r.y;
      if (r.x + r.w > maxX) maxX = r.x + r.w;
      if (r.y + r.h > maxY) maxY = r.y + r.h;
    }
    if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 1200, maxY: 960, w: 1200, h: 960 };
    return { minX, minY, maxX, maxY, w: Math.max(200, maxX - minX), h: Math.max(200, maxY - minY) };
  }, [nodePositions, selectedIds, notes, detailNodes]);

  const fitCanvasToView = useCallback(() => {
    const padX = 48;
    const padTop = 44;
    const padBottom = 92;
    const availW = Math.max(320, viewportSize.w - padX * 2);
    const availH = Math.max(260, viewportSize.h - padTop - padBottom);
    const nextZoom = Math.min(1.0, Math.max(0.45, Math.min(availW / canvasBounds.w, availH / canvasBounds.h)));
    const nextPanX = Math.round((viewportSize.w - canvasBounds.w * nextZoom) / 2 - canvasBounds.minX * nextZoom);
    const nextPanY = Math.round(padTop + (availH - canvasBounds.h * nextZoom) / 2 - canvasBounds.minY * nextZoom);
    setZoom(Number(nextZoom.toFixed(2)));
    setPan({ x: nextPanX, y: nextPanY });
  }, [canvasBounds, viewportSize]);

  const resetCanvasLayout = useCallback(() => {
    const w = canvasViewportRef.current?.clientWidth || viewportSize.w;
    const h = canvasViewportRef.current?.clientHeight || viewportSize.h;
    const sheetTotalH = 20 + SPATIAL_NODE_H + 54 + CARD_NODE_H;
    const fitW = (w - 56) / SPATIAL_NODE_W;
    const fitH = (h - 88) / sheetTotalH;
    const fit = Math.min(1, Math.max(0.66, Math.min(fitW, fitH)));
    const cx = Math.max(20, Math.round((w - SPATIAL_NODE_W * fit) / 2));
    setPan({ x: cx, y: 12 });
    setZoom(Number(fit.toFixed(2)));
    setNodePositions(defaultNodeLayout(selectedIds));
  }, [selectedIds, viewportSize.w, viewportSize.h]);

  const applyOrbitLayout = () => {
    setNodePositions(orbitNodeLayout(selectedIds));
    setZoom(0.82);
    setPan({ x: 16, y: 12 });
  };

  const switchDomain = (nextDomain: 'floor' | 'wall') => {
    setDomain(nextDomain);
    setPickerOpen(false);
    setFocusedColId(null);
    const nextIds = nextDomain === 'wall'
      ? wallCards.slice(0, 3).map(c => c.id)
      : (() => {
          const base = studyFloorCards.find(c => c.id === initialBaselineId) ?? studyFloorCards[0];
          const alts = studyFloorCards.filter(c => c.id !== base?.id).slice(0, 2);
          return base ? [base.id, ...alts.map(a => a.id)] : [];
        })();
    setSelectedIds(nextIds);
    setNodePositions(defaultNodeLayout(nextIds));
    setPan({ x: 0, y: 0 });
    setZoom(1);
  };

  // Keyboard shortcuts for Infinite Canvas (skip when typing inside inputs/textareas)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      if (e.key === 'Escape') {
        if (presentationMode) setPresentationMode(false);
        else if (pickerOpen) setPickerOpen(false);
        else if (seamOpen) setSeamOpen(false);
        else onClose();
        return;
      }
      if (typing || presentationMode) return;
      if (e.key === '0') { e.preventDefault(); fitCanvasToView(); }
      else if (e.key === 'r' || e.key === 'R') { e.preventDefault(); resetCanvasLayout(); }
      else if (e.key === 'g' || e.key === 'G') { e.preventDefault(); setSnapGrid(v => !v); }
      else if (e.key === '=' || e.key === '+') { e.preventDefault(); setZoom(z => Math.min(1.75, Number((z + 0.1).toFixed(2)))); }
      else if (e.key === '-') { e.preventDefault(); setZoom(z => Math.max(0.45, Number((z - 0.1).toFixed(2)))); }
    };
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, [presentationMode, pickerOpen, seamOpen, onClose, fitCanvasToView, resetCanvasLayout]);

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

  const updateColChoice = (cardId: string, patch: Partial<ColumnSelectionState>) => {
    setFocusedColId(cardId);
    setColChoices(prev => ({ ...prev, [cardId]: { ...(prev[cardId] ?? {}), ...patch } }));
  };

  const evaluated = useMemo<EvaluatedCard[]>(() => {
    if (!activeCards.length) return [];

    const raw = activeCards.map(card => {
      const choice = colChoices[card.id] ?? {};
      const formats = defaultFormatsForCard(card);
      const finishes = defaultFinishesForCard(card);
      const activeFormat = formats.find(f => f.id === choice.formatId) ?? formats[0];
      const activeFinish = finishes.find(f => f.id === choice.finishId) ?? finishes[0];
      const tiers = defaultPriceTiersForCard(card, activeFormat.priceMultiplier);
      const effectiveTierId = choice.tierId ?? globalTier;
      const activeTier = tiers.find(t => t.id === effectiveTierId) ?? tiers[0];

      let effectiveUnitPrice = activeTier.unitPrice;
      if (activeTier.custom) {
        const parsed = choice.customPrice != null && choice.customPrice.trim() !== '' ? Number(choice.customPrice) : activeTier.unitPrice;
        effectiveUnitPrice = parsed != null && Number.isFinite(parsed) && parsed > 0 ? parsed : null;
      }

      const effectivePackSizeM2 = activeFormat.packSizeM2;
      const hasPack = effectivePackSizeM2 != null && effectivePackSizeM2 > 0;
      const boxes = hasPack ? ceilPacks(activeAreaM2, effectivePackSizeM2!) : null;
      const purchaseM2 = boxes != null && hasPack ? boxes * effectivePackSizeM2! : null;
      const packSurplusM2 = purchaseM2 != null ? Math.max(0, purchaseM2 - activeAreaM2) : null;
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
        card,
        activeFormat,
        activeFinish,
        activeTier,
        effectiveUnitPrice,
        effectivePackSizeM2,
        boxes,
        purchaseM2,
        packSurplusM2,
        totalCost,
        safety,
        detail: getDetailAssembly(card.recommendedDetailId),
      };
    });

    const baselineCost = raw[0]?.totalCost ?? null;
    const maxCost = Math.max(1, ...raw.map(r => r.totalCost ?? 0));

    const eligibleSavingsAlts = raw
      .slice(1)
      .filter(r => r.safety.canRecommend && r.totalCost != null && baselineCost != null && r.totalCost < baselineCost);

    const deepestAlt = eligibleSavingsAlts.length
      ? eligibleSavingsAlts.reduce((min, cur) => (cur.totalCost! < min.totalCost! ? cur : min), eligibleSavingsAlts[0])
      : null;

    const recommendedAlt = eligibleSavingsAlts.length >= 2
      ? eligibleSavingsAlts.slice().sort((a, b) => {
          const pctA = (baselineCost! - a.totalCost!) / baselineCost!;
          const pctB = (baselineCost! - b.totalCost!) / baselineCost!;
          return Math.abs(pctA - 0.22) - Math.abs(pctB - 0.22);
        })[0]
      : deepestAlt;

    return raw.map((item, idx) => {
      const deltaCost = idx > 0 && item.totalCost != null && baselineCost != null
        ? roundMoney(item.totalCost - baselineCost)
        : null;
      const deltaPct = deltaCost != null && baselineCost && baselineCost > 0
        ? (deltaCost / baselineCost) * 100
        : null;
      const costBarPct = item.totalCost != null ? Math.max(8, Math.round((item.totalCost / maxCost) * 100)) : 0;

      let verdictLabel = '备选';
      let verdictTone: EvaluatedCard['verdictTone'] = 'upgrade';
      if (!item.safety.canRecommend) {
        verdictLabel = item.safety.fireStatus === 'hard_fail' ? '防火否决' : '防滑否决';
        verdictTone = 'veto';
      } else if (idx === 0) {
        verdictLabel = '基准';
        verdictTone = 'baseline';
      } else if (item.totalCost == null) {
        verdictLabel = '待补价';
        verdictTone = 'pending';
      } else if (recommendedAlt && item.card.id === recommendedAlt.card.id) {
        verdictLabel = '推荐平替';
        verdictTone = 'recommended';
      } else if (deepestAlt && item.card.id === deepestAlt.card.id && deltaCost != null && deltaCost < 0) {
        verdictLabel = '极致控本';
        verdictTone = 'savings';
      } else if (deltaCost != null && deltaCost < 0) {
        verdictLabel = '降本';
        verdictTone = 'savings';
      } else if (deltaCost != null && deltaCost > 0) {
        verdictLabel = '升级';
        verdictTone = 'upgrade';
      } else {
        verdictLabel = '同价';
        verdictTone = 'baseline';
      }

      return { ...item, deltaCost, deltaPct, costBarPct, verdictLabel, verdictTone };
    });
  }, [activeCards, activeAreaM2, colChoices, globalTier, scenarioId]);

  const footnotes = useMemo(() => {
    const map = new Map<string, { num: number; title: string; url?: string; date?: string }>();
    const perCardNums: Record<string, number[]> = {};
    let counter = 0;
    for (const ev of evaluated) {
      const nums: number[] = [];
      for (const s of ev.card.sources) {
        const key = `${s.title}::${s.url ?? ''}`;
        let entry = map.get(key);
        if (!entry) {
          counter++;
          entry = { num: counter, title: s.title, url: s.url, date: s.date };
          map.set(key, entry);
        }
        if (!nums.includes(entry.num)) nums.push(entry.num);
      }
      perCardNums[ev.card.id] = nums;
    }
    return { list: Array.from(map.values()), perCardNums };
  }, [evaluated]);

  const complianceStats = useMemo(() => {
    const total = evaluated.length;
    const fireVetoes = evaluated.filter(e => e.safety.fireStatus === 'hard_fail');
    const slipVetoes = evaluated.filter(e => e.safety.fireStatus !== 'hard_fail' && e.safety.slipStatus === 'hard_fail');
    const blockedCount = evaluated.filter(e => !e.safety.canRecommend).length;
    const missingFire = evaluated.filter(e => e.safety.fireStatus === 'unknown_block');
    const verifiedCount = evaluated.filter(
      e => e.safety.canRecommend && e.safety.fireStatus === 'verified_pass' && e.safety.slipStatus === 'verified_pass',
    ).length;
    const needsReportCount = evaluated.filter(
      e => e.safety.canRecommend && (e.safety.fireStatus !== 'verified_pass' || e.safety.slipStatus !== 'verified_pass'),
    ).length;
    const okCount = evaluated.filter(e => e.safety.canRecommend && e.safety.fireStatus !== 'unknown_block').length;
    const status: 'alert' | 'caution' | 'clear' =
      blockedCount > 0 ? 'alert' : (needsReportCount > 0 || missingFire.length > 0) ? 'caution' : 'clear';
    const badgeLabel = status === 'alert'
      ? `拦截 ${blockedCount}/${total}`
      : status === 'caution'
        ? `待核 ${needsReportCount + missingFire.length}/${total}`
        : `通过 ${verifiedCount}/${total}`;
    return { total, okCount, verifiedCount, needsReportCount, blockedCount, fireVetoes, slipVetoes, missingFire, status, badgeLabel };
  }, [evaluated]);

  const hudBaseline = evaluated[0];
  const hudActive =
    evaluated.find(e => e.card.id === focusedColId)
    ?? evaluated.find(e => e.verdictTone === 'recommended')
    ?? evaluated[0];

  const hudBudgetGap = budget != null && hudActive?.totalCost != null
    ? roundMoney(budget - hudActive.totalCost)
    : null;
  const hudBudgetUtilPct = budget && budget > 0 && hudActive?.totalCost != null
    ? Math.min(100, Math.max(0, (hudActive.totalCost / budget) * 100))
    : null;

  const aiConclusion = useMemo(() => {
    const base = evaluated[0];
    if (!base) return '请选择基准材料开始比选。';
    const rec = evaluated.find(e => e.verdictTone === 'recommended');
    if (complianceStats.fireVetoes.length === evaluated.length) {
      return `全部方案触碰「${activeScenario.shortLabel}」防火红线，禁止选用。`;
    }
    if (rec && rec.deltaCost != null && rec.deltaPct != null) {
      const vetoNote = complianceStats.fireVetoes.length
        ? `（已拦截 ${complianceStats.fireVetoes.map(v => v.card.sku).join('/')} 防火红线）`
        : '';
      return `推荐 ${rec.card.name} (${rec.activeFormat.label} · ${rec.activeFinish.label})：实买 ${rec.boxes} 单位省 ${formatMoneyFast(Math.abs(rec.deltaCost))} (-${Math.abs(rec.deltaPct).toFixed(1)}%)${vetoNote}，大货前核 GB 8624 报告。`;
    }
    return `以 ${base.card.name} 为基准，请核验防火报告后定板。`;
  }, [evaluated, complianceStats, activeScenario]);

  const setAsBaseline = (id: string) => setSelectedIds(prev => [id, ...prev.filter(x => x !== id)]);
  const removeColumn = (id: string) => setSelectedIds(prev => prev.length > 2 ? prev.filter(x => x !== id) : prev);
  const addCandidate = (id: string) => {
    setSelectedIds(prev => (prev.includes(id) || prev.length >= 4) ? prev : [...prev, id]);
    setPickerOpen(false);
  };

  // Add Architectural Sticky Note to Infinite Canvas
  const addCanvasNote = () => {
    const idx = notes.length;
    const sp = nodePositions.spatial ?? { x: 40, y: 20 };
    const newNote: CanvasNoteNode = {
      id: `note-${Date.now()}`,
      tone: idx % 2 === 0 ? 'warm' : 'slate',
      title: `审图批注 #0${idx + 1}`,
      body: `${hudActive?.card.name ?? '当前方案'}：需向厂商索取 GB 8624 燃烧检测报告及批次色号确认。`,
      x: snapVal(sp.x + SPATIAL_NODE_W + 36, snapGrid),
      y: snapVal(sp.y + idx * 186, snapGrid),
    };
    setNotes(prev => [...prev, newNote]);
  };

  // Pin Focused Material's CAD Detail Cross-Section Node to Infinite Canvas
  const pinFocusedDetailNode = () => {
    const det = hudActive?.detail;
    if (!det) return;
    if (detailNodes.some(d => d.detailId === det.id)) return;
    const sp = nodePositions.spatial ?? { x: 40, y: 20 };
    setDetailNodes(prev => [
      ...prev,
      {
        id: `det-${det.id}-${Date.now()}`,
        detailId: det.id,
        linkedCardId: hudActive?.card.id,
        x: snapVal(sp.x + SPATIAL_NODE_W + 36, snapGrid),
        y: snapVal(sp.y + 190 + prev.length * 236, snapGrid),
      },
    ]);
  };

  // Cursor-centered Mouse-Wheel Zoom on Infinite Canvas
  const handleCanvasWheel = (e: React.WheelEvent<HTMLElement>) => {
    if (presentationMode) return;
    const target = e.target as HTMLElement;
    if (target.closest('.mcb-picker-popover, textarea')) return;
    e.preventDefault();
    const rect = canvasViewportRef.current?.getBoundingClientRect();
    if (!rect) return;
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    const delta = e.deltaY < 0 ? 1.09 : 0.92;
    const nextZoom = Math.min(1.75, Math.max(0.45, Number((zoom * delta).toFixed(3))));
    const ratio = nextZoom / zoom;
    setPan(prev => ({
      x: Math.round(mx - (mx - prev.x) * ratio),
      y: Math.round(my - (my - prev.y) * ratio),
    }));
    setZoom(nextZoom);
  };

  // Pan empty canvas
  const beginCanvasPan = (e: React.PointerEvent<HTMLElement>) => {
    if (presentationMode) return;
    if ((e.target as HTMLElement).closest('.mcb-canvas-node, .mcb-canvas-hud, .mcb-seam-loupe, .mcb-minimap')) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setPanning(true);
    dragSessionRef.current = {
      kind: 'pan',
      startClientX: e.clientX,
      startClientY: e.clientY,
      origX: pan.x,
      origY: pan.y,
    };
  };

  // Free-drag any canvas node (Spatial Twin, Material Card, Sticky Note, Detail CAD Card)
  const beginEntityDrag = (
    kind: 'node' | 'note' | 'detail',
    id: string,
    origX: number,
    origY: number,
    e: React.PointerEvent<HTMLElement>,
  ) => {
    if (presentationMode) return;
    if ((e.target as HTMLElement).closest('button, input, textarea, a')) return;
    e.stopPropagation();
    setDraggingNodeId(id);
    if (kind === 'node' && id !== 'spatial') setFocusedColId(id);
    dragSessionRef.current = {
      kind,
      nodeId: id,
      startClientX: e.clientX,
      startClientY: e.clientY,
      origX,
      origY,
    };

    const onMove = (ev: PointerEvent) => {
      const s = dragSessionRef.current;
      if (!s || !s.nodeId) return;
      const nx = snapVal(s.origX + (ev.clientX - s.startClientX) / zoom, snapGrid);
      const ny = snapVal(s.origY + (ev.clientY - s.startClientY) / zoom, snapGrid);
      if (s.kind === 'node') {
        setNodePositions(prev => ({ ...prev, [s.nodeId!]: { x: nx, y: ny } }));
      } else if (s.kind === 'note') {
        setNotes(prev => prev.map(n => n.id === s.nodeId ? { ...n, x: nx, y: ny } : n));
      } else if (s.kind === 'detail') {
        setDetailNodes(prev => prev.map(d => d.id === s.nodeId ? { ...d, x: nx, y: ny } : d));
      }
    };
    const onUp = () => {
      dragSessionRef.current = null;
      setDraggingNodeId(null);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const s = dragSessionRef.current;
    if (!s || s.kind !== 'pan') return;
    setPan({
      x: Math.round(s.origX + (e.clientX - s.startClientX)),
      y: Math.round(s.origY + (e.clientY - s.startClientY)),
    });
  };

  const handleCanvasPointerUp = () => {
    if (dragSessionRef.current?.kind === 'pan') {
      dragSessionRef.current = null;
      setPanning(false);
    }
  };

  // Interactive Minimap click-to-jump
  const handleMinimapClick = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const rx = (e.clientX - rect.left) / rect.width;
    const ry = (e.clientY - rect.top) / rect.height;
    const pad = 180;
    const worldMinX = canvasBounds.minX - pad;
    const worldMinY = canvasBounds.minY - pad;
    const worldW = canvasBounds.w + pad * 2;
    const worldH = canvasBounds.h + pad * 2;
    const targetWorldX = worldMinX + rx * worldW;
    const targetWorldY = worldMinY + ry * worldH;
    setPan({
      x: Math.round(viewportSize.w / 2 - targetWorldX * zoom),
      y: Math.round(viewportSize.h / 2 - targetWorldY * zoom),
    });
  };

  const exportEvidenceHtml = () => {
    const html = generateEvidenceHtml({
      title: `${studyName} (v${studyRevision})`,
      scopeLabel,
      scenarioLabel: activeScenario.label,
      scenarioCodeRef: activeScenario.fireCodeRef,
      areaM2: activeAreaM2,
      evaluated,
      headline: aiConclusion,
      footnotes: footnotes.list,
    });
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = `材研-无限画布比选-${domain === 'floor' ? '地面' : '墙面'}-v${studyRevision}.html`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(href), 5000);
  };

  const availableToAdd = allPool.filter(c => !selectedIds.includes(c.id));

  // Derive live 2D/3D spatial preview material bindings from focused card
  const defaultFloorPreview = studyFloorCards[0];
  const spatialFloorColor = domain === 'floor' ? (hudActive?.activeFinish.color ?? '#7E8C9A') : (defaultFloorPreview?.color ?? '#7E8C9A');
  const spatialFloorGrain = domain === 'floor' ? (hudActive?.activeFinish.grain ?? 'matte') : 'matte';
  const spatialFloorFormat = domain === 'floor' ? (hudActive?.activeFormat.label ?? '600×600') : (defaultFloorPreview?.spec || '600×600');
  const spatialFloorName = domain === 'floor' ? (hudActive?.card.name ?? '地面主材') : (defaultFloorPreview?.name ?? '地面基准砖');

  const spatialWallColor = domain === 'wall' ? (hudActive?.activeFinish.color ?? activeWallColor) : activeWallColor;
  const spatialWallName = domain === 'wall' ? (hudActive?.card.name ?? activeWallName) : activeWallName;
  const spatialWallCat = domain === 'wall'
    ? (hudActive?.card.materialType.includes('木') ? 'wood' : hudActive?.card.materialType.includes('砖') ? 'tile' : 'paint')
    : activeWallCategory;

  const spatialPos = nodePositions.spatial ?? { x: 40, y: 20 };
  const spatialAnchorX = spatialPos.x + SPATIAL_NODE_W / 2;
  const spatialAnchorY = spatialPos.y + SPATIAL_NODE_H;

  const seamBase = evaluated[0];
  const seamComp = (hudActive && seamBase && hudActive.card.id !== seamBase.card.id) ? hudActive : (evaluated[1] ?? evaluated[0]);

  // Minimap coordinate mapping
  const mmPad = 180;
  const mmMinX = canvasBounds.minX - mmPad;
  const mmMinY = canvasBounds.minY - mmPad;
  const mmW = canvasBounds.w + mmPad * 2;
  const mmH = canvasBounds.h + mmPad * 2;
  const vpWorldX = -pan.x / zoom;
  const vpWorldY = -pan.y / zoom;
  const vpWorldW = viewportSize.w / zoom;
  const vpWorldH = viewportSize.h / zoom;

  return (
    <div className={`mcb-overlay ${presentationMode ? 'is-presentation' : ''}`} role="region" aria-label="材研无限画布选材与空间比选台">
      {/* Unified Home-Style Top Bar */}
      {!presentationMode ? (
        <header className="mcb-topbar no-print">
          <div className="mcb-top-left">
            <button type="button" className="mcb-back-btn" onClick={onClose}>
              <ArrowLeft size={16} />返回算量
            </button>
            <span className="mcb-sep" />
            <div className="mcb-nav-pills" role="group" aria-label="对比类别">
              <button type="button" className={domain === 'floor' ? 'active' : ''} onClick={() => switchDomain('floor')}>
                <Layers size={15} />地面
              </button>
              <button type="button" className={domain === 'wall' ? 'active is-warm' : ''} onClick={() => switchDomain('wall')}>
                <PaintBucket size={15} />墙面
              </button>
            </div>
            <div className="mcb-nav-pills" role="group" aria-label="面积口径">
              <button type="button" className={scope === 'zone' ? 'active' : ''} onClick={() => setScope('zone')}>
                {zoneName.split(' · ')[0]} · {(domain === 'floor' ? zoneFloorAreaM2 : zoneWallAreaM2).toFixed(1)}m²
              </button>
              <button type="button" className={scope === 'total' ? 'active' : ''} onClick={() => setScope('total')}>
                全空间 · {(domain === 'floor' ? totalFloorAreaM2 : totalWallAreaM2).toFixed(1)}m²
              </button>
            </div>
            <div className="mcb-nav-pills" role="group" aria-label="统一价格口径">
              <button
                type="button"
                className={globalTier === 'tier-std' ? 'active' : ''}
                onClick={() => {
                  setGlobalTier('tier-std');
                  setColChoices(prev => {
                    const next = { ...prev };
                    Object.keys(next).forEach(k => { if (next[k]?.tierId === 'tier-bulk') next[k] = { ...next[k], tierId: undefined }; });
                    return next;
                  });
                }}
              >
                参考价
              </button>
              <button
                type="button"
                className={globalTier === 'tier-bulk' ? 'active is-save' : ''}
                onClick={() => {
                  setGlobalTier('tier-bulk');
                  setColChoices(prev => {
                    const next = { ...prev };
                    Object.keys(next).forEach(k => { if (next[k]?.tierId === 'tier-std') next[k] = { ...next[k], tierId: undefined }; });
                    return next;
                  });
                }}
              >
                集采 -8%
              </button>
            </div>
          </div>

          <div className="mcb-controls">
            {onChangeUiPalette && (
              <div className="au-palette-bar" role="group" aria-label="切换建筑色系皮肤" data-testid="palette-switcher-canvas">
                {UI_PALETTES.map(p => (
                  <button
                    key={p.id}
                    type="button"
                    className={`au-pal-dot ${uiPalette === p.id ? 'is-active' : ''}`}
                    data-testid={`palette-dot-${p.id}`}
                    title={`${p.name} · ${p.en}`}
                    aria-label={`切换色系：${p.name}`}
                    aria-pressed={uiPalette === p.id}
                    onClick={() => onChangeUiPalette(p.id)}
                    style={{ '--pal-swatch': p.swatch, '--pal-ring': p.ring } as React.CSSProperties}
                  >
                    <i />
                  </button>
                ))}
              </div>
            )}

            <div className="mcb-picker-anchor">
              <button
                type="button"
                className="mcb-ghost-btn"
                disabled={selectedIds.length >= 4 || !availableToAdd.length}
                onClick={() => { setMoreMenuOpen(false); setPickerOpen(v => !v); }}
              >
                <Plus size={13} />加选 ({selectedIds.length}/4)
              </button>
              {pickerOpen && (
                <div className="mcb-picker-popover" role="listbox" aria-label="选择材料加入画布">
                  <div className="mcb-picker-head">
                    <span>添加材料样本（最多 4 项）</span>
                    <button type="button" onClick={() => setPickerOpen(false)} aria-label="关闭"><X size={13} /></button>
                  </div>
                  <div className="mcb-picker-list">
                    {availableToAdd.map(c => (
                      <button key={c.id} type="button" onClick={() => addCandidate(c.id)}>
                        <span className="mcb-mini-sw" style={{ background: c.color }} />
                        <span>
                          <b>{c.brand} · {c.name}</b>
                          <small>{c.unitPrice != null ? `¥${c.unitPrice}/m²` : c.priceRangeNote || '需询价'}</small>
                        </span>
                        <span className={`mcb-src-tag ${c.sourceKind === 'official_catalog' ? 'is-official' : ''}`}>
                          {c.sourceKind === 'official_catalog' ? '官方' : c.sourceKind === 'wall_library' ? '墙面' : '项目'}
                        </span>
                      </button>
                    ))}
                    {!officialLoaded && domain === 'floor' && <p className="mcb-picker-empty">读取官方目录…</p>}
                  </div>
                </div>
              )}
            </div>

            {/* Quiet Overflow Drawer ("更多 ▾") — cuts top bar clutter in half! */}
            <div className="mcb-picker-anchor">
              <button
                type="button"
                className={`mcb-ghost-btn ${moreMenuOpen ? 'is-active' : ''}`}
                data-testid="more-tools-btn"
                onClick={() => { setPickerOpen(false); setMoreMenuOpen(v => !v); }}
              >
                <MoreHorizontal size={14} />工具
              </button>
              {moreMenuOpen && (
                <div className="mcb-more-popover" role="menu" aria-label="更多画布工具">
                  <button type="button" onClick={() => { addCanvasNote(); setMoreMenuOpen(false); }}>
                    <StickyNote size={13} /><span>添加审图批注便签</span>
                  </button>
                  <button type="button" onClick={() => { pinFocusedDetailNode(); setMoreMenuOpen(false); }}>
                    <Ruler size={13} /><span>钉入节点构造详图 ({hudActive?.detail.code})</span>
                  </button>
                  <button type="button" onClick={() => { setSeamOpen(v => !v); setMoreMenuOpen(false); }}>
                    <SlidersHorizontal size={13} /><span>{seamOpen ? '关闭零间隙拼缝' : '零间隙材质拼缝比对'}</span>
                  </button>
                  {domain === 'floor' && (
                    <button type="button" onClick={() => { setShow3DSwatch(v => !v); setMoreMenuOpen(false); }}>
                      <Box size={13} /><span>{show3DSwatch ? '切回 2D 实物小样' : '切换 3D 交互小样'}</span>
                    </button>
                  )}
                  {onToggleUiSkin && (
                    <button type="button" data-testid="skin-toggle-canvas" onClick={() => { onToggleUiSkin(); setMoreMenuOpen(false); }}>
                      <Layers size={13} /><span>切换材质：{uiSkin === 'liquid-glass' ? '液态玻璃 → 图纸' : uiSkin === 'drawing-sheet' ? '图纸 → 新拟态' : '新拟态 → 液态玻璃'}</span>
                    </button>
                  )}
                  {onChangeUiPalette && (
                    <div className="mcb-more-palette-section">
                      <span className="mcb-more-palette-title">建筑色系皮肤</span>
                      <div className="mcb-more-palette-list">
                        {UI_PALETTES.map(p => (
                          <button
                            key={p.id}
                            type="button"
                            className={uiPalette === p.id ? 'is-picked' : ''}
                            onClick={() => { onChangeUiPalette(p.id); setMoreMenuOpen(false); }}
                          >
                            <span className="mcb-pal-chip-dot" style={{ background: p.swatch }} />
                            <span>{p.name}</span>
                            <small>{p.en}</small>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            <button type="button" className="mcb-present-btn" onClick={() => { setPickerOpen(false); setMoreMenuOpen(false); resetCanvasLayout(); setPresentationMode(true); }}>
              <MonitorPlay size={13} />汇报
            </button>
          </div>
        </header>
      ) : (
        <div className="mcb-present-floating no-print">
          <span>AURORA // 汇报视图</span>
          <button type="button" onClick={() => window.print()}><Printer size={13} />PDF</button>
          <button type="button" onClick={exportEvidenceHtml}><FileCode2 size={13} />HTML</button>
          <button type="button" className="is-exit" onClick={() => setPresentationMode(false)}><X size={13} />退出</button>
        </div>
      )}

      {/* Main Split Workspace: Left = Infinite Architectural Canvas | Right = Compliance Artifact */}
      <div className="mcb-workspace" data-testid="compare-evidence-sheet">
        <section
          ref={canvasViewportRef}
          className={`mcb-canvas-viewport ${panning ? 'is-panning' : ''}`}
          aria-label="无限画布空间选材台"
          style={{
            backgroundPosition: `${pan.x}px ${pan.y}px, ${pan.x}px ${pan.y}px, ${pan.x}px ${pan.y}px, ${pan.x}px ${pan.y}px`,
            backgroundSize: `${160 * zoom}px ${160 * zoom}px, ${160 * zoom}px ${160 * zoom}px, ${40 * zoom}px ${40 * zoom}px, ${40 * zoom}px ${40 * zoom}px`,
          }}
          onWheel={handleCanvasWheel}
          onPointerDown={beginCanvasPan}
          onPointerMove={handleCanvasPointerMove}
          onPointerUp={handleCanvasPointerUp}
          onPointerCancel={handleCanvasPointerUp}
        >
          {/* Architectural Top Coordinate Bar */}
          <div className="mcb-ruler-top" aria-hidden="true">
            <span>INFINITE CANVAS // {studyName} · {scopeLabel}</span>
            <span className="tabular-nums">
              XY ({pan.x}, {pan.y}) · {Math.round(zoom * 100)}% · 节点 {1 + evaluated.length + notes.length + detailNodes.length}
            </span>
          </div>
          <div className="mcb-corner-mark is-tl" aria-hidden="true" />
          <div className="mcb-corner-mark is-tr" aria-hidden="true" />
          <div className="mcb-corner-mark is-bl" aria-hidden="true" />
          <div className="mcb-corner-mark is-br" aria-hidden="true" />

          {/* Infinite World Plane */}
          <div
            className="mcb-canvas-world"
            style={{
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
            }}
          >
            {/* Pure 90° Orthogonal Architectural Leader Lines + 2.5px Ink Dot Terminators */}
            <svg className="mcb-tether-layer" width="1" height="1" style={{ overflow: 'visible' }} aria-hidden="true">
              {evaluated.map((ev, idx) => {
                const p = nodePositions[ev.card.id] ?? { x: 0, y: 426 };
                const tx = p.x + CARD_NODE_W / 2;
                const ty = p.y;
                const railY = spatialAnchorY + 26;
                const isFocused = hudActive?.card.id === ev.card.id;
                const isRec = ev.verdictTone === 'recommended';
                const isVeto = ev.safety.fireStatus === 'hard_fail';
                const stroke = isVeto
                  ? '#A33025'
                  : (isFocused || isRec)
                    ? 'var(--la-draw-accent, #B5633A)'
                    : 'var(--la-draw-ink, #1C1C1C)';
                // Pure architectural 90-degree orthogonal leader!
                const orthoPath = `M ${spatialAnchorX} ${spatialAnchorY} V ${railY} H ${tx} V ${ty}`;
                return (
                  <g key={`wire-${ev.card.id}`}>
                    <path
                      d={orthoPath}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={isVeto || isFocused || isRec ? 1.25 : 0.65}
                      strokeOpacity={isVeto || isFocused || isRec ? 0.9 : 0.28}
                      strokeDasharray={isVeto ? '4 3' : undefined}
                    />
                    <circle cx={tx} cy={ty} r="2.5" fill={stroke} />
                    <text x={tx + 7} y={ty - 7} fill={stroke} fontSize="9.5" fontWeight="600" fontFamily="monospace" opacity={isFocused || isRec || isVeto ? 0.95 : 0.45}>
                      0{idx + 1}
                    </text>
                  </g>
                );
              })}

              {/* Orthogonal Leader from Pinned CAD Detail Nodes to their Material Card */}
              {detailNodes.map(dn => {
                const linkedPos = dn.linkedCardId ? nodePositions[dn.linkedCardId] : undefined;
                if (!linkedPos) return null;
                const sx = linkedPos.x + CARD_NODE_W;
                const sy = linkedPos.y + 80;
                const tx = dn.x;
                const ty = dn.y + 40;
                const midX = (sx + tx) / 2;
                return (
                  <g key={`det-wire-${dn.id}`}>
                    <path
                      d={`M ${sx} ${sy} H ${midX} V ${ty} H ${tx}`}
                      fill="none"
                      stroke="var(--la-draw-ink, #1C1C1C)"
                      strokeWidth="0.75"
                      strokeDasharray="4 3"
                      strokeOpacity="0.55"
                    />
                    <circle cx={tx} cy={ty} r="2.5" fill="var(--la-draw-ink, #1C1C1C)" />
                  </g>
                );
              })}

              <circle cx={spatialAnchorX} cy={spatialAnchorY} r="2.8" fill="var(--la-draw-ink, #1C1C1C)" />
            </svg>

            {/* NODE 00: HERO 2D PLAN + 3D ISOMETRIC SPATIAL TWIN */}
            <div
              className={`mcb-canvas-node mcb-spatial-node ${draggingNodeId === 'spatial' ? 'is-dragging' : ''}`}
              style={{ left: spatialPos.x, top: spatialPos.y, width: SPATIAL_NODE_W }}
              onPointerDown={e => beginEntityDrag('node', 'spatial', spatialPos.x, spatialPos.y, e)}
            >
              <SpatialRoomPreview
                zoneName={zoneName}
                polygon={zonePolygon}
                floorAreaM2={scope === 'zone' ? zoneFloorAreaM2 : totalFloorAreaM2}
                wallAreaM2={scope === 'zone' ? zoneWallAreaM2 : totalWallAreaM2}
                wallHeightM={wallHeightM}
                floorColor={spatialFloorColor}
                floorGrain={spatialFloorGrain}
                floorFormatLabel={spatialFloorFormat}
                floorName={spatialFloorName}
                floorImageUrl={domain === 'floor' ? hudActive?.card.imageUrl : defaultFloorPreview?.imageUrl}
                wallColor={spatialWallColor}
                wallName={spatialWallName}
                wallCategory={spatialWallCat}
                detailCode={hudActive?.detail.code ?? 'DT-FL-02'}
                detailName={hudActive?.detail.name ?? '金属平收口'}
                activeDomain={domain}
                fireVeto={hudActive?.safety.fireStatus === 'hard_fail'}
                fireVetoLabel={hudActive?.safety.hardBlockReason}
                viewMode={spatialViewMode}
                onChangeViewMode={setSpatialViewMode}
                uiPalette={uiPalette}
                activeSku={hudActive?.card.sku}
                activePriceText={hudActive?.totalCost != null ? formatMoneyFast(hudActive.totalCost) : undefined}
                activeDeltaText={hudActive?.deltaPct != null ? `${hudActive.deltaPct > 0 ? '+' : ''}${hudActive.deltaPct.toFixed(1)}%` : null}
                activeBoxes={hudActive?.boxes ?? null}
                budgetUtilPct={hudBudgetUtilPct}
              />
            </div>

            {/* MATERIAL SPECIMEN NODES */}
            {evaluated.map((ev, idx) => {
              const formats = defaultFormatsForCard(ev.card);
              const finishes = defaultFinishesForCard(ev.card);
              const choice = colChoices[ev.card.id] ?? {};
              const isFocused = hudActive?.card.id === ev.card.id;
              const blockedByFire = ev.safety.fireStatus === 'hard_fail';
              const canAdopt = domain === 'wall'
                ? !!onAdoptWall
                : !!onAdoptFloor && (!isConfirmedStudy || ev.card.sourceKind !== 'official_catalog');
              const pos = nodePositions[ev.card.id] ?? { x: 40 + idx * (CARD_NODE_W + CARD_GAP), y: 420 };

              return (
                <article
                  key={ev.card.id}
                  className={`mcb-canvas-node mcb-spec-col tone-${ev.verdictTone} ${isFocused ? 'is-focused' : ''} ${draggingNodeId === ev.card.id ? 'is-dragging' : ''}`}
                  style={{ left: pos.x, top: pos.y, width: CARD_NODE_W }}
                  onPointerMove={trackSpecular}
                  onClick={() => setFocusedColId(ev.card.id)}
                >
                  {/* 1. Precision Drag Header */}
                  <div className="mcb-col-top" onPointerDown={e => beginEntityDrag('node', ev.card.id, pos.x, pos.y, e)}>
                    {!presentationMode && <GripHorizontal size={14} className="mcb-drag-grip" />}
                    <span className="mcb-col-num tabular-nums">0{idx + 1}</span>
                    <span className={`mcb-pill tone-${ev.verdictTone}`}>{ev.verdictLabel}</span>
                    {!presentationMode && (
                      <div className="mcb-col-tools no-print" onClick={e => e.stopPropagation()}>
                        {idx > 0 && <button type="button" onClick={() => setAsBaseline(ev.card.id)}>基准</button>}
                        {evaluated.length > 2 && (
                          <button type="button" aria-label={`移除 ${ev.card.name}`} onClick={() => removeColumn(ev.card.id)}><X size={12} /></button>
                        )}
                      </div>
                    )}
                  </div>

                  {/* 2. Large Unified Square Material Swatch with Proportional Scaled Tile Joint Lines & Directional Side-Light */}
                  <div className="mcb-swatch-stage">
                    {show3DSwatch && ev.card.imageUrl && !presentationMode ? (
                      <Suspense fallback={<div className="mcb-swatch-2d" style={{ background: ev.activeFinish.color }} />}>
                        <div className="mcb-swatch-3d-wrap">
                          <MaterialSwatch3D imageUrl={ev.card.imageUrl} name={ev.card.name} color={ev.activeFinish.color} />
                        </div>
                      </Suspense>
                    ) : (
                      <div className="mcb-swatch-2d" style={{ background: ev.activeFinish.color }}>
                        {ev.card.imageUrl && ev.activeFinish.id === finishes[0].id ? (
                          <img src={ev.card.imageUrl} alt={ev.card.name} onError={e => { e.currentTarget.hidden = true; }} />
                        ) : null}
                        {/* Proportional Scaled Tile Joint Overlay + Directional Side-Light Shading */}
                        <svg className="mcb-grain" viewBox="0 0 200 200" preserveAspectRatio="none" aria-hidden="true">
                          <defs>
                            <linearGradient id={`sw-lit-${idx}`} x1="0" y1="0" x2="1" y2="1">
                              <stop offset="0%" stopColor="rgba(255,255,255,0.18)" />
                              <stop offset="52%" stopColor="rgba(255,255,255,0)" />
                              <stop offset="100%" stopColor="rgba(20,20,20,0.14)" />
                            </linearGradient>
                            <pattern id={`sw-p-${idx}-${ev.activeFinish.grain}`} width="16" height="16" patternUnits="userSpaceOnUse">
                              {ev.activeFinish.grain === 'speckle' ? (
                                <>
                                  <circle cx="4" cy="5" r="1.1" fill="rgba(255,255,255,0.4)" />
                                  <circle cx="11" cy="12" r="1" fill="rgba(23,28,34,0.28)" />
                                </>
                              ) : ev.activeFinish.grain === 'wood' ? (
                                <path d="M0 5 Q8 3 16 5 M0 13 Q8 15 16 13" stroke="rgba(23,28,34,0.22)" strokeWidth="0.8" fill="none" />
                              ) : (
                                <circle cx="8" cy="8" r="0.6" fill="rgba(255,255,255,0.18)" />
                              )}
                            </pattern>
                          </defs>
                          <rect width="200" height="200" fill={`url(#sw-p-${idx}-${ev.activeFinish.grain})`} />
                          <rect width="200" height="200" fill={`url(#sw-lit-${idx})`} />
                          {ev.activeFinish.grain === 'gloss' && (
                            <polygon points="0,0 92,0 26,200 0,200" fill="rgba(255,255,255,0.34)" />
                          )}
                          {/* Real proportional tile seam lines with recessed grout shadow + sunlit chamfer highlight */}
                          {domain === 'floor' && (/750/.test(ev.activeFormat.label) ? (
                            <>
                              <g stroke="rgba(255,255,255,0.28)" strokeWidth="0.7" transform="translate(0, 1)">
                                <line x1="0" y1="132" x2="200" y2="132" />
                              </g>
                              <g stroke="rgba(22,24,28,0.34)" strokeWidth="0.9">
                                <line x1="0" y1="132" x2="200" y2="132" />
                              </g>
                            </>
                          ) : /1200/.test(ev.activeFormat.label) ? (
                            <>
                              <g stroke="rgba(255,255,255,0.26)" strokeWidth="0.65" transform="translate(0.9, 0.9)">
                                <line x1="0" y1="100" x2="200" y2="100" />
                                <line x1="100" y1="0" x2="100" y2="100" />
                                <line x1="50" y1="100" x2="50" y2="200" />
                                <line x1="150" y1="100" x2="150" y2="200" />
                              </g>
                              <g stroke="rgba(22,24,28,0.34)" strokeWidth="0.9">
                                <line x1="0" y1="100" x2="200" y2="100" />
                                <line x1="100" y1="0" x2="100" y2="100" />
                                <line x1="50" y1="100" x2="50" y2="200" />
                                <line x1="150" y1="100" x2="150" y2="200" />
                              </g>
                            </>
                          ) : (
                            <>
                              <g stroke="rgba(255,255,255,0.24)" strokeWidth="0.65" transform="translate(0.85, 0.85)">
                                <line x1="66.6" y1="0" x2="66.6" y2="200" />
                                <line x1="133.3" y1="0" x2="133.3" y2="200" />
                                <line x1="0" y1="66.6" x2="200" y2="66.6" />
                                <line x1="0" y1="133.3" x2="200" y2="133.3" />
                              </g>
                              <g stroke="rgba(22,24,28,0.32)" strokeWidth="0.9">
                                <line x1="66.6" y1="0" x2="66.6" y2="200" />
                                <line x1="133.3" y1="0" x2="133.3" y2="200" />
                                <line x1="0" y1="66.6" x2="200" y2="66.6" />
                                <line x1="0" y1="133.3" x2="200" y2="133.3" />
                              </g>
                            </>
                          ))}
                        </svg>
                        {blockedByFire && (
                          <div className="mcb-swatch-veto-stamp">FIRE VETO // 防火禁选</div>
                        )}
                      </div>
                    )}
                    <div className="mcb-swatch-ruler-meta tabular-nums" aria-hidden="true">
                      <span>0</span>
                      <span>100</span>
                      <span>200</span>
                      <span>300 mm · {ev.activeFormat.label}</span>
                    </div>
                  </div>

                  {/* 3. Monochromatic Architectural Identity */}
                  <div className="mcb-identity">
                    <div className="mcb-card-name">
                      <span>{ev.card.name}</span>
                      {ev.verdictTone === 'recommended' && <span className="mcb-rec-star" title="推荐平替">★</span>}
                    </div>
                    <div className="mcb-card-sub">
                      <span>{ev.card.brand} · {ev.activeFormat.label} mm · {ev.activeFinish.label}</span>
                      {(footnotes.perCardNums[ev.card.id] ?? []).slice(0, 1).map(num => {
                        const fn = footnotes.list.find(f => f.num === num);
                        return fn?.url ? (
                          <a key={num} href={fn.url} target="_blank" rel="noreferrer" className="mcb-src-mini" onClick={e => e.stopPropagation()}>
                            [{num}] <ExternalLink size={10} />
                          </a>
                        ) : null;
                      })}
                    </div>
                  </div>

                  {/* 4. Architectural Light-300 Tabular Price + Quiet Savings */}
                  <div className="mcb-cost-block">
                    <div className="mcb-price-row">
                      <strong className={`mcb-hero-price tabular-nums ${ev.totalCost == null ? 'is-pending' : ''}`} data-testid={`compare-col-total-${idx}`}>
                        {ev.totalCost != null ? (
                          <>
                            <span className="mcb-currency">¥</span>
                            <span>{formatPriceParts(ev.totalCost).num}</span>
                          </>
                        ) : '待补价'}
                      </strong>
                      {idx === 0 ? (
                        <span className="mcb-delta-chip is-base">基准</span>
                      ) : ev.deltaCost != null && ev.deltaPct != null ? (
                        <span className={`mcb-delta-chip tabular-nums ${ev.deltaCost < 0 ? 'is-save' : 'is-up'}`}>
                          {ev.deltaCost < 0 ? <ArrowDownRight size={12} /> : <ArrowUpRight size={12} />}
                          {ev.deltaPct > 0 ? `+${ev.deltaPct.toFixed(1)}%` : `${ev.deltaPct.toFixed(1)}%`}
                        </span>
                      ) : null}
                    </div>
                    <div className="mcb-telemetry-line tabular-nums">
                      <span>{ev.boxes != null ? `${ev.boxes} 箱 · ${ev.purchaseM2?.toFixed(1)} m²` : '包装待核'}</span>
                      <span>{ev.effectiveUnitPrice != null ? `¥${ev.effectiveUnitPrice.toFixed(0)}/m²` : '待询价'}</span>
                    </div>
                    {/* RON DESIGN Micro Vertical Hairline Cost Sparkline (18 ticks scaled to relative cost ratio) */}
                    <div className={`mcb-mini-bars tone-${ev.verdictTone}`} aria-hidden="true">
                      {Array.from({ length: 18 }, (_, bIdx) => {
                        const activeCount = Math.max(2, Math.round((ev.costBarPct / 100) * 18));
                        const isLit = bIdx < activeCount;
                        const hPct = 28 + Math.round((bIdx / 17) * 72);
                        return <span key={bIdx} className={isLit ? 'is-lit' : ''} style={{ height: `${hPct}%` }} />;
                      })}
                    </div>
                  </div>

                  {/* 4b. Swiss-Grid Architectural Physical Spec Strip (Always visible in Edit & Presentation Mode) */}
                  <div className="mcb-swiss-specs tabular-nums" aria-label="关键物理参数对照">
                    <div className="mcb-swiss-cell">
                      <span>厚度</span>
                      <b title={ev.activeFormat.thickness || '常规'}>{(ev.activeFormat.thickness || '常规').replace(/（.*?）|\(.*?\)/g, '').trim() || '常规'}</b>
                    </div>
                    <div className="mcb-swiss-cell">
                      <span>防火 / {domain === 'floor' ? '防滑' : '材质'}</span>
                      <b className={`gate-${ev.safety.fireStatus === 'hard_fail' ? 'hard_fail' : ev.safety.slipStatus === 'hard_fail' ? 'hard_fail' : ev.safety.summaryLevel}`}>
                        {ev.safety.fireClass === 'unknown' ? '待核' : `${ev.safety.fireClass}级`}
                        {' · '}
                        {domain === 'floor' ? (ev.activeFinish.slipGrade === 'unknown' ? '待测' : ev.activeFinish.slipGrade) : ev.card.materialType.slice(0, 3)}
                      </b>
                    </div>
                    <div className="mcb-swiss-cell">
                      <span>收口做法</span>
                      <b>{ev.detail.code}</b>
                    </div>
                  </div>

                  {presentationMode && (
                    <p className="mcb-present-note">{ev.card.wearAndJoint}</p>
                  )}

                  {/* 5. Click-to-Edit Spec Disclosure (Zero Default Chip Clutter!) */}
                  {!presentationMode && (
                    <div className="mcb-disclosure-wrap no-print" onClick={e => e.stopPropagation()}>
                      <button
                        type="button"
                        className={`mcb-spec-summary-btn ${editingCardId === ev.card.id ? 'is-open' : ''}`}
                        data-testid={`spec-edit-toggle-${idx}`}
                        aria-expanded={editingCardId === ev.card.id}
                        onClick={() => setEditingCardId(cur => cur === ev.card.id ? null : ev.card.id)}
                      >
                        <span className="tabular-nums">{ev.activeFormat.label} · {ev.activeFinish.label} · {ev.detail.code}</span>
                        <span className="mcb-spec-edit-cue">调整 <ChevronDown size={12} /></span>
                      </button>

                      {editingCardId === ev.card.id && (
                        <div className="mcb-controls-stack">
                          {formats.length > 1 && (
                            <div className="mcb-ctrl-row">
                              <span className="mcb-ctrl-k">规格</span>
                              <div className="mcb-seg-group" role="group" aria-label={`${ev.card.name} 规格`}>
                                {formats.map(f => (
                                  <button
                                    key={f.id}
                                    type="button"
                                    className={`mcb-seg-btn ${ev.activeFormat.id === f.id ? 'is-on' : ''}`}
                                    aria-pressed={ev.activeFormat.id === f.id}
                                    onClick={() => updateColChoice(ev.card.id, { formatId: f.id })}
                                  >
                                    {f.label}
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                          <div className="mcb-ctrl-row">
                            <span className="mcb-ctrl-k">表面</span>
                            <div className="mcb-seg-group" role="group" aria-label={`${ev.card.name} 表面工艺`}>
                              {finishes.map(fin => (
                                <button
                                  key={fin.id}
                                  type="button"
                                  className={`mcb-seg-btn ${ev.activeFinish.id === fin.id ? 'is-on' : ''} ${fin.isMirrorGloss && activeScenario.forbidMirrorGlare ? 'is-danger' : ''}`}
                                  aria-pressed={ev.activeFinish.id === fin.id}
                                  onClick={() => updateColChoice(ev.card.id, { finishId: fin.id })}
                                >
                                  {fin.label}
                                </button>
                              ))}
                            </div>
                          </div>
                          <div className="mcb-ctrl-row">
                            <span className="mcb-ctrl-k">单价</span>
                            <label className="mcb-custom-price-inline">
                              <span>¥</span>
                              <input
                                aria-label={`${ev.card.name} 手动录入单价`}
                                className="tabular-nums"
                                inputMode="decimal"
                                placeholder={ev.effectiveUnitPrice != null ? String(ev.effectiveUnitPrice) : '自填'}
                                value={choice.customPrice ?? ''}
                                onChange={e => updateColChoice(ev.card.id, { tierId: e.target.value.trim() ? 'tier-custom' : undefined, customPrice: e.target.value })}
                              />
                              <span>/m²</span>
                            </label>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* 6. Minimal Architectural Action Footer */}
                  {!presentationMode && (
                    <button
                      type="button"
                      className={`mcb-adopt-btn no-print ${blockedByFire ? 'is-veto' : ev.verdictTone === 'recommended' ? 'is-warm' : ''}`}
                      disabled={!canAdopt || blockedByFire}
                      onClick={e => {
                        e.stopPropagation();
                        if (blockedByFire) return;
                        if (domain === 'wall' && ev.card.applyToken) {
                          onAdoptWall?.(ev.card.applyToken);
                          onClose();
                        } else if (domain === 'floor') {
                          onAdoptFloor?.(ev.card);
                          onClose();
                        }
                      }}
                    >
                      {blockedByFire ? <><ShieldX size={15} />防火拦截</> : <><Check size={15} />采纳方案</>}
                    </button>
                  )}
                </article>
              );
            })}

            {/* PINNED ARCHITECTURAL DETAIL CAD NODES ON INFINITE CANVAS */}
            {detailNodes.map(dn => {
              const det = getDetailAssembly(dn.detailId);
              return (
                <div
                  key={dn.id}
                  data-testid="canvas-detail-node"
                  className={`mcb-canvas-node mcb-detail-node ${draggingNodeId === dn.id ? 'is-dragging' : ''}`}
                  style={{ left: dn.x, top: dn.y, width: DETAIL_W }}
                >
                  <div className="mcb-detail-head" onPointerDown={e => beginEntityDrag('detail', dn.id, dn.x, dn.y, e)}>
                    <GripHorizontal size={13} className="mcb-drag-grip" />
                    <span className="mcb-detail-code">{det.code} // 构造大样</span>
                    {!presentationMode && (
                      <button type="button" aria-label="移除构造大样" onClick={() => setDetailNodes(prev => prev.filter(x => x.id !== dn.id))}>
                        <X size={12} />
                      </button>
                    )}
                  </div>
                  <div className="mcb-detail-body">
                    <div className="mcb-detail-svg-box">
                      <DetailDiagram svgKey={det.svgKey} />
                    </div>
                    <div className="mcb-detail-name">{det.name}</div>
                    <div className="mcb-detail-meta tabular-nums">
                      <span>¥{det.unitPrice}/m · {det.packLengthM}m/根</span>
                      <span>{det.thicknessNote}</span>
                    </div>
                    <p className="mcb-detail-note">{det.constructionNote}</p>
                  </div>
                </div>
              );
            })}

            {/* FREEFORM ARCHITECTURAL STICKY NOTES ON INFINITE CANVAS */}
            {notes.map(note => (
              <div
                key={note.id}
                data-testid="canvas-note-node"
                className={`mcb-canvas-node mcb-note-node tone-${note.tone} ${draggingNodeId === note.id ? 'is-dragging' : ''}`}
                style={{ left: note.x, top: note.y, width: NOTE_W }}
              >
                <div className="mcb-note-head" onPointerDown={e => beginEntityDrag('note', note.id, note.x, note.y, e)}>
                  <GripHorizontal size={13} className="mcb-drag-grip" />
                  <span>{note.title}</span>
                  {!presentationMode && (
                    <div className="mcb-note-tools">
                      <button
                        type="button"
                        title="切换标签色"
                        onClick={() => setNotes(prev => prev.map(n => n.id === note.id ? { ...n, tone: n.tone === 'warm' ? 'slate' : n.tone === 'slate' ? 'alert' : 'warm' } : n))}
                      >●</button>
                      <button type="button" aria-label="删除便签" onClick={() => setNotes(prev => prev.filter(n => n.id !== note.id))}>
                        <X size={12} />
                      </button>
                    </div>
                  )}
                </div>
                <textarea
                  className="mcb-note-input"
                  aria-label={note.title}
                  value={note.body}
                  readOnly={presentationMode}
                  onChange={e => setNotes(prev => prev.map(n => n.id === note.id ? { ...n, body: e.target.value } : n))}
                />
              </div>
            ))}
          </div>

          {/* Floating Zero-Gap Optical Seam Loupe */}
          {seamOpen && seamBase && seamComp && (
            <div className="mcb-seam-loupe no-print" onPointerDown={e => e.stopPropagation()}>
              <div className="mcb-seam-head">
                <span>ZERO-GAP SEAM // 零间隙贴合对比</span>
                <button type="button" onClick={() => setSeamOpen(false)} aria-label="关闭拼缝预览"><X size={13} /></button>
              </div>
              <div className="mcb-seam-stage">
                <div className="mcb-seam-right" style={{ background: seamComp.activeFinish.color }}>
                  <span>{seamComp.card.name} ({seamComp.activeFinish.label})</span>
                </div>
                <div className="mcb-seam-left" style={{ width: `${seamPct}%`, background: seamBase.activeFinish.color }}>
                  <span>{seamBase.card.name} ({seamBase.activeFinish.label})</span>
                </div>
              </div>
              <div className="mcb-seam-bar">
                <input
                  type="range"
                  min={12}
                  max={88}
                  value={seamPct}
                  aria-label="拖动拼缝分割线"
                  onChange={e => setSeamPct(Number(e.target.value))}
                />
                <span className="tabular-nums">{seamPct}% / {100 - seamPct}%</span>
              </div>
            </div>
          )}

          {/* Interactive Infinite Canvas Minimap (Click to Jump Camera) */}
          {!presentationMode && showMinimap && (
            <div className="mcb-minimap no-print" data-testid="canvas-minimap" onPointerDown={e => e.stopPropagation()}>
              <div className="mcb-minimap-head">
                <span>MINIMAP // 全图导航</span>
                <button type="button" onClick={() => setShowMinimap(false)} aria-label="隐藏小地图"><X size={11} /></button>
              </div>
              <svg
                viewBox={`${mmMinX} ${mmMinY} ${mmW} ${mmH}`}
                className="mcb-minimap-svg"
                onClick={handleMinimapClick}
                role="img"
                aria-label="无限画布实时缩略导航图"
              >
                {/* Spatial Twin rect */}
                <rect x={spatialPos.x} y={spatialPos.y} width={SPATIAL_NODE_W} height={SPATIAL_NODE_H} rx="18" fill="#46637F" fillOpacity="0.34" stroke="#46637F" strokeWidth="14" />
                {/* Material Cards */}
                {evaluated.map((ev, idx) => {
                  const p = nodePositions[ev.card.id] ?? { x: 40 + idx * (CARD_NODE_W + CARD_GAP), y: 420 };
                  const fill = ev.safety.fireStatus === 'hard_fail' ? '#A63429' : hudActive?.card.id === ev.card.id ? '#D9844E' : '#6A839B';
                  return <rect key={ev.card.id} x={p.x} y={p.y} width={CARD_NODE_W} height={CARD_NODE_H} rx="14" fill={fill} fillOpacity="0.65" />;
                })}
                {/* Notes & Detail Nodes */}
                {detailNodes.map(d => (
                  <rect key={d.id} x={d.x} y={d.y} width={DETAIL_W} height={DETAIL_H} rx="12" fill="#46637F" fillOpacity="0.55" />
                ))}
                {notes.map(n => (
                  <rect key={n.id} x={n.x} y={n.y} width={NOTE_W} height={NOTE_H} rx="12" fill="#D9844E" fillOpacity="0.55" />
                ))}
                {/* Live Viewport Camera Frame */}
                <rect
                  x={vpWorldX}
                  y={vpWorldY}
                  width={vpWorldW}
                  height={vpWorldH}
                  fill="rgba(217, 132, 78, 0.1)"
                  stroke="#D9844E"
                  strokeWidth="16"
                />
              </svg>
            </div>
          )}

          {/* Bottom-Left Infinite Canvas Control Dock */}
          {!presentationMode && (
            <div className="mcb-canvas-hud no-print" onPointerDown={e => e.stopPropagation()}>
              <button type="button" aria-label="缩小画布" onClick={() => setZoom(z => Math.max(0.45, Number((z - 0.1).toFixed(2))))}><Minus size={13} /></button>
              <span className="tabular-nums mcb-zoom-val">{Math.round(zoom * 100)}%</span>
              <button type="button" aria-label="放大画布" onClick={() => setZoom(z => Math.min(1.75, Number((z + 0.1).toFixed(2))))}><Plus size={13} /></button>
              <span className="mcb-canvas-hud-sep" />
              <button type="button" onClick={fitCanvasToView} title="自动缩放居中全部节点 (快捷键 0)">
                <Maximize2 size={12} />全览
              </button>
              <button type="button" onClick={resetCanvasLayout} title="标准横排构图 (快捷键 R)">
                <LayoutGrid size={12} />归位构图
              </button>
              <button type="button" onClick={applyOrbitLayout} title="建筑师工作台环绕构图">
                <Compass size={12} />环绕排布
              </button>
              <span className="mcb-canvas-hud-sep" />
              <button type="button" className={snapGrid ? 'is-on' : ''} onClick={() => setSnapGrid(v => !v)} title="切换 20px 磁吸网格对齐 (快捷键 G)">
                <Grid3x3 size={12} />磁吸
              </button>
              <button type="button" className={showMinimap ? 'is-on' : ''} onClick={() => setShowMinimap(v => !v)} title="展开或收起画布全图导航">
                小地图
              </button>
              <span className="mcb-canvas-tip">滚轮缩放 · 拖空白平移</span>
            </div>
          )}
        </section>

        {/* RIGHT RAIL: ARCHITECTURAL COMPLIANCE SCHEDULE MATRIX + DETAIL INDEX (做法表形式，细分隔线，无框) */}
        <aside className={`mcb-compliance-artifact status-${complianceStats.status}`} aria-label="规范符合度实时校核" data-testid="compliance-artifact">
          <div className="mcb-art-head">
            <div>
              <div className="mcb-art-kicker">SCHEDULE // 规范与做法表</div>
              <h3>规范符合度核验</h3>
            </div>
            <div className={`mcb-art-ring status-${complianceStats.status}`} aria-label="合规状态统计">
              {complianceStats.status === 'alert' ? (
                <ShieldX size={14} />
              ) : complianceStats.status === 'caution' ? (
                <ShieldAlert size={14} />
              ) : (
                <ShieldCheck size={14} />
              )}
              <span className="tabular-nums">{complianceStats.badgeLabel}</span>
            </div>
          </div>

          {/* RON DESIGN Editorial Light-300 KPI + 26-Bar Amber-to-Orange Sparkline + Circle/Triangle Audit Counters */}
          <div className="mcb-kpi-strip" data-testid="rail-kpi-strip">
            <div className="mcb-kpi-top">
              <div className="mcb-kpi-metric">
                <span className="mcb-kpi-label">
                  {hudActive?.deltaPct != null && hudActive.deltaPct < 0 ? '较基准降本幅度' : '预算占用进度'}
                </span>
                <strong className="mcb-kpi-val tabular-nums">
                  {hudActive?.deltaPct != null && hudActive.deltaPct < 0
                    ? `${Math.abs(hudActive.deltaPct).toFixed(1)}%`
                    : hudBudgetUtilPct != null
                      ? `${hudBudgetUtilPct.toFixed(1)}%`
                      : '0.0%'}
                </strong>
              </div>
              <div className="mcb-kpi-counters tabular-nums">
                <span className="mcb-kpi-cnt is-warn" title="待核检测报告项">
                  <i className="is-dot" />
                  <b>{String(complianceStats.needsReportCount + complianceStats.missingFire.length).padStart(2, '0')}</b>
                  <small>待核</small>
                </span>
                <span className={`mcb-kpi-cnt ${complianceStats.blockedCount > 0 ? 'is-risk' : ''}`} title="规范红线拦截项">
                  <i className="is-tri" />
                  <b>{String(complianceStats.blockedCount).padStart(2, '0')}</b>
                  <small>拦截</small>
                </span>
              </div>
            </div>
            <div className="mcb-kpi-bars" aria-hidden="true">
              {Array.from({ length: 26 }, (_, i) => {
                const ratio = hudActive?.deltaPct != null && hudActive.deltaPct < 0
                  ? Math.min(100, Math.abs(hudActive.deltaPct))
                  : (hudBudgetUtilPct ?? 36);
                const litBars = Math.max(4, Math.round((ratio / 100) * 26));
                const isLit = i < litBars;
                const hPct = 22 + Math.round(Math.pow(i / 25, 1.35) * 78);
                return <span key={i} className={isLit ? 'is-lit' : ''} style={{ height: `${hPct}%` }} />;
              })}
            </div>
          </div>

          {!presentationMode && (
            <div className="mcb-art-scenarios no-print" role="group" aria-label="空间消防场景">
              {SPACE_SAFETY_SCENARIOS.map(sc => (
                <button
                  key={sc.id}
                  type="button"
                  className={`mcb-sc-btn ${scenarioId === sc.id ? 'is-active' : ''} ${sc.minFireFloor === 'A' ? 'is-strict' : ''}`}
                  aria-pressed={scenarioId === sc.id}
                  onClick={() => setScenarioId(sc.id)}
                >
                  {sc.shortLabel}
                </button>
              ))}
            </div>
          )}

          <div className="mcb-art-rulebar">
            <span>防火 ≥ {domain === 'floor' ? activeScenario.minFireFloor : activeScenario.minFireWall}级</span>
            {domain === 'floor' && <span>防滑 ≥ {activeScenario.minSlipFloor}</span>}
            {activeScenario.forbidMirrorGlare && <span className="is-strict">禁镜面反光</span>}
          </div>
          <div className="mcb-art-coderef">{activeScenario.fireCodeRef}</div>

          {/* Architectural Matrix Table (Rows = Materials, Columns = Fire / Slip / Status symbols ✓ ? !) */}
          <div className="mcb-schedule-table" role="table" aria-label="材料规范核验矩阵">
            <div className="mcb-sch-row is-head" role="row">
              <span role="columnheader">编号 / 材料</span>
              <span role="columnheader">防火</span>
              <span role="columnheader">{domain === 'floor' ? '防滑' : '节点'}</span>
              <span role="columnheader">状态</span>
            </div>
            {evaluated.map((ev, idx) => {
              const sym = ev.safety.summaryLevel === 'blocked' ? '!' : ev.safety.summaryLevel === 'verified' ? '✓' : '?';
              return (
                <div
                  key={ev.card.id}
                  role="row"
                  className={`mcb-sch-row tone-${ev.safety.summaryLevel} ${hudActive?.card.id === ev.card.id ? 'is-focused' : ''}`}
                  data-testid={`artifact-row-${ev.card.sku}`}
                  onClick={() => setFocusedColId(ev.card.id)}
                >
                  <span className="mcb-sch-mat" role="cell">
                    <em className="tabular-nums">0{idx + 1}</em>
                    <b>{ev.card.name}</b>
                  </span>
                  <span className={`mcb-sch-cell gate-${ev.safety.fireStatus}`} role="cell">
                    {ev.safety.fireStatus === 'hard_fail' ? '✕ 否决' : `${ev.safety.fireClass}级`}
                  </span>
                  <span className={`mcb-sch-cell gate-${ev.safety.slipStatus}`} role="cell">
                    {domain === 'floor' ? ev.activeFinish.slipGrade : ev.detail.code.replace('DT-', '')}
                  </span>
                  <span className={`mcb-sch-sym level-${ev.safety.summaryLevel}`} role="cell" title={ev.safety.fireBadge}>
                    {sym}
                  </span>
                </div>
              );
            })}
          </div>

          {/* Hard Veto Architectural Redline Notes (only when triggered) */}
          {evaluated.some(e => e.safety.hardBlockReason) && (
            <div className="mcb-sch-veto-list">
              {evaluated.filter(e => e.safety.hardBlockReason).map(e => (
                <p key={e.card.id} className="mcb-art-veto-msg">! {e.card.name}：{e.safety.hardBlockReason}</p>
              ))}
            </div>
          )}

          {/* Architectural Detail Index Matching ⊖ on the 3D Axonometric Drawing */}
          {hudActive && (
            <div className="mcb-sch-detail">
              <div className="mcb-sch-detail-head">
                <span className="mcb-idx-circle">
                  <b>{hudActive.detail.code.replace('DT-', '')}</b>
                  <i>A-01</i>
                </span>
                <div>
                  <div className="mcb-sch-detail-title">{hudActive.detail.name}</div>
                  <div className="mcb-sch-detail-sub tabular-nums">¥{hudActive.detail.unitPrice}/m · {hudActive.detail.packLengthM}m/根 · {hudActive.detail.thicknessNote}</div>
                </div>
              </div>
              <div className="mcb-sch-detail-svg">
                <DetailDiagram svgKey={hudActive.detail.svgKey} />
              </div>
              <p className="mcb-sch-detail-note">{hudActive.detail.constructionNote}</p>
            </div>
          )}

          {/* Concise AI Decision Note */}
          <div className="mcb-art-verdict">
            <div className="mcb-art-verdict-k">NOTE // 选材纪要</div>
            <p>{aiConclusion}</p>
          </div>
        </aside>
      </div>

      {/* BOTTOM: DUAL SMOKED-UMBER GLASS PROGRESS & SHEET OUTPUT CARDS (RON DESIGN Signature!) */}
      <footer className="mcb-budget-hud mcb-hud-split" aria-label="工程图签与实时造价栏" data-testid="budget-hud">
        <div className="mcb-hud-card-main">
          <div className="mcb-hud-row-top">
            <div className="mcb-hud-group">
              <span className="mcb-hud-k">PROJECT / AREA</span>
              <strong className="mcb-hud-v tabular-nums">{scopeLabel} · {activeAreaM2.toFixed(2)} m²</strong>
            </div>

            <div className="mcb-hud-group">
              <span className="mcb-hud-k">BASELINE ({hudBaseline?.card.sku})</span>
              <strong className="mcb-hud-v tabular-nums">{hudBaseline?.totalCost != null ? formatMoneyFast(hudBaseline.totalCost) : '待补'}</strong>
            </div>

            <div className="mcb-hud-group is-focus">
              <span className="mcb-hud-k">ACTIVE SPEC · {hudActive?.card.name} ({hudActive?.activeFormat.label})</span>
              <div className="mcb-hud-inline">
                <strong className="mcb-hud-v is-warm tabular-nums" data-testid="hud-active-total">
                  {hudActive?.totalCost != null ? formatMoneyFast(hudActive.totalCost) : '待补价'}
                </strong>
                {hudActive?.deltaCost != null && hudActive.deltaPct != null && (
                  <span className={`mcb-hud-delta tabular-nums ${hudActive.deltaCost <= 0 ? 'is-save' : 'is-up'}`}>
                    {hudActive.deltaCost <= 0 ? `省 ${formatMoneyFast(Math.abs(hudActive.deltaCost))} (${hudActive.deltaPct.toFixed(1)}%)` : `+${formatMoneyFast(hudActive.deltaCost)}`}
                  </span>
                )}
              </div>
            </div>

            <div className="mcb-hud-group">
              <span className="mcb-hud-k">PROCUREMENT / BUDGET</span>
              <div className="mcb-hud-inline tabular-nums">
                <strong className="mcb-hud-v">{hudActive?.boxes != null ? `${hudActive.boxes} 箱` : '待核'}</strong>
                {budget != null && hudBudgetGap != null && (
                  <span className={`mcb-hud-gap ${hudBudgetGap < 0 ? 'is-over' : ''}`}>
                    {hudBudgetGap < 0 ? `超 ¥${Math.abs(hudBudgetGap).toFixed(0)}` : `余 ¥${hudBudgetGap.toFixed(0)}`}
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Glowing Hairline Budget & Savings Progress Rule (RON DESIGN "Planned progress" Track) */}
          <div className="mcb-hud-progress-wrap tabular-nums" aria-hidden="true">
            <div className="mcb-hud-progress-track">
              <div
                className={`mcb-hud-progress-fill ${hudBudgetGap != null && hudBudgetGap < 0 ? 'is-over' : ''}`}
                style={{ width: `${Math.max(8, Math.round(hudBudgetUtilPct ?? 32))}%` }}
              />
            </div>
            <div className="mcb-hud-progress-meta">
              <span>0%</span>
              <span>{hudBudgetUtilPct != null ? `预算占用 ${hudBudgetUtilPct.toFixed(1)}%` : '实时算量'}</span>
              <span>{budget != null ? `目标预算 ¥${budget.toLocaleString('zh-CN')}` : costBoundaryLabel.split(' · ')[0]}</span>
            </div>
          </div>
        </div>

        <div className="mcb-hud-card-output">
          <div className="mcb-hud-out-top">
            <span className="mcb-hud-k">SHEET OUTPUT · {costBoundaryLabel.split(' · ')[0]}</span>
            <span className="mcb-sheet-code tabular-nums">A-MAT-01 · v{studyRevision}</span>
          </div>
          <div className="mcb-hud-actions no-print">
            <button type="button" onClick={() => window.print()}><Printer size={13} />导出 PDF</button>
            <button type="button" onClick={exportEvidenceHtml}><FileCode2 size={13} />证据 HTML</button>
          </div>
        </div>
      </footer>
    </div>
  );
}
