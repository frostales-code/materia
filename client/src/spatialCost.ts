import type { ModuleSize, PriceTier, SpatialCatalog } from './detailLibrary';
import type { Spatial3D } from './spatial3d/types';

type Numeric = string | number;
type Point = readonly [number, number];
export type Surface = 'floor' | 'wall' | 'ceiling' | 'detail';
type Layer = 'material' | 'linear' | 'labor';
export const SURFACE_NAMES: Record<Surface, string> = { floor: '地面', wall: '墙面', ceiling: '吊顶', detail: '节点' };
export const LAYER_NAMES: Record<Layer, string> = { material: '主材', linear: '延米节点', labor: '人工辅料' };

export type WallConfig = {
  enabled: boolean; materialId: string; heightM: Numeric; openingDeductionM2: Numeric; detailId: string | null;
};
export type SpliceConfig = {
  enabled: boolean; axis: 'x' | 'y'; ratio: Numeric; secondaryMaterialId: string; detailId: string | null;
};
export type CeilingConfig = {
  enabled: boolean; materialId: string; moduleSize: ModuleSize; nrc: Numeric | null;
  coveLengthM: Numeric | null; coveDetailId: string | null;
};
export type LaborConfig = { enabled: boolean; rates: Record<Surface, Numeric> };
export type SpatialConfig = {
  walls: Record<string, WallConfig>; splices: Record<string, SpliceConfig>;
  ceilings: Record<string, CeilingConfig>; labor: LaborConfig;
};
export type SpatialChanges = {
  measurements: Record<string, { quantity: string | null; confirmed: boolean }>;
  assignments: Record<string, string>;
  spatial_config: SpatialConfig;
  budget: string | null;
  canvas?: { zones?: readonly { id: string; points?: readonly Point[] | null }[] | null; spatial3d?: Spatial3D | null } | null;
};
export type SpatialZone = {
  id: string; points?: readonly Point[] | null; waste_rate?: string;
  batch?: string | null; delivery_batch?: string | null;
};

export type ScenarioAnchor = { unitPrice: Numeric; priceUnit?: 'm2'; basisLabel?: string; source?: string };
export type ScenarioEstimate = { unitPrice: string; amount: string; source: string };
type CostRule = {
  id: string; name: string; pack?: Numeric | null; packUnit?: string | null;
  unitPrice: Numeric | null; priceTier: PriceTier | null; source?: string | null; sourceUrl?: string | null;
  quoteId?: string | null; priceUnit?: 'm2' | 'm' | 'pack';
  tiers?: { min_quantity: Numeric; unit_price: Numeric }[]; moq?: Numeric | null;
  freight?: Numeric | null; taxRate?: Numeric | null; incompleteBoundary?: boolean;
  rangeLow?: Numeric | null; rangeHigh?: Numeric | null;
  scenarioAnchor?: ScenarioAnchor | null;
  sheet?: DecimalValue;
};
export type SpatialInputs = {
  catalog: SpatialCatalog;
  scales: Record<string, string | number | null>;
  floorRules: Record<string, CostRule>;
};
export type SpatialStatus = 'complete' | 'unpriced' | 'range_only' | 'quantity_pending' | 'pack_pending' | 'boundary_pending';
export const SPATIAL_STATUS: Record<SpatialStatus, string> = {
  complete: '已计入', unpriced: '待补价', range_only: '仅参考区间', quantity_pending: '待确认工程量',
  pack_pending: '待确认包装', boundary_pending: '费用口径待补',
};

export type SpatialRow = {
  layer: Layer; surface: Surface; id: string; name: string; zoneIds: string[]; zoneNetQuantities: Record<string, string | null>; moduleSize: ModuleSize | null;
  quantityUnit: 'm' | 'm2'; netQuantity: string | null; requiredQuantity: string | null;
  packCount: string | null; packSize: string | null; packUnit: string | null; sheetCount: string | null;
  purchaseQuantity: string | null; unitPrice: string | null; priceUnit: 'm' | 'm2' | 'pack';
  priceTier: PriceTier | null; source: string | null; status: SpatialStatus; amount: string | null; knownAmount: string | null;
  rangeAmountLow: string | null; rangeAmountHigh: string | null;
  scenarioEstimate: ScenarioEstimate | null;
};
type TierSubtotals = { formal: string; public: string; trial: string };
type TierCounts = { formal: number; public: number; trial: number; range: number; unpriced: number };
type Subtotal = {
  knownSubtotal: string; total: string | null; unpricedCount: number; rangeOnlyCount: number; incompleteCount: number;
  formalTotal: string | null; formalBlockedReasons: string[]; tierSubtotals: TierSubtotals; tierCounts: TierCounts;
};
export type SpatialEstimate = Subtotal & {
  budgetGap: string | null; layers: Record<Layer, Subtotal>; surfaces: Record<Surface, Subtotal>;
  rows: SpatialRow[];
  rooms: Record<string, Record<'perimeter' | 'floor' | 'floorPrimary' | 'floorSecondary' | 'wall' | 'ceiling' | 'seam' | 'skirting' | 'cove', string | null>>;
};

// Finite base-ten values. Keep the exact coefficient through waste, packaging,
// tier selection and allocation. Round currency half-up at the same points as Decimal.
export class DecimalValue {
  readonly coefficient: bigint;
  readonly places: number;

  constructor(coefficient: bigint, places: number) {
    this.coefficient = coefficient;
    this.places = places;
  }
  static from(value: Numeric): DecimalValue {
    const [mantissa, exponent] = String(value).toLowerCase().trim().split('e');
    const [whole, fraction = ''] = mantissa.split('.');
    const coefficient = BigInt(whole + fraction);
    const places = fraction.length - Number(exponent ?? 0);
    return places < 0 ? new DecimalValue(coefficient * 10n ** BigInt(-places), 0) : new DecimalValue(coefficient, places);
  }
  at(places: number) {
    return this.coefficient * 10n ** BigInt(places - this.places);
  }
  add(other: DecimalValue) {
    const places = Math.max(this.places, other.places);
    return new DecimalValue(this.at(places) + other.at(places), places);
  }
  subtract(other: DecimalValue) {
    return this.add(new DecimalValue(-other.coefficient, other.places));
  }
  multiply(other: DecimalValue) {
    return new DecimalValue(this.coefficient * other.coefficient, this.places + other.places);
  }
  lessThan(other: DecimalValue) {
    return this.subtract(other).coefficient < 0n;
  }
  divide(other: DecimalValue, places: number, rounding: 'up' | 'half' | 'down') {
    const common = Math.max(this.places, other.places);
    const scaled = this.at(common) * 10n ** BigInt(places);
    const divisor = other.at(common);
    const whole = scaled / divisor;
    const rest = scaled % divisor;
    const magnitude = rest < 0n ? -rest : rest;
    const bump = rounding === 'up' ? rest > 0n : rounding === 'half' && magnitude * 2n >= divisor;
    return new DecimalValue(whole + (bump ? scaled < 0n ? -1n : 1n : 0n), places);
  }
  text(fixed = false) {
    const sign = this.coefficient < 0n ? '-' : '';
    const digits = (this.coefficient < 0n ? -this.coefficient : this.coefficient).toString();
    if (!this.places) return sign + digits;
    const padded = digits.padStart(this.places + 1, '0');
    const whole = padded.slice(0, -this.places);
    const tail = padded.slice(-this.places);
    const fraction = fixed ? tail : tail.replace(/0+$/, '');
    return sign + whole + (fraction ? '.' + fraction : '');
  }
}
const d = DecimalValue.from;
const ZERO = d(0);
const ONE = d(1);
const min = (a: DecimalValue, b: DecimalValue) => a.lessThan(b) ? a : b;
const max = (a: DecimalValue, b: DecimalValue) => a.lessThan(b) ? b : a;
const wholePacks = (required: DecimalValue, pack: DecimalValue) => required.divide(pack, 0, 'up');
const money = (value: DecimalValue) => value.divide(ONE, 2, 'half');
const text = (value: DecimalValue | null) => value?.text() ?? null;

/** Compare like units only. Unknown packages are excluded from both area bases. */
export function procurementStats(estimate: SpatialEstimate, includeLabor = false) {
  let required = 0, bought = 0;
  const packs = new Map<string, number>();
  for (const row of estimate.rows) {
    if (Number(row.packCount) > 0) {
      const label = row.packUnit?.trim();
      const rawUnit = !includeLabor && (!label || /待补|待核|未知/.test(label)) ? '包（单位待核）' : (label?.split(' ')[0] || '包');
      const unitLower = rawUnit.toLowerCase();
      const unit =
        unitLower === 'box' || unitLower === 'boxes' || unitLower === 'carton' || unitLower === 'ctn'
          ? '箱'
          : unitLower === 'piece' || unitLower === 'pcs'
            ? '片'
            : unitLower === 'sheet' || unitLower === 'sheets'
              ? '张'
              : unitLower === 'bucket' || unitLower === 'pail'
                ? '桶'
                : rawUnit;
      packs.set(unit, (packs.get(unit) ?? 0) + Math.round(Number(row.packCount)));
    }
    if ((includeLabor || row.layer === 'material') && row.quantityUnit === 'm2' && row.requiredQuantity != null && row.purchaseQuantity != null) {
      required += Number(row.requiredQuantity);
      bought += Number(row.purchaseQuantity);
    }
  }
  return {
    totalBuyM2: bought, overagePct: required > 0 ? (bought - required) * 100 / required : null,
    packUnitBreakdown: [...packs].map(([unit, count]) => count + ' ' + unit).join(' · '),
  };
}

/** Match poc_spatial.summarize: truncate each share to cents and assign the residual to the last zone. */
export function allocateSpatialRow(row: SpatialRow): Record<string, string> {
  if (row.knownAmount == null) return {};
  const amounts: Record<string, string> = {};
  const amount = d(row.knownAmount);
  const quantities = row.zoneIds.map(id => d(row.zoneNetQuantities[id] ?? 0));
  const net = quantities.reduce((sum, quantity) => sum.add(quantity), ZERO);
  let remaining = amount;
  row.zoneIds.forEach((id, index) => {
    const share = index === row.zoneIds.length - 1 ? remaining : net.coefficient === 0n ? ZERO
      : amount.multiply(quantities[index]).divide(net, 2, 'down');
    remaining = remaining.subtract(share);
    amounts[id] = share.text(true);
  });
  return amounts;
}

export function spatialPolygonArea(points: readonly Point[], scale: Numeric): string {
  const [x, y] = points[0].map(d);
  const relative = points.map(p => [d(p[0]).subtract(x), d(p[1]).subtract(y)]);
  let twice = ZERO;
  for (let i = 1; i < relative.length - 1; i++) {
    const [ax, ay] = relative[i];
    const [bx, by] = relative[i + 1];
    twice = twice.add(ax.multiply(by).subtract(bx.multiply(ay)));
  }
  const abs = new DecimalValue(twice.coefficient < 0n ? -twice.coefficient : twice.coefficient, twice.places);
  const factor = d(scale);
  return abs.multiply(d('.5')).multiply(factor).multiply(factor).text();
}

function segmentsIntersect(a: Point, b: Point, c: Point, d: Point, includeTouch: boolean): boolean {
  const cross = (p: Point, q: Point, r: Point) =>
    (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const d1 = cross(a, b, c);
  const d2 = cross(a, b, d);
  const d3 = cross(c, d, a);
  const d4 = cross(c, d, b);
  if (d1 * d2 < 0 && d3 * d4 < 0) return true;
  if (!includeTouch) return false;
  const contains = (p: Point, q: Point, r: Point) =>
    r[0] >= Math.min(p[0], q[0]) && r[0] <= Math.max(p[0], q[0]) &&
    r[1] >= Math.min(p[1], q[1]) && r[1] <= Math.max(p[1], q[1]);
  return (d1 === 0 && contains(a, b, c)) || (d2 === 0 && contains(a, b, d)) ||
    (d3 === 0 && contains(c, d, a)) || (d4 === 0 && contains(c, d, b));
}

export function isPolygonSelfIntersecting(points: readonly Point[], includeTouch = false): boolean {
  const len = points.length;
  if (len < 4) return false;
  const closed = points[0][0] === points[len - 1][0] && points[0][1] === points[len - 1][1];
  const n = closed ? len - 1 : len;
  if (n < 4) return false;
  for (let i = 0; i < n; i++) {
    const a = points[i];
    const b = points[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segmentsIntersect(a, b, points[j], points[(j + 1) % n], includeTouch)) return true;
    }
  }
  return false;
}

export function validRoomRing(points: readonly Point[], scale = 0): boolean {
  if (points.length < 4 || points.length > 501 ||
      points.some(p => !Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite))) return false;
  const end = points[points.length - 1];
  if (points[0][0] !== end[0] || points[0][1] !== end[1]) return false;
  const vertices = points.slice(0, -1);
  if (new Set(vertices.map(p => p.join(','))).size !== vertices.length || isPolygonSelfIntersecting(points, true)) return false;
  const area = twiceArea(vertices) / 2;
  return Number.isFinite(area) && area > 0 && (!scale || (area * scale * scale >= .01 && area * scale * scale <= 1000000));
}

function twiceArea(poly: readonly Point[]) {
  if (poly.length < 3) return 0;
  const [x, y] = poly[0];
  let twice = 0;
  for (let i = 1; i < poly.length - 1; i++) {
    const a = poly[i], b = poly[i + 1];
    twice += (a[0] - x) * (b[1] - y) - (b[0] - x) * (a[1] - y);
  }
  return Math.abs(twice);
}

type XY = [number, number];
type Segment = [XY, XY];

export function splitRoom(points: readonly Point[], axis: 'x' | 'y', ratio: number) {
  const ix = axis === 'y' ? 1 : 0, iy = 1 - ix;
  const coords = points.map(p => p[ix]);
  const min = Math.min(...coords), max = Math.max(...coords);
  const cutCoord = points.length ? min + (max - min) * Math.max(.12, Math.min(.88, ratio)) : 0;
  const atCut = (other: number): XY => ix === 0 ? [cutCoord, other] : [other, cutCoord];
  const primary: XY[] = [], secondary: XY[] = [];
  const left: number[] = [], right: number[] = [];
  const push = (out: XY[], p: Point) => {
    const last = out[out.length - 1];
    if (!last || p[0] !== last[0] || p[1] !== last[1]) out.push([p[0], p[1]]);
  };
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    if (a[ix] <= cutCoord) push(primary, a);
    if (a[ix] >= cutCoord) push(secondary, a);
    const l = (a[ix] < cutCoord) !== (b[ix] < cutCoord);
    const r = (a[ix] > cutCoord) !== (b[ix] > cutCoord);
    if (!l && !r) continue;
    const t = (cutCoord - a[ix]) / (b[ix] - a[ix]);
    const other = t === 0 ? a[iy] : t === 1 ? b[iy] : a[iy] + (b[iy] - a[iy]) * t;
    if (l) left.push(other);
    if (r) right.push(other);
    if (l && r) {
      push(primary, atCut(other));
      push(secondary, atCut(other));
    }
  }
  for (const ring of [primary, secondary]) if (ring.length) push(ring, ring[0]);

  // Intersect the interior intervals on BOTH sides of the cut. A coincident
  // exterior wall, a notch or a tangent vertex must never add billed length.
  left.sort((a, b) => a - b);
  right.sort((a, b) => a - b);
  const seams: Segment[] = [];
  let seam: Segment | null = null, longest = 0, seamLengthUnits = 0;
  for (let i = 0, j = 0; i + 1 < left.length && j + 1 < right.length;) {
    const lo = Math.max(left[i], right[j]), hi = Math.min(left[i + 1], right[j + 1]);
    if (hi > lo) {
      const segment: Segment = [atCut(lo), atCut(hi)];
      seams.push(segment);
      seamLengthUnits += hi - lo;
      if (hi - lo > longest) { longest = hi - lo; seam = segment; }
    }
    if (left[i + 1] < right[j + 1]) i += 2;
    else j += 2;
  }
  return { primary, secondary, seams, seam, seamLengthUnits, cutCoord };
}

function polygonMetrics(points: readonly Point[] | null | undefined, scale: Numeric | null, splice?: SpliceConfig) {
  const result: { perimeter: DecimalValue | null; fraction: DecimalValue | null; seam: DecimalValue | null } =
    { perimeter: null, fraction: null, seam: null };
  if (!points || points.length < 3) return result;
  const normalized = (value: number, places: number) => new DecimalValue(BigInt(Math.floor(value * 10 ** places + .5)), places);
  let perimeter = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    perimeter += Math.sqrt(dx * dx + dy * dy);
  }
  if (scale != null) result.perimeter = normalized(perimeter * Number(scale), 6);
  if (!splice) return result;
  const split = splitRoom(points, splice.axis, Number(splice.ratio));
  const full = twiceArea(points);
  if (full) result.fraction = normalized(twiceArea(split.primary) / full, 9);
  if (scale != null) result.seam = normalized(split.seamLengthUnits * Number(scale), 6);
  return result;
}

type Group = {
  layer: Layer; surface: Surface; rule: CostRule; zoneNet: Map<string, DecimalValue | null>;
  net: DecimalValue; required: DecimalValue; unknownQuantity: boolean;
  moduleSize: ModuleSize | null; delivery: string;
};
type PricedRow = { row: SpatialRow; cost: DecimalValue | null };

export function calculateSpatial(changes: SpatialChanges, zones: readonly SpatialZone[], inputs: SpatialInputs): SpatialEstimate {
  const cfg = changes.spatial_config;
  const library = inputs.catalog;
  const groups = new Map<string, Group>();
  const rooms: SpatialEstimate['rooms'] = {};
  const orders = new Map<string, { priced: PricedRow; rule: CostRule }[]>();

  const add = (
    layer: Layer, surface: Surface, zone: SpatialZone, rule: CostRule, qty: DecimalValue | null,
    waste = '0', moduleSize: ModuleSize | null = null,
  ) => {
    if (qty?.coefficient === 0n) return;
    const delivery = surface === 'floor' ? zone.delivery_batch ?? '' : '';
    const key = JSON.stringify([layer, surface, rule.id, rule.quoteId, moduleSize, surface === 'floor' ? zone.batch ?? '' : '', delivery]);
    let group = groups.get(key);
    if (!group) {
      group = { layer, surface, rule, zoneNet: new Map(), net: ZERO, required: ZERO, unknownQuantity: false, moduleSize, delivery };
      groups.set(key, group);
    }
    const previous = group.zoneNet.has(zone.id) ? group.zoneNet.get(zone.id) : ZERO;
    group.zoneNet.set(zone.id, previous != null && qty != null ? previous.add(qty) : null);
    if (qty == null) group.unknownQuantity = true;
    else {
      group.net = group.net.add(qty);
      group.required = group.required.add(qty.multiply(ONE.add(d(waste))));
    }
  };
  const addLabor = (surface: Surface, zone: SpatialZone, qty: DecimalValue | null) => {
    if (cfg.labor.enabled) add('labor', surface, zone, {
      id: 'labor-' + surface, name: SURFACE_NAMES[surface] + '人工辅料', unitPrice: cfg.labor.rates[surface], priceTier: 'trial',
    }, qty);
  };
  const addDetail = (id: string | null, zone: SpatialZone, length: DecimalValue | null) => {
    const detail = library.details.find(row => row.id === id);
    if (!detail) return;
    add('linear', 'detail', zone, { ...detail, pack: detail.packLengthM }, length);
    addLabor('detail', zone, length);
  };
  const addFloor = (id: string, zone: SpatialZone, qty: DecimalValue | null) => {
    const rule = inputs.floorRules[id] ?? { id, name: '待同步地面材料', unitPrice: null, priceTier: null };
    add('material', 'floor', zone, rule, qty, zone.waste_rate ?? '0');
  };

  for (const zone of zones) {
    const id = zone.id;
    const measure = changes.measurements[id];
    const net = measure?.confirmed && measure.quantity != null ? d(measure.quantity) : null;
    const splice = cfg.splices[id]?.enabled ? cfg.splices[id] : undefined;
    const { perimeter, fraction, seam } = polygonMetrics(zone.points, inputs.scales[id] ?? null, splice);
    let primary = net, secondary = null;
    if (splice) {
      primary = net && fraction ? net.multiply(fraction) : null;
      secondary = net && primary ? net.subtract(primary) : null;
      addDetail(splice.detailId, zone, seam);
    }
    addFloor(changes.assignments[id], zone, primary);
    if (splice) addFloor(splice.secondaryMaterialId, zone, secondary);
    addLabor('floor', zone, net);

    let wallArea = null, skirting = null, cove = null;
    const wall = cfg.walls[id];
    if (wall?.enabled && wall.materialId !== 'wall-none') {
      const spec = library.wall.find(row => row.id === wall.materialId)!;
      if (perimeter !== null) {
        const heightM = d(wall.heightM);
        const s3d = changes.canvas?.spatial3d;
        const room3d = s3d?.rooms?.[id];
        if (s3d && room3d?.openingMode === 'structured') {
          const wallMeta = new Map<string, { wall: typeof s3d.walls[number]; faces: typeof s3d.walls[number]['faces'] }>();
          for (const w of s3d.walls) {
            const matching = w.faces.filter(f => f.zoneId === id);
            if (matching.length > 0) wallMeta.set(w.id, { wall: w, faces: matching });
          }
          const rawScale = inputs.scales[id];
          const scaleDec = rawScale != null && Number(rawScale) > 0 ? d(rawScale) : null;
          const zonePtsById = new Map<string, readonly Point[]>();
          for (const zItem of zones) {
            if (zItem?.id && zItem.points) zonePtsById.set(zItem.id, zItem.points);
          }
          for (const cz of changes.canvas?.zones ?? []) {
            if (cz?.id && cz.points) zonePtsById.set(cz.id, cz.points);
          }
          const exactFaceIntervalM = (
            w: typeof s3d.walls[number],
            f: typeof s3d.walls[number]['faces'][number],
          ): [DecimalValue, DecimalValue] | null => {
            if (!scaleDec) return null;
            const pts = zonePtsById.get(f.zoneId);
            if (!pts || f.edgeIndex < 0 || f.edgeIndex >= pts.length - 1) return null;
            const ax = d(String(w.a[0]));
            const ay = d(String(w.a[1]));
            const bx = d(String(w.b[0]));
            const by = d(String(w.b[1]));
            const p0x = d(String(pts[f.edgeIndex][0]));
            const p0y = d(String(pts[f.edgeIndex][1]));
            const p1x = d(String(pts[f.edgeIndex + 1][0]));
            const p1y = d(String(pts[f.edgeIndex + 1][1]));
            const wdx = bx.subtract(ax);
            const wdy = by.subtract(ay);
            const isZero = (v: DecimalValue) => !ZERO.lessThan(v) && !v.lessThan(ZERO);
            const absDec = (v: DecimalValue) => (v.lessThan(ZERO) ? ZERO.subtract(v) : v);
            let wlenSrc: DecimalValue;
            let d0: DecimalValue;
            let d1: DecimalValue;
            if (isZero(wdy) && !isZero(wdx)) {
              const neg = wdx.lessThan(ZERO);
              wlenSrc = absDec(wdx);
              d0 = neg ? ax.subtract(p0x) : p0x.subtract(ax);
              d1 = neg ? ax.subtract(p1x) : p1x.subtract(ax);
            } else if (isZero(wdx) && !isZero(wdy)) {
              const neg = wdy.lessThan(ZERO);
              wlenSrc = absDec(wdy);
              d0 = neg ? ay.subtract(p0y) : p0y.subtract(ay);
              d1 = neg ? ay.subtract(p1y) : p1y.subtract(ay);
            } else {
              const lenNum = Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]);
              if (lenNum <= 1e-9) return null;
              wlenSrc = d(lenNum.toFixed(12));
              d0 = p0x.subtract(ax).multiply(wdx).add(p0y.subtract(ay).multiply(wdy)).divide(wlenSrc, 14, 'half');
              d1 = p1x.subtract(ax).multiply(wdx).add(p1y.subtract(ay).multiply(wdy)).divide(wlenSrc, 14, 'half');
            }
            const lo = max(ZERO, min(wlenSrc, min(d0, d1)));
            const hi = max(lo, min(wlenSrc, max(d0, d1)));
            return [lo.multiply(scaleDec), hi.multiply(scaleDec)];
          };
          let areaDeduct = ZERO;
          let skirtingCut = ZERO;
          const sillThresh = d('0.05');
          for (const op of s3d.openings) {
            if (op.status !== 'confirmed') continue;
            const entry = wallMeta.get(op.wallId);
            if (!entry) continue;
            const { wall: w, faces } = entry;
            const opStart = d(op.offsetM);
            const opW = d(op.widthM);
            const opEnd = opStart.add(opW);
            const sillM = d(op.sillM);
            const headM = min(heightM, d(op.headM));
            const effH = max(ZERO, headM.subtract(sillM));
            const wLenM = scaleDec
              ? d(Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]).toFixed(12)).multiply(scaleDec)
              : null;
            let effW = ZERO;
            for (const f of faces) {
              const exactSpan = exactFaceIntervalM(w, f);
              if (exactSpan) {
                const [fStart, fEnd] = exactSpan;
                const lo = max(opStart, fStart);
                const hi = min(opEnd, fEnd);
                effW = effW.add(max(ZERO, hi.subtract(lo)));
              } else if (f.startM != null && f.endM != null) {
                const fStart = d(f.startM);
                const fEnd = d(f.endM);
                const lo = max(opStart, fStart);
                const hi = min(opEnd, fEnd);
                effW = effW.add(max(ZERO, hi.subtract(lo)));
              } else if (f.startT != null && f.endT != null && wLenM) {
                const fStart = d(f.startT).multiply(wLenM);
                const fEnd = d(f.endT).multiply(wLenM);
                const lo = max(opStart, fStart);
                const hi = min(opEnd, fEnd);
                effW = effW.add(max(ZERO, hi.subtract(lo)));
              } else {
                effW = effW.add(opW);
              }
            }
            effW = min(opW, effW);
            if (!ZERO.lessThan(effW)) continue;
            areaDeduct = areaDeduct.add(effW.multiply(effH));
            if (op.interruptsSkirting && !sillThresh.lessThan(sillM)) {
              skirtingCut = skirtingCut.add(effW);
            }
          }
          wallArea = max(ZERO, perimeter.multiply(heightM).subtract(areaDeduct));
          skirting = max(ZERO, perimeter.subtract(min(perimeter, skirtingCut)));
        } else {
          const openings = d(wall.openingDeductionM2);
          wallArea = max(ZERO, perimeter.multiply(heightM).subtract(openings));
          const doorWidth = openings.multiply(d(3)).divide(d(7), 2, 'half');
          skirting = perimeter.subtract(min(perimeter.multiply(d('.4')), doorWidth));
        }
      }
      add('material', 'wall', zone, { ...spec, pack: spec.packSizeM2 }, wallArea, spec.wasteRate);
      addDetail(wall.detailId, zone, skirting);
      addLabor('wall', zone, wallArea);
    }

    const ceiling = cfg.ceilings[id];
    if (ceiling?.enabled) {
      const spec = library.ceiling.find(row => row.id === ceiling.materialId)!;
      const sheet = ceiling.moduleSize === '按覆盖面积' ? undefined : d(library.modules[ceiling.moduleSize].areaM2);
      const pack = sheet && spec.panelsPerPack ? sheet.multiply(d(spec.panelsPerPack)).text() : spec.packSizeM2;
      add('material', 'ceiling', zone, { ...spec, pack, sheet, packUnit: spec.packUnit ?? (spec.panelsPerPack === 1 ? '张' : '箱') },
        net, spec.wasteRate, ceiling.moduleSize);
      cove = ceiling.coveLengthM == null ? perimeter : d(ceiling.coveLengthM);
      addDetail(ceiling.coveDetailId, zone, cove);
      addLabor('ceiling', zone, net);
    }
    rooms[id] = { perimeter: text(perimeter), floor: text(net), floorPrimary: text(primary), floorSecondary: text(secondary), wall: text(wallArea),
      ceiling: ceiling?.enabled ? text(net) : null, seam: text(seam), skirting: text(skirting), cove: text(cove) };
  }

  const work: PricedRow[] = [];
  for (const group of groups.values()) {
    const { layer, surface, rule } = group;
    const net = group.unknownQuantity ? null : group.net;
    const required = group.unknownQuantity ? null : group.required;
    const isNetAreaEstimate = rule.packUnit === 'm²(净量)' && rule.priceUnit !== 'pack';
    const pack = rule.pack != null && !isNetAreaEstimate ? d(rule.pack) : null;
    let price = rule.unitPrice != null ? d(rule.unitPrice) : null;
    const isRangeOnly = price === null && rule.priceTier === 'range' && rule.rangeLow != null && rule.rangeHigh != null;
    let packs = null, purchase = null, cost = null;
    let rangeAmountLow: string | null = null, rangeAmountHigh: string | null = null;
    let scenarioEstimate: ScenarioEstimate | null = null;
    if (required !== null && (pack || layer === 'labor' || isNetAreaEstimate)) {
      if (pack) {
        packs = wholePacks(required, pack);
        purchase = packs.multiply(pack);
      } else purchase = required;
      const perPack = rule.priceUnit === 'pack';
      const moq = d(rule.moq ?? 0);
      if (pack && moq.coefficient > 0n) {
        packs = max(packs!, wholePacks(moq, perPack ? ONE : pack));
        purchase = packs.multiply(pack);
      } else if (!pack && moq.coefficient > 0n && !perPack && purchase !== null) {
        purchase = max(purchase, moq);
      }
      const basis = perPack ? packs! : purchase;
      if (price !== null) {
        const sortedTiers = [...(rule.tiers ?? [])].sort((a, b) => {
          const da = d(a.min_quantity), db = d(b.min_quantity);
          return da.lessThan(db) ? -1 : db.lessThan(da) ? 1 : 0;
        });
        for (const tier of sortedTiers) if (!basis.lessThan(d(tier.min_quantity))) price = d(tier.unit_price);
        if (isNetAreaEstimate && layer === 'material') {
          scenarioEstimate = {
            unitPrice: price.text(),
            amount: money(basis.multiply(price)).text(true),
            source: '按净量预估（包装待核）',
          };
        } else {
          cost = money(basis.multiply(price));
        }
      } else if (isRangeOnly) {
        rangeAmountLow = money(basis.multiply(d(rule.rangeLow!))).text(true);
        rangeAmountHigh = money(basis.multiply(d(rule.rangeHigh!))).text(true);
      }
      const anchorSpec = rule.scenarioAnchor;
      if (price === null && anchorSpec && anchorSpec.unitPrice != null && purchase !== null) {
        const anchorPrice = d(anchorSpec.unitPrice);
        scenarioEstimate = {
          unitPrice: anchorPrice.text(),
          amount: money(purchase.multiply(anchorPrice)).text(true),
          source: anchorSpec.source || anchorSpec.basisLabel || '锚点预估',
        };
      }
    }
    const status: SpatialStatus = isRangeOnly ? 'range_only' : price === null ? 'unpriced' : net === null ? 'quantity_pending'
      : (purchase === null || (isNetAreaEstimate && layer === 'material')) ? 'pack_pending'
      : rule.incompleteBoundary ? 'boundary_pending' : 'complete';
    const priced: PricedRow = { cost, row: {
      layer, surface, id: rule.id, name: rule.name, zoneIds: [...group.zoneNet.keys()],
      zoneNetQuantities: Object.fromEntries([...group.zoneNet].map(([id, qty]) => [id, text(qty)])), moduleSize: group.moduleSize,
      quantityUnit: surface === 'detail' ? 'm' : 'm2', netQuantity: text(net), requiredQuantity: text(required),
      packCount: text(packs), packSize: text(pack), packUnit: rule.packUnit ?? null,
      sheetCount: required && rule.sheet ? wholePacks(required, rule.sheet).text() : null,
      purchaseQuantity: text(purchase), unitPrice: text(price), priceUnit: rule.priceUnit ?? (surface === 'detail' ? 'm' : 'm2'),
      priceTier: rule.priceTier, source: rule.source || rule.sourceUrl || null, status, amount: null, knownAmount: null,
      rangeAmountLow, rangeAmountHigh, scenarioEstimate,
    } };
    work.push(priced);
    if (cost != null && rule.quoteId && (rule.freight != null || rule.taxRate != null)) {
      const key = JSON.stringify([rule.quoteId, group.delivery]);
      if (!orders.has(key)) orders.set(key, []);
      orders.get(key)!.push({ priced, rule });
    }
  }

  const sum = (items: PricedRow[]) => items.reduce((t, row) => t.add(row.cost ?? ZERO), ZERO);
  const allocate = (charge: DecimalValue, items: PricedRow[]) => {
    const total = sum(items);
    let remaining = charge;
    items.forEach((item, index) => {
      const share = index === items.length - 1 ? remaining : total.coefficient > 0n
        ? charge.multiply(item.cost!).divide(total, 2, 'down') : ZERO;
      item.cost = item.cost!.add(share);
      remaining = remaining.subtract(share);
    });
  };
  for (const order of orders.values()) {
    const { rule } = order[0];
    const items = order.map(item => item.priced);
    if (rule.freight != null) allocate(money(d(rule.freight)), items);
    if (rule.taxRate != null) allocate(money(sum(items).multiply(d(rule.taxRate))), items);
  }

  const summarize = (items: PricedRow[]): Subtotal => {
    const knownSubtotal = money(sum(items)).text(true);
    const incompleteCount = items.filter(item => item.row.status !== 'complete').length;
    const unpricedCount = items.filter(item => item.row.status === 'unpriced').length;
    const rangeOnlyCount = items.filter(item => item.row.status === 'range_only').length;
    const tierSubtotals: TierSubtotals = {
      formal: money(sum(items.filter(item => item.row.priceTier === 'formal'))).text(true),
      public: money(sum(items.filter(item => item.row.priceTier === 'public'))).text(true),
      trial: money(sum(items.filter(item => item.row.priceTier === 'trial'))).text(true),
    };
    const tierCounts: TierCounts = {
      formal: items.filter(item => item.row.priceTier === 'formal' && item.row.status === 'complete').length,
      public: items.filter(item => item.row.priceTier === 'public' && item.row.status === 'complete').length,
      trial: items.filter(item => item.row.priceTier === 'trial' && item.row.status === 'complete').length,
      range: rangeOnlyCount,
      unpriced: unpricedCount,
    };
    const formalBlockedReasons: string[] = [];
    if (!items.length) formalBlockedReasons.push('NO_ITEMS');
    if (unpricedCount) formalBlockedReasons.push('HAS_UNPRICED_ITEMS');
    if (rangeOnlyCount) formalBlockedReasons.push('HAS_RANGE_ONLY_ITEMS');
    if (items.some(item => item.row.status !== 'complete' && item.row.status !== 'unpriced' && item.row.status !== 'range_only')) {
      formalBlockedReasons.push('HAS_INCOMPLETE_SPEC_OR_BOUNDARY');
    }
    if (items.some(item => item.row.status === 'complete' && item.row.priceTier === 'public')) {
      formalBlockedReasons.push('HAS_PUBLIC_REFERENCE_PRICES');
    }
    if (items.some(item => item.row.status === 'complete' && item.row.priceTier === 'trial')) {
      formalBlockedReasons.push('HAS_TRIAL_PRICES');
    }
    const formalTotal = items.length && !formalBlockedReasons.length ? tierSubtotals.formal : null;
    return {
      knownSubtotal, total: incompleteCount ? null : knownSubtotal,
      unpricedCount, rangeOnlyCount, incompleteCount,
      formalTotal, formalBlockedReasons, tierSubtotals, tierCounts,
    };
  };
  const all = summarize(work);
  const surface = (key: Surface) => summarize(work.filter(item => item.row.surface === key && item.row.layer !== 'labor'));
  const layer = (key: Layer) => summarize(work.filter(item => item.row.layer === key));
  const gap = changes.budget != null && all.total != null ? money(d(changes.budget).subtract(d(all.total))) : null;
  return { ...all, budgetGap: gap?.text(true) ?? null,
    surfaces: { floor: surface('floor'), wall: surface('wall'), ceiling: surface('ceiling'), detail: surface('detail') },
    layers: { material: layer('material'), linear: layer('linear'), labor: layer('labor') },
    rooms, rows: work.map(({ row, cost }) => ({ ...row, knownAmount: cost?.text(true) ?? null,
      amount: row.status === 'complete' ? cost?.text(true) ?? null : null })),
  };
}
