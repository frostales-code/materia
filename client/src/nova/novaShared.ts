import type { CompareMaterialCard } from '@/MaterialCompareBoard';
import type { CatalogRow } from '@/PocCatalog';
import { fmtMoney } from '@/editions/fmt';

export type NovaCard = CompareMaterialCard;

export type NovaPaletteId = 'ember';

export interface NovaPaletteSpec {
  id: NovaPaletteId;
  label: string;
  subtitle: string;
  bg: string;
  swatches: [string, string];
  isDark: boolean;
}

export const NOVA_PALETTES: readonly NovaPaletteSpec[] = [
  { id: 'ember', label: '灰烬橙', subtitle: '深海蓝壳 · 制图纸张 · 信号橙与冰蓝正交机能', bg: '#eaeef3', swatches: ['#ff6b00', '#101a26'], isDark: false },
];

export const NOVA_PALETTE_STORAGE_KEY = 'aurora.nova.palette.v3';

export function resolveInitialPalette(): NovaPaletteId {
  return 'ember';
}

export const AUTHENTIC_TILE_COLORS: Record<string, string> = {
  'poc-tile-01': '#C6C5C0',
  'poc-tile-02': '#52565B',
  'poc-tile-03': '#8E9094',
  'poc-tile-04': '#B8B7B1',
  'poc-tile-05': '#3E4146',
  'poc-tile-06': '#E9E8E3',
};

export const JOINT_NOTES: Record<string, string> = {
  'poc-tile-01': '浅灰哑光通体肌理，2mm 密缝，空间明度高、百搭公区基准。',
  'poc-tile-02': '深灰哑光耐脏面，适合高频通行及预算强控区域，建议核实光反射率。',
  'poc-tile-03': '中灰细腻哑面，耐污与明度平衡佳，适合作为核心降本平替方案。',
  'poc-tile-04': '浅灰细颗粒防滑观感，质感丰富，适合门厅与重点接待面升级。',
  'poc-tile-05': '炭灰高密细面砖，重色沉稳高级，需配合充足照明。',
  'poc-tile-06': '白色样板待核报价与防污测试，暂不参与完整成本排序。',
};

/** Clean display for area input without false dirty state on 8-decimal floats. */
export function formatAreaDisplay(raw: string | null | undefined): string {
  if (raw == null || raw === '') return '';
  const n = Number(raw);
  if (!Number.isFinite(n)) return raw;
  return Number(n.toFixed(2)).toString();
}

const swatchCache = new Map<string, string>();
/** Generates a subtle mineral micro-grain texture dataURL when a card has only a hex color, for MaterialSwatch3D. */
export function ensureSwatchUrl(imageUrl: string | undefined, hexColor: string | undefined): string {
  if (imageUrl) return imageUrl;
  const hex = hexColor && /^#[\da-f]{6}$/i.test(hexColor) ? hexColor.toLowerCase() : '#8e9094';
  const hit = swatchCache.get(hex);
  if (hit) return hit;
  if (typeof document === 'undefined') return '';
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const img = ctx.createImageData(256, 256);
  let seed = (r * 73856093) ^ (g * 19349663) ^ (b * 83492791);
  for (let i = 0; i < img.data.length; i += 4) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const grain = ((seed >>> 24) / 255 - 0.5) * 14;
    img.data[i] = Math.max(0, Math.min(255, r + grain));
    img.data[i + 1] = Math.max(0, Math.min(255, g + grain));
    img.data[i + 2] = Math.max(0, Math.min(255, b + grain));
    img.data[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  ctx.strokeStyle = 'rgba(0,0,0,0.14)';
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, 254, 254);
  const url = canvas.toDataURL('image/png');
  swatchCache.set(hex, url);
  return url;
}

/** Per-zone honest estimate: whole boxes rounded up; unknown stays unknown (never ¥0). */
export function zoneEstimate(card: Pick<NovaCard, 'packSizeM2' | 'unitPrice'>, areaM2: number | null, wasteRate: number) {
  if (areaM2 == null || !Number.isFinite(areaM2) || areaM2 <= 0) return { boxes: null as number | null, purchase: null as number | null, cost: null as number | null };
  const pack = card.packSizeM2 && card.packSizeM2 > 0 ? card.packSizeM2 : null;
  if (!pack) return { boxes: null, purchase: null, cost: null };
  const boxes = Math.ceil((areaM2 * (1 + wasteRate)) / pack - 1e-9);
  const purchase = boxes * pack;
  const cost = card.unitPrice != null ? purchase * card.unitPrice : null;
  return { boxes, purchase, cost };
}

export const yuan = (v: number | null | undefined, digits = 0) =>
  v == null || !Number.isFinite(v) ? '待补价' : fmtMoney(v, digits);

export const BRIEF_PRESETS_BY_SURFACE: Record<'floor' | 'wall' | 'ceiling', string[]> = {
  floor: [
    '80元以内 · 浅灰哑光防滑平替',
    '微水泥 / 石材感 · A级防火',
    '门厅 · 颗粒面 R11 防滑升级',
    '大规格 600×1200 浅暖灰',
  ],
  wall: [
    '40元以内 · 哑光乳胶漆平替',
    '微水泥 / 艺术涂料 · A级防火',
    '木饰面护墙板 · 暖木质感',
    '600×1200 浅灰墙砖 · 防潮易洁',
  ],
  ceiling: [
    '60元以内 · 矿棉吸音板平替',
    '高吸声 NRC ≥ 0.70 · A级防火',
    '穿孔石膏吸音板 · 暗架模块',
    '金属铝扣板 · 600×600 模数',
  ],
};

export const BRIEF_PRESETS = BRIEF_PRESETS_BY_SURFACE.floor;

export function extractDominantAndCrop(file: File): Promise<{ dataUrl: string; hex: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('无法读取图片'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('图片解码失败'));
      img.onload = () => {
        const side = Math.min(img.naturalWidth, img.naturalHeight) * 0.78;
        const sx = (img.naturalWidth - side) / 2;
        const sy = (img.naturalHeight - side) / 2;
        const canvas = document.createElement('canvas');
        canvas.width = 360;
        canvas.height = 360;
        const ctx = canvas.getContext('2d')!;
        ctx.drawImage(img, sx, sy, side, side, 0, 0, 360, 360);
        const sample = ctx.getImageData(90, 90, 180, 180).data;
        let r = 0, g = 0, b = 0, count = 0;
        for (let i = 0; i < sample.length; i += 16) { r += sample[i]; g += sample[i + 1]; b += sample[i + 2]; count++; }
        const toHex = (v: number) => Math.round(v / Math.max(1, count)).toString(16).padStart(2, '0');
        resolve({ dataUrl: canvas.toDataURL('image/jpeg', 0.88), hex: `#${toHex(r)}${toHex(g)}${toHex(b)}` });
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

export function catalogToCard(row: CatalogRow, version: string): NovaCard {
  const firstQuote = row.quotes[0];
  const unitPrice = firstQuote?.unitPrice ? Number(firstQuote.unitPrice) : null;
  const isMineral = row.family.category === 'tile' || row.family.category === 'stone';
  const colorByCat: Record<string, string> = { tile: '#9B9C98', stone: '#B2AEA5', wood_floor: '#B4916E', resilient: '#7A8996' };
  const thickFact = row.facts.find(f => /厚|thick/i.test(f.metric))?.value;
  return {
    id: `cat::${row.id}`,
    applyToken: ['catalog', version, row.id, row.appearances[0]?.id ?? 'default', firstQuote?.id ?? '-'].join('~'),
    domain: 'floor',
    sourceKind: 'official_catalog',
    brand: row.family.manufacturer,
    name: row.name,
    sku: row.id,
    materialType: row.material,
    spec: row.spec || '600 × 600 mm',
    thickness: thickFact ? `${thickFact} mm` : '9.5 mm',
    packSizeM2: 1.44,
    packUnit: row.sourcePrice?.listedPackSizes?.length ? row.sourcePrice.listedPackSizes.join(' / ') : '1.44 m²/箱 (参考)',
    unitPrice,
    priceRangeNote: row.sourcePrice ? `¥${row.sourcePrice.min}–¥${row.sourcePrice.max}` : undefined,
    priceBasis: unitPrice != null ? '官方公开报价' : row.sourcePrice ? `公开区间 ¥${row.sourcePrice.min}–${row.sourcePrice.max}` : '待核报价',
    color: colorByCat[row.family.category] ?? '#8E9094',
    fireClass: isMineral ? 'A' : 'B1',
    fireEvidence: 'category_baseline',
    slipGrade: isMineral ? 'R10' : 'unknown',
    slipEvidence: 'category_baseline',
    slipRating: isMineral ? 'R10 (品类参考)' : '待测',
    fireRating: isMineral ? 'A 级不燃 (品类参考)' : 'B1 级',
    wearAndJoint: row.notes || '官方公开目录产品，建议大货前核验检测报告与批次色差。',
    recommendedDetailId: isMineral ? 'dt-fl-02' : 'dt-fl-01',
    notes: row.notes,
    sources: row.sources.map(s => ({
      title: `${s.title} (${s.market})`,
      url: s.url,
      date: s.checkedAt,
      kind: s.kind === 'technical_document' ? '技术文档' : '官方页',
    })),
  };
}
