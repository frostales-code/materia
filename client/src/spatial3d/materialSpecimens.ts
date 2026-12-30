import type { MaterialSurface } from '@/editions/useAuroraEngine';

export type PhysicalTileDims = {
  widthMm: number;
  lengthMm: number;
  groutMm: number;
  isPlank: boolean;
};

/** Return true when a material spec string contains explicit W×L module dimensions (e.g. "600×1200 mm"). */
export function hasExplicitModuleDims(spec: string | null | undefined): boolean {
  const raw = (spec ?? '').replace(/[xX×*]/g, '×');
  const match = raw.match(/(\d{2,4})\s*×\s*(\d{2,4})(?:\s*×\s*(\d{1,3}))?/);
  if (!match) return false;
  const a = Number(match[1]);
  const b = Number(match[2]);
  return a >= 50 && a <= 4000 && b >= 50 && b <= 4000;
}

/** Parse physical tile/plank dimensions from material spec strings like "600×600 mm" or "1900×190×15 mm". */
export function parseMaterialDimensionsMm(spec: string | null | undefined, domain: MaterialSurface = 'floor'): PhysicalTileDims {
  const raw = (spec ?? '').replace(/[xX×*]/g, '×');
  const match = raw.match(/(\d{2,4})\s*×\s*(\d{2,4})(?:\s*×\s*(\d{1,3}))?/);
  if (match) {
    const a = Number(match[1]);
    const b = Number(match[2]);
    if (a >= 50 && a <= 4000 && b >= 50 && b <= 4000) {
      const ratio = Math.max(a, b) / Math.max(1, Math.min(a, b));
      const isPlank = ratio >= 2.8;
      return {
        widthMm: Math.min(a, b),
        lengthMm: Math.max(a, b),
        groutMm: isPlank ? 1.5 : 2.0,
        isPlank,
      };
    }
  }
  if (domain === 'wall') return { widthMm: 1000, lengthMm: 1000, groutMm: 0, isPlank: false };
  if (domain === 'ceiling') return { widthMm: 600, lengthMm: 600, groutMm: 3.0, isPlank: false };
  return { widthMm: 600, lengthMm: 600, groutMm: 2.0, isPlank: false };
}

export type SpatialSpecimenTemplate = {
  id: string;
  domain: MaterialSurface;
  brand: string;
  name: string;
  sku: string;
  materialType: string;
  spec: string;
  thickness: string;
  packSizeM2: number;
  packUnit: string;
  unitPrice: number;
  priceBasis: string;
  fireRating: string;
  slipRating: string;
  color: string;
  grain: 'matte' | 'speckle' | 'ribbed' | 'gloss' | 'wood';
};

/** 12 curated spatial specimen presets (6 floor / 3 wall / 3 ceiling) for immediate blank-study verification. */
export const SPATIAL_SPECIMEN_PACK: SpatialSpecimenTemplate[] = [
  {
    id: 'spec-fl-porcelain-600', domain: 'floor', brand: '样板库 · 试算参考', name: '暖灰哑光通体砖 600×600',
    sku: 'SP-FL-6060G', materialType: '哑光瓷砖', spec: '600×600 mm', thickness: '9.5 mm',
    packSizeM2: 1.44, packUnit: '箱', unitPrice: 98, priceBasis: '空间验收试算参考价',
    fireRating: 'A1', slipRating: 'R10', color: '#B7B5AE', grain: 'matte',
  },
  {
    id: 'spec-fl-travertine-750', domain: 'floor', brand: '样板库 · 试算参考', name: '罗马洞石岩板 750×1500',
    sku: 'SP-FL-7515T', materialType: '微水泥/洞石岩板', spec: '750×1500 mm', thickness: '10 mm',
    packSizeM2: 2.25, packUnit: '箱', unitPrice: 185, priceBasis: '空间验收试算参考价',
    fireRating: 'A1', slipRating: 'R9', color: '#D7CEBE', grain: 'matte',
  },
  {
    id: 'spec-fl-oak-1900', domain: 'floor', brand: '样板库 · 试算参考', name: '原木白橡三层实木 1900×190',
    sku: 'SP-FL-1919O', materialType: '三层实木地板', spec: '1900×190×15 mm', thickness: '15 mm',
    packSizeM2: 2.166, packUnit: '箱', unitPrice: 268, priceBasis: '空间验收试算参考价',
    fireRating: 'B1', slipRating: 'R10', color: '#B99267', grain: 'wood',
  },
  {
    id: 'spec-fl-terrazzo-600', domain: 'floor', brand: '样板库 · 试算参考', name: '细骨料浅水磨石砖 600×1200',
    sku: 'SP-FL-6012Z', materialType: '水磨石瓷砖', spec: '600×1200 mm', thickness: '10 mm',
    packSizeM2: 1.44, packUnit: '箱', unitPrice: 132, priceBasis: '空间验收试算参考价',
    fireRating: 'A1', slipRating: 'R10', color: '#C8C7C2', grain: 'speckle',
  },
  {
    id: 'spec-fl-limestone-800', domain: 'floor', brand: '样板库 · 试算参考', name: '莱姆石深灰防滑砖 800×800',
    sku: 'SP-FL-8080L', materialType: '防滑瓷砖', spec: '800×800 mm', thickness: '10 mm',
    packSizeM2: 1.92, packUnit: '箱', unitPrice: 118, priceBasis: '空间验收试算参考价',
    fireRating: 'A1', slipRating: 'R11', color: '#848682', grain: 'matte',
  },
  {
    id: 'spec-fl-walnut-900', domain: 'floor', brand: '样板库 · 试算参考', name: '黑胡桃人字拼实木 900×150',
    sku: 'SP-FL-9015W', materialType: '实木复合地板', spec: '900×150×14 mm', thickness: '14 mm',
    packSizeM2: 1.62, packUnit: '箱', unitPrice: 295, priceBasis: '空间验收试算参考价',
    fireRating: 'B1', slipRating: 'R10', color: '#78573F', grain: 'wood',
  },
  {
    id: 'spec-wl-mineral-paint', domain: 'wall', brand: '样板库 · 试算参考', name: '哑光无机矿物涂料（暖白）',
    sku: 'SP-WL-MNT01', materialType: '无机涂料', spec: '涂布率 12 m²/L', thickness: '0.3 mm',
    packSizeM2: 60, packUnit: '桶', unitPrice: 48, priceBasis: '空间验收试算参考价',
    fireRating: 'A1', slipRating: '—', color: '#ECEAE4', grain: 'matte',
  },
  {
    id: 'spec-wl-microcement', domain: 'wall', brand: '样板库 · 试算参考', name: '细砂质感微水泥墙面（浅灰）',
    sku: 'SP-WL-MC02', materialType: '艺术微水泥', spec: '无缝批刮', thickness: '2.5 mm',
    packSizeM2: 15, packUnit: '套', unitPrice: 145, priceBasis: '空间验收试算参考价',
    fireRating: 'A1', slipRating: '—', color: '#CFCBC2', grain: 'speckle',
  },
  {
    id: 'spec-wl-fluted-oak', domain: 'wall', brand: '样板库 · 试算参考', name: '阻燃橡木格栅吸音护墙板',
    sku: 'SP-WL-FL03', materialType: '木饰面格栅', spec: '2400×600×21 mm', thickness: '21 mm',
    packSizeM2: 2.88, packUnit: '箱', unitPrice: 230, priceBasis: '空间验收试算参考价',
    fireRating: 'B1', slipRating: '—', color: '#A57E56', grain: 'ribbed',
  },
  {
    id: 'spec-cl-mineral-600', domain: 'ceiling', brand: '样板库 · 试算参考', name: '600×600 高吸声矿棉吊顶板',
    sku: 'SP-CL-MN600', materialType: '矿棉吸声板', spec: '600×600×15 mm', thickness: '15 mm',
    packSizeM2: 4.32, packUnit: '箱', unitPrice: 78, priceBasis: '空间验收试算参考价',
    fireRating: 'A', slipRating: '—', color: '#F2F3F0', grain: 'speckle',
  },
  {
    id: 'spec-cl-gypsum', domain: 'ceiling', brand: '样板库 · 试算参考', name: '耐火纸面石膏板平顶（哑白）',
    sku: 'SP-CL-GYP01', materialType: '石膏板吊顶', spec: '1200×2400×12 mm', thickness: '12 mm',
    packSizeM2: 2.88, packUnit: '张', unitPrice: 62, priceBasis: '空间验收试算参考价',
    fireRating: 'A', slipRating: '—', color: '#F7F7F5', grain: 'matte',
  },
  {
    id: 'spec-cl-wood-baffle', domain: 'ceiling', brand: '样板库 · 试算参考', name: '铝木纹条形格栅吊顶',
    sku: 'SP-CL-WB03', materialType: '条形吊顶', spec: '100×3000 mm', thickness: '50 mm',
    packSizeM2: 3.0, packUnit: '箱', unitPrice: 165, priceBasis: '空间验收试算参考价',
    fireRating: 'A', slipRating: '—', color: '#BA946C', grain: 'ribbed',
  },
];

/** Build a tileable procedural canvas showing true-scale tile grout joints or running-bond planks. */
export function renderMetricTextureCanvas(
  baseHex: string,
  grain: 'matte' | 'speckle' | 'ribbed' | 'gloss' | 'wood',
  dims: PhysicalTileDims,
  size = 512,
): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = baseHex || '#C6C5C0';
  ctx.fillRect(0, 0, size, size);

  // Subtle deterministic grain variation (zero random flicker across renders)
  let seed = 2166136261;
  for (let i = 0; i < baseHex.length; i++) seed = Math.imul(seed ^ baseHex.charCodeAt(i), 16777619);
  const rand = () => {
    seed = Math.imul(seed ^ (seed >>> 15), 2246822519);
    return ((seed >>> 0) % 1000) / 1000;
  };

  if (grain === 'wood') {
    ctx.strokeStyle = 'rgba(60, 38, 18, 0.13)';
    ctx.lineWidth = 1.4;
    for (let i = 0; i < 42; i++) {
      const y = (i / 42) * size;
      ctx.beginPath();
      ctx.moveTo(0, y);
      for (let x = 0; x <= size; x += 32) {
        ctx.lineTo(x, y + Math.sin(x * 0.025 + i * 0.7) * 3.5);
      }
      ctx.stroke();
    }
    // Staggered plank joints (4 planks high x 2 staggered columns)
    ctx.strokeStyle = 'rgba(42, 28, 14, 0.34)';
    ctx.lineWidth = Math.max(1.5, size * 0.004);
    const rows = 4;
    const rowH = size / rows;
    for (let r = 0; r < rows; r++) {
      const y = r * rowH;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(size, y); ctx.stroke();
      const splitX = ((r % 2) * 0.5 + 0.25) * size;
      ctx.beginPath(); ctx.moveTo(splitX, y); ctx.lineTo(splitX, y + rowH); ctx.stroke();
    }
  } else if (grain === 'speckle') {
    for (let i = 0; i < 420; i++) {
      const x = rand() * size;
      const y = rand() * size;
      const rad = 1 + rand() * 3.5;
      ctx.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.22)' : 'rgba(55,55,52,0.18)';
      ctx.beginPath(); ctx.arc(x, y, rad, 0, Math.PI * 2); ctx.fill();
    }
  } else if (grain === 'ribbed') {
    const slats = 16;
    const sw = size / slats;
    for (let i = 0; i < slats; i++) {
      ctx.fillStyle = i % 2 === 0 ? 'rgba(0,0,0,0.16)' : 'rgba(255,255,255,0.08)';
      ctx.fillRect(i * sw, 0, sw * 0.38, size);
    }
  } else {
    for (let i = 0; i < 160; i++) {
      ctx.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.07)' : 'rgba(0,0,0,0.05)';
      ctx.fillRect(rand() * size, rand() * size, 12 + rand() * 28, 12 + rand() * 28);
    }
  }

  // Tile grout perimeter for non-plank modular materials (groutMm === 0 stays seamless)
  if (!dims.isPlank && dims.groutMm > 0) {
    const groutPx = Math.max(2, Math.round((dims.groutMm / Math.max(150, dims.widthMm)) * size));
    ctx.strokeStyle = 'rgba(48, 50, 54, 0.32)';
    ctx.lineWidth = groutPx;
    ctx.strokeRect(groutPx * 0.5, groutPx * 0.5, size - groutPx, size - groutPx);
  }

  return canvas;
}
