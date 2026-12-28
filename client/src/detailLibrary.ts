import catalog from './spatialCatalog.json';

export type PriceTier = 'formal' | 'public' | 'range' | 'trial';
export const PRICE_TIER_LABEL: Record<PriceTier, string> = {
  formal: '已核验报价',
  public: '公开参考',
  range: '仅参考区间',
  trial: '手动录入价',
};

export interface WallMaterialSpec {
  id: string;
  code: string;
  name: string;
  category: 'paint' | 'microcement' | 'wood' | 'tile' | 'acoustic' | 'none' | 'other';
  spec: string;
  unit: 'm2';
  packSizeM2: number | null;
  packUnit: string;
  unitPrice: number | null;
  priceTier: PriceTier | null;
  moq?: string | number | null;
  tiers?: { min_quantity: string | number; unit_price: string | number }[];
  rangeLow?: string | number | null;
  rangeHigh?: string | number | null;
  scenarioAnchor?: { unitPrice: string | number; priceUnit?: 'm2'; basisLabel?: string; source?: string } | null;
  wasteRate: string;
  thickness: string;
  fireRating: string;
  coverage?: string | null;
  color: string;
  bandAccent: string;
  note: string;
  priceBasis: string;
}

export type DetailCategory = 'floor_splice' | 'wall_floor' | 'ceiling_cove';

export interface DetailAssembly {
  id: string;
  code: string;
  name: string;
  category: DetailCategory;
  applicable: string;
  unit: 'm';
  packLengthM: number;
  packUnit: string;
  unitPrice: number | null;
  priceTier: PriceTier | null;
  thicknessNote: string;
  constructionNote: string;
  riskNote: string;
  svgKey: 't-strip' | 'flush-grout' | 'ramp-transition' | 'threshold-stone' | 'shadow-gap'
    | 'flush-skirting' | 'corner-bead' | 'ceiling-cove' | 'ceiling-curtain' | 'ceiling-step';
}

export type ModuleSize = keyof typeof catalog.modules | '按覆盖面积';
export type CeilingMaterialSpec = Omit<typeof catalog.ceiling[number], 'moduleSizes' | 'priceTier' | 'panelsPerPack'> & {
  moduleSizes: ModuleSize[];
  panelsPerPack: number | null;
  packSizeM2?: number | null;
  packUnit?: string;
  priceTier: PriceTier | null;
  moq?: string | number | null;
  tiers?: { min_quantity: string | number; unit_price: string | number }[];
  rangeLow?: string | number | null;
  rangeHigh?: string | number | null;
  scenarioAnchor?: { unitPrice: string | number; priceUnit?: 'm2'; basisLabel?: string; source?: string } | null;
};
export type SpatialCatalog = {
  version: string;
  wall: WallMaterialSpec[];
  ceiling: CeilingMaterialSpec[];
  details: DetailAssembly[];
  modules: typeof catalog.modules;
  defaults: typeof catalog.defaults;
};

export const SPATIAL_CATALOG = catalog as SpatialCatalog;
export const WALL_MATERIALS = SPATIAL_CATALOG.wall;
export const CEILING_MATERIALS = SPATIAL_CATALOG.ceiling;
export const DETAIL_LIBRARY = SPATIAL_CATALOG.details;
export const DEFAULT_WALL_MATERIAL_ID = catalog.defaults.wall.materialId;
export const DEFAULT_FLOOR_SPLICE_DETAIL_ID = catalog.defaults.splice.detailId;
export const DEFAULT_WALL_FLOOR_DETAIL_ID = catalog.defaults.wall.detailId;

export function getWallMaterial(id: string): WallMaterialSpec {
  return WALL_MATERIALS.find(w => w.id === id) ?? WALL_MATERIALS[0];
}

export function getDetailAssembly(id: string | null): DetailAssembly {
  return DETAIL_LIBRARY.find(d => d.id === id) ?? DETAIL_LIBRARY[0];
}
