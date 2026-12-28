export type SampleStyleId = 'a' | 'b' | 'c' | 'd';
export type StudioTab = 'plan' | 'compare' | 'discover' | 'schedule';
export type RealmMode = 'studio' | 'archive';

export type MaterialProvenanceLevel = 'catalog' | 'image' | 'web' | 'pending';

export interface SampleMaterial {
  id: string;
  code: string;
  name: string;
  brand: string;
  spec: string;
  thicknessMm: number;
  packSizeM2: number;
  packUnit: string;
  unitPrice: number | null; // null triggers honest pending pricing
  wasteRate: number;
  slipRating: string;
  fireRating: string;
  waterAbsorption: string;
  swatchKind: 'travertine' | 'microcement' | 'quartz' | 'oak';
  swatchHex: string;
  aiTag?: string;
  note: string;
  provenance: {
    spec: MaterialProvenanceLevel;
    slip: MaterialProvenanceLevel;
    price: MaterialProvenanceLevel;
    sourceLabel: string;
    sourceUrl: string;
  };
}

export interface SampleZone {
  id: string;
  code: string;
  name: string;
  areaM2: number;
  perimeterM: number;
  widthM: number;
  depthM: number;
  wallCode: string;
  wallName: string;
  wallHeightM: number;
  detailId: string;
  detailCode: string;
  detailName: string;
  detailUnitPrice: number;
  detailPackM: number;
  svgKey: 'shadow-gap' | 'flush-skirting' | 't-strip' | 'flush-grout';
  locked?: boolean;
  baselineMaterialId: string;
  defaultReplacementId: string;
  spliceMaterialId?: string;
  spliceRatio?: number;
}

export interface ArchiveVersion {
  id: string;
  tag: string;
  revCode: string;
  sha: string;
  date: string;
  label: string;
  branchOf?: string;
  summary: string;
  attachments: string[];
  assignments: Record<string, string>;
  active?: boolean;
}

export const SAMPLE_MATERIALS: SampleMaterial[] = [
  {
    id: 'mat-travertine',
    code: 'ST-01',
    name: '罗马白洞石',
    brand: 'Marmi Classico',
    spec: '600×1200×18mm',
    thicknessMm: 18,
    packSizeM2: 1.44,
    packUnit: '2片/箱 · 1.44m²',
    unitPrice: 890,
    wasteRate: 0.06,
    slipRating: 'R9',
    fireRating: 'A1级',
    waterAbsorption: '0.80%',
    swatchKind: 'travertine',
    swatchHex: '#DDD7CC',
    aiTag: '基准参照',
    note: '天然孔隙质感温润，但需定期结晶防护，防污及养护成本较高。',
    provenance: {
      spec: 'catalog',
      slip: 'catalog',
      price: 'catalog',
      sourceLabel: '目录实证 · 供应商年度协议',
      sourceUrl: 'https://catalog.aurora.local/st-01',
    },
  },
  {
    id: 'mat-microcement',
    code: 'MC-02',
    name: '纳米微水泥大板',
    brand: 'Nordic Surface Lab',
    spec: '750×1500×9mm',
    thicknessMm: 9,
    packSizeM2: 2.25,
    packUnit: '2片/箱 · 2.25m²',
    unitPrice: 576,
    wasteRate: 0.05,
    slipRating: 'R10',
    fireRating: 'A1级不燃',
    waterAbsorption: '0.12%',
    swatchKind: 'microcement',
    swatchHex: '#BFC4C8',
    aiTag: '★ AI 推荐平替',
    note: '750×1500 大板减缝 38%，致密低吸防污免养护，防滑提升至 R10。',
    provenance: {
      spec: 'image',
      slip: 'web',
      price: 'web',
      sourceLabel: '图中识别规格 · 官网补全防滑与箱规',
      sourceUrl: 'https://nordicsurface.example/spec/mc-750',
    },
  },
  {
    id: 'mat-quartz',
    code: 'QZ-03',
    name: '高致密哑光石英砖',
    brand: 'SinterCore',
    spec: '600×1200×10mm',
    thicknessMm: 10,
    packSizeM2: 1.44,
    packUnit: '2片/箱 · 1.44m²',
    unitPrice: 640,
    wasteRate: 0.05,
    slipRating: 'R11',
    fireRating: 'A1级不燃',
    waterAbsorption: '0.08%',
    swatchKind: 'quartz',
    swatchHex: '#A6AAB0',
    aiTag: '高频耐磨方案',
    note: '莫氏硬度 7 级，R11 高防滑，适合入口、走廊及高频人流区；到场运费待补充核实。',
    provenance: {
      spec: 'catalog',
      slip: 'web',
      price: 'pending',
      sourceLabel: '目录规格 · 运费口径待补充',
      sourceUrl: 'https://sintercore.example/qz-600',
    },
  },
  {
    id: 'mat-oak',
    code: 'WD-04',
    name: '白橡木哑光工程地板',
    brand: 'Atelier Timber',
    spec: '190×1900×15mm',
    thicknessMm: 15,
    packSizeM2: 2.16,
    packUnit: '6片/箱 · 2.16m²',
    unitPrice: 680,
    wasteRate: 0.06,
    slipRating: 'R10',
    fireRating: 'B1级阻燃',
    waterAbsorption: '6.20%',
    swatchKind: 'oak',
    swatchHex: '#D1B38D',
    aiTag: '温润双拼副材',
    note: '低光泽哑光 UV 漆面，适宜与纳米微水泥通过 DT-FL-01 3mm 金属 T 型条平接双拼。',
    provenance: {
      spec: 'image',
      slip: 'web',
      price: 'web',
      sourceLabel: '展厅实物照识别 · 联网补全 B1 防火报告',
      sourceUrl: 'https://ateliertimber.example/oak-190',
    },
  },
];

export const INITIAL_ZONES: SampleZone[] = [
  {
    id: 'zn-01',
    code: 'ZN-01',
    name: '展厅主区',
    areaM2: 48.5,
    perimeterM: 28.4,
    widthM: 6.4,
    depthM: 7.58,
    wallCode: 'WL-02',
    wallName: '艺术微水泥墙面 · H 3.2m',
    wallHeightM: 3.2,
    detailId: 'dt-wl-01',
    detailCode: 'DT-WF-01',
    detailName: '10mm 内嵌阴影缝',
    detailUnitPrice: 68,
    detailPackM: 2.5,
    svgKey: 'shadow-gap',
    baselineMaterialId: 'mat-travertine',
    defaultReplacementId: 'mat-microcement',
    spliceMaterialId: 'mat-oak',
    spliceRatio: 0.32,
  },
  {
    id: 'zn-02',
    code: 'ZN-02',
    name: '洽谈室',
    areaM2: 22.0,
    perimeterM: 19.2,
    widthM: 4.4,
    depthM: 5.0,
    wallCode: 'WL-03',
    wallName: '白橡木护墙板 · H 3.0m',
    wallHeightM: 3.0,
    detailId: 'dt-fl-01',
    detailCode: 'DT-FL-01',
    detailName: '3mm 金属 T 型收口',
    detailUnitPrice: 42,
    detailPackM: 2.5,
    svgKey: 't-strip',
    locked: true,
    baselineMaterialId: 'mat-travertine',
    defaultReplacementId: 'mat-oak',
  },
  {
    id: 'zn-03',
    code: 'ZN-03',
    name: '走廊过渡',
    areaM2: 14.2,
    perimeterM: 18.6,
    widthM: 2.0,
    depthM: 7.1,
    wallCode: 'WL-01',
    wallName: '无机哑光内墙漆 · H 3.0m',
    wallHeightM: 3.0,
    detailId: 'dt-wl-02',
    detailCode: 'DT-WL-02',
    detailName: '60mm 暗装平齐踢脚',
    detailUnitPrice: 52,
    detailPackM: 2.5,
    svgKey: 'flush-skirting',
    baselineMaterialId: 'mat-travertine',
    defaultReplacementId: 'mat-quartz',
  },
  {
    id: 'zn-04',
    code: 'ZN-04',
    name: '接待前厅',
    areaM2: 31.8,
    perimeterM: 23.4,
    widthM: 5.3,
    depthM: 6.0,
    wallCode: 'WL-04',
    wallName: '浅灰哑光墙砖 · H 3.2m',
    wallHeightM: 3.2,
    detailId: 'dt-fl-02',
    detailCode: 'DT-FL-02',
    detailName: '2mm 无压条环氧密拼',
    detailUnitPrice: 18,
    detailPackM: 5.0,
    svgKey: 'flush-grout',
    baselineMaterialId: 'mat-quartz',
    defaultReplacementId: 'mat-microcement',
  },
];

export const ARCHIVE_VERSIONS: ArchiveVersion[] = [
  {
    id: 'v1',
    tag: 'v1.0',
    revCode: 'REV.01',
    sha: '3C9E',
    date: '2026-11-18',
    label: '原石材基准版',
    summary: '全区采用罗马白洞石参考基准，预算高且维护要求高',
    attachments: ['Floorplan_F1.dxf', 'Quote_Stone_Nov.xlsx'],
    assignments: {
      'zn-01': 'mat-travertine',
      'zn-02': 'mat-travertine',
      'zn-03': 'mat-travertine',
      'zn-04': 'mat-quartz',
    },
  },
  {
    id: 'v2',
    tag: 'v2.0',
    revCode: 'REV.02',
    sha: '5B1D',
    date: '2026-11-20',
    label: '全屋微水泥极简降本',
    branchOf: 'v1',
    summary: '全空间统一切换 750×1500 微水泥质感大板，最大化压缩采购箱数与造价',
    attachments: ['Floorplan_F1.dxf', 'NordicSurface_Spec.pdf'],
    assignments: {
      'zn-01': 'mat-microcement',
      'zn-02': 'mat-microcement',
      'zn-03': 'mat-microcement',
      'zn-04': 'mat-microcement',
    },
  },
  {
    id: 'v3',
    tag: 'v3.2',
    revCode: 'REV.03',
    sha: '8F4A',
    date: '2026-11-23',
    label: '展厅木石双拼深化版',
    branchOf: 'v1',
    active: true,
    summary: '展厅主区微水泥 + 洽谈室白橡木暖调对冲，走廊升级 R11 石英砖',
    attachments: ['Floorplan_F1.dxf', 'Detail_ShadowGap.pdf', 'Quote_Nov.xlsx'],
    assignments: {
      'zn-01': 'mat-microcement',
      'zn-02': 'mat-oak',
      'zn-03': 'mat-quartz',
      'zn-04': 'mat-microcement',
    },
  },
];

export interface ZoneMetrics {
  zone: SampleZone;
  material: SampleMaterial;
  netArea: number;
  grossArea: number;
  packs: number;
  purchasedArea: number;
  floorCost: number | null;
  detailPacks: number;
  detailCost: number;
  totalCost: number | null;
}

export function getMaterial(id: string): SampleMaterial {
  return SAMPLE_MATERIALS.find((m) => m.id === id) ?? SAMPLE_MATERIALS[0];
}

export function calcZoneMetrics(zone: SampleZone, materialId: string, areaOverride?: number): ZoneMetrics {
  const mat = getMaterial(materialId);
  const netArea = areaOverride ?? zone.areaM2;
  const grossArea = netArea * (1 + mat.wasteRate);
  const packs = Math.ceil(grossArea / mat.packSizeM2);
  const purchasedArea = Number((packs * mat.packSizeM2).toFixed(2));
  const floorCost = mat.unitPrice != null ? Math.round(purchasedArea * mat.unitPrice) : null;
  const detailPacks = Math.ceil(zone.perimeterM / zone.detailPackM);
  const detailCost = Math.round(detailPacks * zone.detailPackM * zone.detailUnitPrice);
  const totalCost = floorCost != null ? floorCost + detailCost : null;
  return {
    zone,
    material: mat,
    netArea,
    grossArea: Number(grossArea.toFixed(2)),
    packs,
    purchasedArea,
    floorCost,
    detailPacks,
    detailCost,
    totalCost,
  };
}

export function calcPlanTotals(
  zones: SampleZone[],
  assignments: Record<string, string>,
  areaOverrides?: Record<string, number>,
) {
  const items = zones.map((z) => calcZoneMetrics(z, assignments[z.id] ?? z.defaultReplacementId, areaOverrides?.[z.id]));
  const totalArea = Number(items.reduce((acc, it) => acc + it.netArea, 0).toFixed(1));
  const totalPacks = items.reduce((acc, it) => acc + it.packs, 0);
  const hasPending = items.some((it) => it.totalCost == null);
  const knownTotal = items.reduce((acc, it) => acc + (it.totalCost ?? 0), 0);
  return { items, totalArea, totalPacks, hasPending, knownTotal };
}

export function formatMoney(val: number | null | undefined): string {
  if (val == null) return '待补价';
  return `¥${Math.round(val).toLocaleString('en-US')}`;
}

export function formatMoneyK(val: number): string {
  const abs = Math.abs(val);
  if (abs >= 1000) return `${val < 0 ? '-' : '+'}¥${(abs / 1000).toFixed(1)}k`;
  return `${val < 0 ? '-' : '+'}¥${abs}`;
}

export function provenanceText(level: MaterialProvenanceLevel): string {
  if (level === 'catalog') return '目录实证';
  if (level === 'image') return '图中识别';
  if (level === 'web') return '联网补全';
  return '待补充';
}
