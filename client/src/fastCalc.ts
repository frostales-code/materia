/**
 * Pure client-side 60fps geometry & cost micro-kernel (< 0.1ms/frame).
 * Mirrors server/drawings.py (Shoelace formula) and server/engine.py (packaging ceiling,
 * MOQ, tier brackets, freight/tax boundary, and explicit null for unknown prices/packs).
 *
 * Used during interactive vertex dragging and drawing scale adjustment with zero HTTP
 * requests; authoritative Python Decimal totals synchronize 300ms after release.
 */
import type { Material, Quote } from './types';
import type { WorkbenchBoard, WorkbenchResponse } from './workbenchTypes';
import { getDetailAssembly, getWallMaterial } from './detailLibrary';
import { calculateSpatial, DecimalValue } from './spatialCost';

const DEC_ZERO = DecimalValue.from(0);
const DEC_ONE = DecimalValue.from(1);

export type Point2D = [number, number];

export interface StudySelectionSnapshot {
  identity: {
    material_id: string;
    material_revision: number;
    quote_id: string | null;
    quote_revision: number | null;
  };
  material: Material;
  quote: Quote | null;
}

export interface StudyChangesLike {
  measurements: Record<string, { quantity: string | null; confirmed: boolean; note: string }>;
  assignments: Record<string, string>;
  budget: string | null;
  selected_zone: string;
}

export interface StudyResultLike {
  study: {
    id: string;
    revision: number;
    kind?: string;
    source: WorkbenchBoard;
    selections?: Record<string, StudySelectionSnapshot>;
    baseline_assignments?: Record<string, string>;
    pool_floor_selections?: Record<string, Pick<StudySelectionSnapshot, 'material' | 'quote'>>;
    catalog_snapshots?: Record<string, {
      configuration?: { packSize?: string | null };
      material: Material;
      engineQuote: Quote | null;
    }>;
    changes: StudyChangesLike;
  };
  baseline: WorkbenchResponse;
  replacement: WorkbenchResponse;
  difference: string | null;
}

export interface LockedTier {
  minQuantity: number;
  unitPrice: number;
}

export interface LockedZoneRule {
  zoneId: string;
  zoneName: string;
  finishId: string;
  materialId: string | null;
  materialName: string;
  unit: string;
  packSize: number | null;
  unknownPack: boolean;
  wasteRate: number;
  moq: number;
  unitPrice: number | null;
  priceUnit: 'm2' | 'L' | 'piece' | 'pack';
  tiers: LockedTier[];
  taxMode: 'included' | 'excluded' | 'unknown';
  taxRate: number | null;
  freight: number | null;
  scope: 'material' | 'installed';
  quoteId: string | null;
  quoteRevision: number | null;
  quoteValid: boolean;
  procurementGroupKey: string;
  deliveryBatch: string;
  confirmed: boolean;
}

export interface LockedStudyConstants {
  costBoundary: 'material' | 'landed' | 'installed';
  budget: number | null;
  metersPerUnit: number;
  baseline: LockedZoneRule[];
  replacement: LockedZoneRule[];
  zoneBaseAreas: Record<string, number | null>;
  zoneBasePoints: Record<string, Point2D[] | null>;
}

export interface FastGroupResult {
  key: string;
  materialId: string | null;
  lineIds: string[];
  netQuantity: number | null;
  requiredQuantity: number | null;
  packCount: number | null;
  purchaseQuantity: number | null;
  unitPrice: number | null;
  amount: number | null;
  knownAmount: number | null;
  complete: boolean;
}

export interface FastSchemeResult {
  area: number | null;
  total: number | null;
  knownSubtotal: number;
  totalBoxes: number | null;
  totalPurchaseQty: number | null;
  groups: FastGroupResult[];
  lineAmounts: Record<string, number | null>;
}

export interface FastCalcSnapshot {
  baseline: FastSchemeResult;
  replacement: FastSchemeResult;
  difference: number | null;
  budgetGap: number | null;
  zoneAreas: Record<string, number | null>;
  computeMs: number;
}

/**
 * Shoelace formula for raw polygon area in source drawing units squared.
 * Accepts either closed rings (first === last) or open vertex lists.
 */
export function shoelaceRawArea(points: readonly Point2D[]): number {
  const len = points.length;
  if (len < 3) return 0;
  const closed = len >= 4 && points[0][0] === points[len - 1][0] && points[0][1] === points[len - 1][1];
  const n = closed ? len - 1 : len;
  if (n < 3) return 0;
  const [originX, originY] = points[0];
  let twice = 0;
  for (let i = 1; i < n - 1; i++) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[i + 1];
    twice += (x1 - originX) * (y2 - originY) - (x2 - originX) * (y1 - originY);
  }
  return Math.abs(twice) * 0.5;
}

/**
 * Polygon net area in m² given meters-per-source-unit scale factor.
 */
export function polygonAreaM2(points: readonly Point2D[], metersPerUnit: number): number {
  if (!Number.isFinite(metersPerUnit) || metersPerUnit <= 0) return 0;
  return shoelaceRawArea(points) * metersPerUnit * metersPerUnit;
}

function segmentsIntersect(a: Point2D, b: Point2D, c: Point2D, d: Point2D, includeTouch: boolean): boolean {
  const cross = (p: Point2D, q: Point2D, r: Point2D) =>
    (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const d1 = cross(a, b, c);
  const d2 = cross(a, b, d);
  const d3 = cross(c, d, a);
  const d4 = cross(c, d, b);
  if (d1 * d2 < 0 && d3 * d4 < 0) return true;
  if (!includeTouch) return false;
  const contains = (p: Point2D, q: Point2D, r: Point2D) =>
    r[0] >= Math.min(p[0], q[0]) && r[0] <= Math.max(p[0], q[0]) &&
    r[1] >= Math.min(p[1], q[1]) && r[1] <= Math.max(p[1], q[1]);
  return (d1 === 0 && contains(a, b, c)) || (d2 === 0 && contains(a, b, d)) ||
    (d3 === 0 && contains(c, d, a)) || (d4 === 0 && contains(c, d, b));
}

export function isPolygonSelfIntersecting(points: readonly Point2D[], includeTouch = false): boolean {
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

export function roundMoney(value: number): number {
  return Math.round((value + Math.sign(value) * 1e-12) * 100) / 100;
}

function floorCents(value: number): number {
  return Math.floor(value * 100 + 1e-9) / 100;
}

export function ceilPacks(
  requiredQty: number | string | DecimalValue,
  packSize: number | string | DecimalValue,
): number {
  if (typeof requiredQty === 'number' && (!Number.isFinite(requiredQty) || requiredQty <= 0)) return 0;
  if (typeof packSize === 'number' && (!Number.isFinite(packSize) || packSize <= 0)) return 0;
  const req = requiredQty instanceof DecimalValue ? requiredQty : DecimalValue.from(requiredQty);
  const pack = packSize instanceof DecimalValue ? packSize : DecimalValue.from(packSize);
  if (req.coefficient <= 0n || pack.coefficient <= 0n) return 0;
  return Number(req.divide(pack, 0, 'up').text());
}

export function formatAreaForBackend(areaM2: number): string {
  const clamped = Math.min(999999, Math.max(0.0001, areaM2));
  return clamped.toFixed(4).replace(/\.?0+$/, '');
}

export function formatMoneyFast(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '待完整计价';
  return `¥${value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatQtyFast(value: number | null | undefined, maxDecimals = 2): string {
  if (value == null || !Number.isFinite(value)) return '待确认';
  return value.toLocaleString('zh-CN', { minimumFractionDigits: 0, maximumFractionDigits: maxDecimals });
}

function toFiniteNumber(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) ? n : null;
}

function resolveZoneMaterialAndQuote(
  study: StudyResultLike['study'],
  scheme: 'baseline' | 'replacement',
  zoneId: string,
  draft: StudyChangesLike,
): { material: Material | null; quote: Quote | null; unknownPack: boolean } {
  // Confirmed workbench study (/api/poc/studies)
  if (study.selections) {
    const selKey = scheme === 'baseline'
      ? study.baseline_assignments?.[zoneId] ?? Object.values(study.baseline_assignments ?? {})[0]
      : draft.assignments[zoneId];
    const snap = selKey ? study.selections[selKey] : undefined;
    if (!snap) return { material: null, quote: null, unknownPack: true };
    const unknownPack = snap.material.pack_size == null || snap.material.pack_size === '';
    return {
      material: snap.material,
      quote: unknownPack ? null : snap.quote,
      unknownPack,
    };
  }

  // Legacy POC study (/api/poc)
  const assigned = scheme === 'baseline' ? 'poc-tile-01' : draft.assignments[zoneId];
  const catSnap = assigned ? study.catalog_snapshots?.[assigned] : undefined;
  if (catSnap) {
    const unknownPack = !catSnap.configuration?.packSize && (catSnap.material.pack_size == null || catSnap.material.pack_size === '');
    return {
      material: catSnap.material,
      quote: catSnap.engineQuote,
      unknownPack,
    };
  }
  const pooled = study.pool_floor_selections?.[assigned];
  const material = pooled?.material ?? study.source.materials.find(m => m.id === assigned) ?? null;
  const quote = pooled ? pooled.quote : (study.source.quotes.find(q => q.material_id === material?.id) ?? null);
  const unknownPack = !material || material.pack_size == null || material.pack_size === '';
  return { material, quote: unknownPack ? null : quote, unknownPack };
}

function quoteIsValidForBoard(board: WorkbenchBoard, material: Material | null, quote: Quote | null): boolean {
  if (!material || !quote) return false;
  if (quote.status !== 'approved') return false;
  if (quote.currency !== 'CNY') return false;
  if (quote.material_id !== material.id) return false;
  if (material.revision != null && quote.material_revision !== material.revision) return false;
  if (board.region && quote.region && board.region !== quote.region) return false;
  if (!board.region || !quote.region) return false;
  if (quote.price_unit !== material.unit && quote.price_unit !== 'pack') return false;
  if (board.cost_boundary !== 'installed' && quote.scope === 'installed') return false;
  if (board.estimate_mode === 'project_quote') {
    if (quote.price_kind !== 'project_quote') return false;
    if (!quote.valid_until || quote.valid_until < board.as_of) return false;
  }
  if (quote.quoted_on > board.as_of) return false;
  if (board.cost_boundary !== 'material') {
    if (quote.tax_mode === 'unknown' || (quote.tax_mode === 'excluded' && quote.tax_rate == null)) return false;
    if (quote.freight == null) return false;
    if (board.cost_boundary === 'installed' && quote.scope !== 'installed') return false;
  }
  return true;
}

/**
 * Pre-locks all material/quote/packaging constants into flat JS arrays once per
 * study load or material change, so per-frame dragging only performs arithmetic.
 */
export function buildLockedConstants(
  result: StudyResultLike,
  draft: StudyChangesLike,
  drawingScaleFactor: number | null,
): LockedStudyConstants {
  const { study } = result;
  const source = study.source;
  const zoneBaseAreas: Record<string, number | null> = {};
  const zoneBasePoints: Record<string, Point2D[] | null> = {};

  let inferredScale = drawingScaleFactor && drawingScaleFactor > 0 ? drawingScaleFactor : 0;

  for (const z of source.zones) {
    const m = draft.measurements[z.id];
    const baseQty = m?.confirmed ? toFiniteNumber(m.quantity) : null;
    zoneBaseAreas[z.id] = baseQty;
    zoneBasePoints[z.id] = z.points && z.points.length >= 4
      ? z.points.map(([x, y]) => [x, y] as Point2D)
      : null;

    if (inferredScale <= 0 && zoneBasePoints[z.id]) {
      const srcQty = toFiniteNumber(z.quantity);
      const raw = shoelaceRawArea(zoneBasePoints[z.id]!);
      if (srcQty && srcQty > 0 && raw > 0) {
        inferredScale = Math.sqrt(srcQty / raw);
      }
    }
  }

  const buildScheme = (scheme: 'baseline' | 'replacement'): LockedZoneRule[] => {
    const board = result[scheme].board;
    return source.zones.map(z => {
      const { material, quote, unknownPack } = resolveZoneMaterialAndQuote(study, scheme, z.id, draft);
      const packSize = unknownPack ? null : toFiniteNumber(material?.pack_size);
      const unitPrice = toFiniteNumber(quote?.unit_price);
      const moq = toFiniteNumber(quote?.moq) ?? 0;
      const wasteRate = toFiniteNumber(z.waste_rate) ?? 0;
      const taxRate = toFiniteNumber(quote?.tax_rate);
      const freight = toFiniteNumber(quote?.freight);
      const tiers: LockedTier[] = (quote?.tiers ?? [])
        .map(t => ({
          minQuantity: toFiniteNumber(t.min_quantity) ?? 0,
          unitPrice: toFiniteNumber(t.unit_price) ?? (unitPrice ?? 0),
        }))
        .sort((a, b) => a.minQuantity - b.minQuantity);

      const batch = z.batch ?? '';
      const deliveryBatch = z.delivery_batch ?? '';
      const materialId = material?.id ?? null;
      const quoteId = quote?.id ?? null;
      const quoteRevision = quote?.revision ?? null;
      const procurementGroupKey = JSON.stringify([materialId, quoteId, quoteRevision, batch, deliveryBatch, z.unit]);
      const valid = !unknownPack && quoteIsValidForBoard(board, material, quote) && unitPrice !== null;

      return {
        zoneId: z.id,
        zoneName: z.name,
        finishId: z.finish_id,
        materialId,
        materialName: material?.name ?? '待选材料',
        unit: z.unit,
        packSize,
        unknownPack,
        wasteRate,
        moq,
        unitPrice,
        priceUnit: (quote?.price_unit as LockedZoneRule['priceUnit']) ?? 'm2',
        tiers,
        taxMode: (quote?.tax_mode as LockedZoneRule['taxMode']) ?? 'unknown',
        taxRate,
        freight,
        scope: (quote?.scope as LockedZoneRule['scope']) ?? 'material',
        quoteId,
        quoteRevision,
        quoteValid: valid,
        procurementGroupKey,
        deliveryBatch,
        confirmed: Boolean(draft.measurements[z.id]?.confirmed),
      };
    });
  };

  return {
    costBoundary: (source.cost_boundary as LockedStudyConstants['costBoundary']) || 'material',
    budget: toFiniteNumber(draft.budget),
    metersPerUnit: inferredScale > 0 ? inferredScale : 1,
    baseline: buildScheme('baseline'),
    replacement: buildScheme('replacement'),
    zoneBaseAreas,
    zoneBasePoints,
  };
}

function allocateProportionally(totalAmount: number, entries: { id: string; weight: number }[]): Map<string, number> {
  const result = new Map<string, number>();
  let totalWeight = 0;
  for (const e of entries) totalWeight += e.weight;
  let remaining = totalAmount;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const part = i === entries.length - 1
      ? roundMoney(remaining)
      : totalWeight > 0
        ? floorCents((totalAmount * e.weight) / totalWeight)
        : 0;
    remaining = roundMoney(remaining - part);
    result.set(e.id, part);
  }
  return result;
}

function evaluateScheme(
  rules: readonly LockedZoneRule[],
  costBoundary: LockedStudyConstants['costBoundary'],
  zoneAreas: Record<string, number | null>,
): FastSchemeResult {
  const grouped = new Map<string, LockedZoneRule[]>();
  let areaSum = 0;
  let allAreaKnown = rules.length > 0;

  for (const r of rules) {
    const area = zoneAreas[r.zoneId];
    if (r.unit === 'm2') {
      if (area == null || !Number.isFinite(area) || area < 0) {
        allAreaKnown = false;
      } else {
        areaSum += area;
      }
    }
    const list = grouped.get(r.procurementGroupKey);
    if (list) list.push(r);
    else grouped.set(r.procurementGroupKey, [r]);
  }

  const groups: FastGroupResult[] = [];
  const orders = new Map<string, { rule: LockedZoneRule; group: FastGroupResult }[]>();
  const groupRuleMap = new Map<string, LockedZoneRule[]>();
  let serial = 0;

  for (const [, list] of grouped) {
    serial++;
    const head = list[0];
    const gKey = `group-${serial}`;
    const lineIds = list.map(r => r.zoneId);
    const hasMissingQty = list.some(r => {
      const a = zoneAreas[r.zoneId];
      return !r.confirmed || a == null || !Number.isFinite(a) || a < 0;
    });

    if (!head.materialId || hasMissingQty) {
      groups.push({
        key: gKey,
        materialId: head.materialId,
        lineIds,
        netQuantity: null,
        requiredQuantity: null,
        packCount: null,
        purchaseQuantity: null,
        unitPrice: null,
        amount: null,
        knownAmount: null,
        complete: false,
      });
      groupRuleMap.set(gKey, list);
      continue;
    }

    let netQtyDec = DEC_ZERO;
    let requiredQtyDec = DEC_ZERO;
    for (const r of list) {
      const aDec = DecimalValue.from(zoneAreas[r.zoneId]!);
      netQtyDec = netQtyDec.add(aDec);
      requiredQtyDec = requiredQtyDec.add(aDec.multiply(DEC_ONE.add(DecimalValue.from(r.wasteRate))));
    }
    const netQty = Number(netQtyDec.text());
    const requiredQty = Number(requiredQtyDec.text());

    let packCountDec: DecimalValue | null = null;
    let purchaseQtyDec: DecimalValue | null = null;
    const packDec = head.packSize !== null && head.packSize > 0 ? DecimalValue.from(head.packSize) : null;
    if (head.unknownPack) {
      packCountDec = null;
      purchaseQtyDec = null;
    } else if (packDec !== null) {
      packCountDec = requiredQtyDec.coefficient <= 0n ? DEC_ZERO : requiredQtyDec.divide(packDec, 0, 'up');
      purchaseQtyDec = packCountDec.multiply(packDec);
    } else {
      purchaseQtyDec =
        head.unit === 'piece'
          ? (requiredQtyDec.coefficient <= 0n ? DEC_ZERO : requiredQtyDec.divide(DEC_ONE, 0, 'up'))
          : requiredQtyDec;
    }

    const packCountInitial = packCountDec ? Number(packCountDec.text()) : null;
    const purchaseQtyInitial = purchaseQtyDec ? Number(purchaseQtyDec.text()) : null;

    if (!head.quoteValid || head.unitPrice === null || purchaseQtyDec === null) {
      groups.push({
        key: gKey,
        materialId: head.materialId,
        lineIds,
        netQuantity: netQty,
        requiredQuantity: requiredQty,
        packCount: packCountInitial,
        purchaseQuantity: purchaseQtyInitial,
        unitPrice: head.unitPrice,
        amount: null,
        knownAmount: null,
        complete: false,
      });
      groupRuleMap.set(gKey, list);
      continue;
    }

    if (requiredQtyDec.coefficient === 0n && purchaseQtyDec.coefficient === 0n) {
      groups.push({
        key: gKey,
        materialId: head.materialId,
        lineIds,
        netQuantity: 0,
        requiredQuantity: 0,
        packCount: 0,
        purchaseQuantity: 0,
        unitPrice: head.unitPrice,
        amount: 0,
        knownAmount: 0,
        complete: true,
      });
      groupRuleMap.set(gKey, list);
      continue;
    }

    let basisDec = head.priceUnit === 'pack' ? (packCountDec ?? DEC_ZERO) : purchaseQtyDec;
    const moqDec = DecimalValue.from(head.moq);
    if (moqDec.coefficient > 0n && basisDec.lessThan(moqDec)) {
      if (head.priceUnit === 'pack' && packDec !== null) {
        packCountDec = moqDec.divide(DEC_ONE, 0, 'up');
        purchaseQtyDec = packCountDec.multiply(packDec);
        basisDec = packCountDec;
      } else if (packDec !== null) {
        packCountDec = moqDec.divide(packDec, 0, 'up');
        purchaseQtyDec = packCountDec.multiply(packDec);
        basisDec = purchaseQtyDec;
      } else {
        purchaseQtyDec = head.unit === 'piece' ? moqDec.divide(DEC_ONE, 0, 'up') : moqDec;
        basisDec = purchaseQtyDec;
      }
    }

    let unitPriceDec = DecimalValue.from(head.unitPrice);
    for (const tier of head.tiers) {
      if (!basisDec.lessThan(DecimalValue.from(tier.minQuantity))) {
        unitPriceDec = DecimalValue.from(tier.unitPrice);
      }
    }

    const baseAmount = Number(basisDec.multiply(unitPriceDec).divide(DEC_ONE, 2, 'half').text());
    const group: FastGroupResult = {
      key: gKey,
      materialId: head.materialId,
      lineIds,
      netQuantity: netQty,
      requiredQuantity: requiredQty,
      packCount: packCountDec ? Number(packCountDec.text()) : null,
      purchaseQuantity: Number(purchaseQtyDec.text()),
      unitPrice: Number(unitPriceDec.text()),
      amount: baseAmount,
      knownAmount: baseAmount,
      complete: true,
    };
    groups.push(group);
    groupRuleMap.set(gKey, list);

    if (costBoundary !== 'material' && head.quoteId) {
      const orderKey = `${head.quoteId}::${head.deliveryBatch}`;
      const bucket = orders.get(orderKey);
      if (bucket) bucket.push({ rule: head, group });
      else orders.set(orderKey, [{ rule: head, group }]);
    }
  }

  // Freight & tax allocation when cost_boundary is landed / installed
  for (const [, bucket] of orders) {
    const head = bucket[0].rule;
    if (head.freight !== null && head.freight > 0) {
      const freightAlloc = allocateProportionally(
        roundMoney(head.freight),
        bucket.map(b => ({ id: b.group.key, weight: b.group.knownAmount ?? 0 })),
      );
      for (const b of bucket) {
        const share = freightAlloc.get(b.group.key) ?? 0;
        b.group.knownAmount = roundMoney((b.group.knownAmount ?? 0) + share);
        if (b.group.complete) b.group.amount = b.group.knownAmount;
      }
    }
    if (head.taxMode === 'excluded' && head.taxRate !== null && head.taxRate > 0) {
      const totalBase = bucket.reduce((sum, b) => sum + (b.group.knownAmount ?? 0), 0);
      const taxAlloc = allocateProportionally(
        roundMoney(totalBase * head.taxRate),
        bucket.map(b => ({ id: b.group.key, weight: b.group.knownAmount ?? 0 })),
      );
      for (const b of bucket) {
        const share = taxAlloc.get(b.group.key) ?? 0;
        b.group.knownAmount = roundMoney((b.group.knownAmount ?? 0) + share);
        if (b.group.complete) b.group.amount = b.group.knownAmount;
      }
    }
  }

  let knownSubtotal = 0;
  let allComplete = groups.length > 0;
  let totalBoxes = 0;
  let allBoxesKnown = groups.length > 0;
  let totalPurchaseQty = 0;
  let allPurchaseKnown = groups.length > 0;
  const lineAmounts: Record<string, number | null> = {};

  for (const g of groups) {
    if (!g.complete) allComplete = false;
    if (g.knownAmount != null) knownSubtotal = roundMoney(knownSubtotal + g.knownAmount);
    if (g.packCount == null) allBoxesKnown = false;
    else totalBoxes += g.packCount;
    if (g.purchaseQuantity == null) allPurchaseKnown = false;
    else totalPurchaseQty += g.purchaseQuantity;

    const members = groupRuleMap.get(g.key) ?? [];
    if (g.complete && g.knownAmount != null) {
      const alloc = allocateProportionally(
        g.knownAmount,
        members.map(r => ({ id: r.zoneId, weight: zoneAreas[r.zoneId] ?? 0 })),
      );
      for (const r of members) lineAmounts[r.zoneId] = alloc.get(r.zoneId) ?? 0;
    } else {
      for (const r of members) lineAmounts[r.zoneId] = null;
    }
  }

  return {
    area: allAreaKnown ? areaSum : null,
    total: allComplete ? knownSubtotal : null,
    knownSubtotal,
    totalBoxes: allBoxesKnown ? totalBoxes : null,
    totalPurchaseQty: allPurchaseKnown ? totalPurchaseQty : null,
    groups,
    lineAmounts,
  };
}

/**
 * Executes the entire two-scheme recalculation in pure memory (< 0.1ms/frame).
 */
export function evaluateFastCalc(
  constants: LockedStudyConstants,
  areaOverrides?: Record<string, number | null>,
): FastCalcSnapshot {
  const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
  const zoneAreas: Record<string, number | null> = { ...constants.zoneBaseAreas };
  if (areaOverrides) {
    for (const [zid, val] of Object.entries(areaOverrides)) {
      zoneAreas[zid] = val;
    }
  }

  const baseline = evaluateScheme(constants.baseline, constants.costBoundary, zoneAreas);
  const replacement = evaluateScheme(constants.replacement, constants.costBoundary, zoneAreas);

  const difference = baseline.total !== null && replacement.total !== null
    ? roundMoney(replacement.total - baseline.total)
    : null;
  const budgetGap = constants.budget !== null && replacement.total !== null
    ? roundMoney(constants.budget - replacement.total)
    : null;

  const computeMs = typeof performance !== 'undefined' ? performance.now() - t0 : 0;

  return {
    baseline,
    replacement,
    difference,
    budgetGap,
    zoneAreas,
    computeMs,
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Architectural Wall Boundary Clamping, Room Splicing & Wall/Detail 60fps Math
 * ───────────────────────────────────────────────────────────────────────────── */

function openVertices(poly: readonly Point2D[]): Point2D[] {
  if (poly.length >= 4 && poly[0][0] === poly[poly.length - 1][0] && poly[0][1] === poly[poly.length - 1][1]) {
    return poly.slice(0, -1) as Point2D[];
  }
  return poly.slice() as Point2D[];
}

export function polygonBounds(points: readonly Point2D[]): { minX: number; maxX: number; minY: number; maxY: number } {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return { minX, maxX, minY, maxY };
}

export function polygonPerimeterM(points: readonly Point2D[], metersPerUnit: number): number {
  const verts = openVertices(points);
  if (verts.length < 3 || !Number.isFinite(metersPerUnit) || metersPerUnit <= 0) return 0;
  let total = 0;
  for (let i = 0; i < verts.length; i++) {
    const a = verts[i];
    const b = verts[(i + 1) % verts.length];
    total += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  return total * metersPerUnit;
}

function closestOnSegment(p: Point2D, a: Point2D, b: Point2D): { point: Point2D; distSq: number } {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) {
    const ddx = p[0] - a[0];
    const ddy = p[1] - a[1];
    return { point: [a[0], a[1]], distSq: ddx * ddx + ddy * ddy };
  }
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq));
  const cx = a[0] + t * dx;
  const cy = a[1] + t * dy;
  const ddx = p[0] - cx;
  const ddy = p[1] - cy;
  return { point: [cx, cy], distSq: ddx * ddx + ddy * ddy };
}

export function pointInPolygon(pt: Point2D, poly: readonly Point2D[]): boolean {
  const verts = openVertices(poly);
  const n = verts.length;
  if (n < 3) return false;
  const [px, py] = pt;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const [xi, yi] = verts[i];
    const [xj, yj] = verts[j];
    const onEdge = closestOnSegment(pt, verts[j], verts[i]).distSq < 1e-8;
    if (onEdge) return true;
    const intersect = (yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Hard architectural wall constraint: keeps any dragged floor vertex strictly INSIDE
 * or ON the room's original wall boundary polygon, with magnetic corner/edge snap.
 */
export function clampPointToPolygon(
  pt: Point2D,
  wallPoly: readonly Point2D[],
  snapTol = 0,
): { point: Point2D; clamped: boolean; snapped: boolean } {
  const verts = openVertices(wallPoly);
  const n = verts.length;
  if (n < 3) return { point: pt, clamped: false, snapped: false };

  // Check corner snap first
  if (snapTol > 0) {
    const snapSq = snapTol * snapTol;
    for (const v of verts) {
      const dx = pt[0] - v[0];
      const dy = pt[1] - v[1];
      if (dx * dx + dy * dy <= snapSq) {
        return { point: [v[0], v[1]], clamped: !pointInPolygon(pt, wallPoly), snapped: true };
      }
    }
  }

  let bestPt: Point2D = verts[0];
  let bestDistSq = Infinity;
  for (let i = 0; i < n; i++) {
    const hit = closestOnSegment(pt, verts[i], verts[(i + 1) % n]);
    if (hit.distSq < bestDistSq) {
      bestDistSq = hit.distSq;
      bestPt = hit.point;
    }
  }

  const inside = pointInPolygon(pt, wallPoly);
  if (!inside) {
    return { point: bestPt, clamped: true, snapped: true };
  }
  if (snapTol > 0 && bestDistSq <= (snapTol * 0.65) * (snapTol * 0.65)) {
    return { point: bestPt, clamped: false, snapped: true };
  }
  return { point: pt, clamped: false, snapped: false };
}

function clipHalfPlane(verts: readonly Point2D[], axis: 'x' | 'y', cut: number, keepLower: boolean): Point2D[] {
  const n = verts.length;
  if (n < 3) return [];
  const idx = axis === 'x' ? 0 : 1;
  const inside = (p: Point2D) => keepLower ? p[idx] <= cut + 1e-9 : p[idx] >= cut - 1e-9;
  const intersect = (a: Point2D, b: Point2D): Point2D => {
    const denom = b[idx] - a[idx];
    if (Math.abs(denom) < 1e-12) return [a[0], a[1]];
    const t = Math.max(0, Math.min(1, (cut - a[idx]) / denom));
    return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
  };

  const out: Point2D[] = [];
  for (let i = 0; i < n; i++) {
    const curr = verts[i];
    const prev = verts[(i + n - 1) % n];
    const currIn = inside(curr);
    const prevIn = inside(prev);
    if (currIn) {
      if (!prevIn) out.push(intersect(prev, curr));
      out.push(curr);
    } else if (prevIn) {
      out.push(intersect(prev, curr));
    }
  }

  // Deduplicate adjacent tiny segments and close ring
  const cleaned: Point2D[] = [];
  for (const p of out) {
    const last = cleaned[cleaned.length - 1];
    if (!last || Math.hypot(p[0] - last[0], p[1] - last[1]) > 1e-6) {
      cleaned.push(p);
    }
  }
  if (cleaned.length >= 2) {
    const first = cleaned[0];
    const last = cleaned[cleaned.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-6) cleaned.pop();
  }
  if (cleaned.length < 3) return [];
  return [...cleaned, [cleaned[0][0], cleaned[0][1]]];
}

export interface SpliceSplitGeometry {
  primary: Point2D[];
  secondary: Point2D[];
  seam: [Point2D, Point2D] | null;
  seamLengthUnits: number;
  cutCoord: number;
}

/**
 * Splits a room wall polygon cleanly along an axis ('x' vertical cut or 'y' horizontal cut)
 * at normalized ratio (0.12..0.88), returning exact primary/secondary closed polygons
 * and the architectural splice seam line segment.
 */
export function clipPolygonByAxis(
  wallPoly: readonly Point2D[],
  axis: 'x' | 'y',
  ratio: number,
): SpliceSplitGeometry {
  const verts = openVertices(wallPoly);
  const b = polygonBounds(verts);
  const clampedRatio = Math.max(0.12, Math.min(0.88, ratio));
  const cutCoord = axis === 'x'
    ? b.minX + (b.maxX - b.minX) * clampedRatio
    : b.minY + (b.maxY - b.minY) * clampedRatio;

  const primary = clipHalfPlane(verts, axis, cutCoord, true);
  const secondary = clipHalfPlane(verts, axis, cutCoord, false);

  // Extract seam endpoints where polygon edges cross cutCoord
  const idx = axis === 'x' ? 0 : 1;
  const other = axis === 'x' ? 1 : 0;
  const crossings: Point2D[] = [];
  for (let i = 0; i < verts.length; i++) {
    const a = verts[i];
    const c = verts[(i + 1) % verts.length];
    const da = a[idx] - cutCoord;
    const dc = c[idx] - cutCoord;
    if ((da <= 1e-7 && dc >= -1e-7) || (da >= -1e-7 && dc <= 1e-7)) {
      if (Math.abs(c[idx] - a[idx]) > 1e-9) {
        const t = Math.max(0, Math.min(1, (cutCoord - a[idx]) / (c[idx] - a[idx])));
        const pt: Point2D = [a[0] + t * (c[0] - a[0]), a[1] + t * (c[1] - a[1])];
        if (!crossings.some(p => Math.hypot(p[0] - pt[0], p[1] - pt[1]) < 1e-4)) {
          crossings.push(pt);
        }
      }
    }
  }
  crossings.sort((p, q) => p[other] - q[other]);
  const seam: [Point2D, Point2D] | null = crossings.length >= 2
    ? [crossings[0], crossings[crossings.length - 1]]
    : null;
  const seamLengthUnits = seam ? Math.hypot(seam[1][0] - seam[0][0], seam[1][1] - seam[0][1]) : 0;

  return { primary, secondary, seam, seamLengthUnits, cutCoord };
}

export interface RoomWallConfig {
  enabled: boolean;
  materialId: string;
  heightM: number;
  openingDeductionM2: number;
  detailId: string;
}

export interface RoomSpliceConfig {
  enabled: boolean;
  axis: 'x' | 'y';
  ratio: number; // 0.12..0.88
  secondaryMaterialId: string;
  detailId: string;
}

export interface FloorCandidateRef {
  id: string;
  name: string;
  packSize: number | null;
  unitPrice: number | null;
  color: string;
}

export interface SpatialCompositeSnapshot {
  // Primary floor (from backend-aligned fastCalc)
  primaryFloorTotal: number | null;
  // Secondary spliced floor patches
  spliceAreaM2: number;
  spliceBoxes: number | null;
  spliceFloorCost: number | null;
  spliceSeamLengthM: number;
  spliceDetailBars: number;
  spliceDetailCost: number;
  // Wall finishes
  wallNetAreaM2: number;
  wallEnabledCount: number;
  wallMaterialCost: number | null;
  wallPerimeterNetM: number;
  wallDetailBars: number;
  wallDetailCost: number;
  // Unified totals
  totalDetailCost: number;
  totalAddonCost: number | null;
  grandTotal: number | null;
  knownGrandSubtotal: number;
  grandBudgetGap: number | null;
  perZoneWallAreaM2: Record<string, number>;
  perZoneSpliceAreaM2: Record<string, number>;
  perZoneSeamLengthM: Record<string, number>;
}

/**
 * Evaluates Floor Primary + Floor Splice + Wall Finishes + Architectural Details
 * simultaneously in < 0.05ms per frame!
 */
function evaluateLegacySpatialComposite(params: {
  primaryFloorTotal: number | null;
  primaryFloorKnownSubtotal: number;
  budget: number | null;
  zoneIds: string[];
  wallPolygonsByZone: Record<string, Point2D[]>;
  primaryAreasByZone: Record<string, number | null>;
  metersPerUnit: number;
  roomWalls: Record<string, RoomWallConfig>;
  roomSplices: Record<string, RoomSpliceConfig>;
  floorCandidates: FloorCandidateRef[];
}): SpatialCompositeSnapshot {
  const {
    primaryFloorTotal,
    primaryFloorKnownSubtotal,
    budget,
    zoneIds,
    wallPolygonsByZone,
    primaryAreasByZone,
    metersPerUnit,
    roomWalls,
    roomSplices,
    floorCandidates,
  } = params;

  // 1. Floor Splice Secondary Material + Splice Junction Details
  const spliceGroups = new Map<string, { candidate: FloorCandidateRef | undefined; area: number }>();
  let spliceAreaM2 = 0;
  let spliceSeamLengthM = 0;
  const detailLengths = new Map<string, number>();
  const perZoneSpliceAreaM2: Record<string, number> = {};
  const perZoneSeamLengthM: Record<string, number> = {};

  for (const zid of zoneIds) {
    const wallPoly = wallPolygonsByZone[zid];
    const splice = roomSplices[zid];
    if (!wallPoly || wallPoly.length < 4 || !splice?.enabled) {
      perZoneSpliceAreaM2[zid] = 0;
      perZoneSeamLengthM[zid] = 0;
      continue;
    }
    const split = clipPolygonByAxis(wallPoly, splice.axis, splice.ratio);
    const secArea = polygonAreaM2(split.secondary, metersPerUnit);
    const seamM = split.seamLengthUnits * metersPerUnit;
    perZoneSpliceAreaM2[zid] = secArea;
    perZoneSeamLengthM[zid] = seamM;
    spliceAreaM2 += secArea;
    spliceSeamLengthM += seamM;

    const existing = spliceGroups.get(splice.secondaryMaterialId);
    if (existing) existing.area += secArea;
    else spliceGroups.set(splice.secondaryMaterialId, {
      candidate: floorCandidates.find(c => c.id === splice.secondaryMaterialId),
      area: secArea,
    });

    if (seamM > 0) {
      detailLengths.set(splice.detailId, (detailLengths.get(splice.detailId) ?? 0) + seamM);
    }
  }

  let spliceBoxes: number | null = spliceGroups.size > 0 ? 0 : 0;
  let spliceFloorCost: number | null = 0;
  let knownSpliceFloorCost = 0;

  for (const [, g] of spliceGroups) {
    const cand = g.candidate;
    if (!cand || cand.packSize == null || cand.packSize <= 0 || cand.unitPrice == null) {
      spliceBoxes = null;
      spliceFloorCost = null;
      continue;
    }
    const boxes = ceilPacks(g.area, cand.packSize);
    const purchase = boxes * cand.packSize;
    const cost = roundMoney(purchase * cand.unitPrice);
    knownSpliceFloorCost = roundMoney(knownSpliceFloorCost + cost);
    if (spliceBoxes !== null) spliceBoxes += boxes;
    if (spliceFloorCost !== null) spliceFloorCost = roundMoney(spliceFloorCost + cost);
  }

  let spliceDetailBars = 0;
  let spliceDetailCost = 0;
  for (const [detailId, lengthM] of detailLengths) {
    const detail = getDetailAssembly(detailId);
    const bars = ceilPacks(lengthM, detail.packLengthM);
    const billableM = bars * detail.packLengthM;
    spliceDetailBars += bars;
    spliceDetailCost = roundMoney(spliceDetailCost + billableM * (detail.unitPrice ?? 0));
  }

  // 2. Wall Finishes + Wall-Floor Transition Details
  const wallGroups = new Map<string, number>();
  const wallDetailLengths = new Map<string, number>();
  let wallNetAreaM2 = 0;
  let wallEnabledCount = 0;
  let wallPerimeterNetM = 0;
  const perZoneWallAreaM2: Record<string, number> = {};

  for (const zid of zoneIds) {
    const wallPoly = wallPolygonsByZone[zid];
    const wc = roomWalls[zid];
    if (!wallPoly || wallPoly.length < 4 || !wc?.enabled || wc.materialId === 'wall-none') {
      perZoneWallAreaM2[zid] = 0;
      continue;
    }
    // Note: wall perimeter stays anchored to the room's architectural walls (scaled by metersPerUnit)
    const perimM = polygonPerimeterM(wallPoly, metersPerUnit);
    const grossWall = perimM * wc.heightM;
    const netWall = Math.max(0, grossWall - wc.openingDeductionM2);
    perZoneWallAreaM2[zid] = netWall;
    wallNetAreaM2 += netWall;
    wallEnabledCount += 1;

    // Approximate door width deducted from skirting perimeter (~0.9m per 2.1m² door opening)
    const estDoorWidthM = wc.openingDeductionM2 > 0 ? Math.min(perimM * 0.4, (wc.openingDeductionM2 / 2.1) * 0.9) : 0;
    const netSkirtingM = Math.max(0, perimM - estDoorWidthM);
    wallPerimeterNetM += netSkirtingM;

    wallGroups.set(wc.materialId, (wallGroups.get(wc.materialId) ?? 0) + netWall);
    if (netSkirtingM > 0) {
      wallDetailLengths.set(wc.detailId, (wallDetailLengths.get(wc.detailId) ?? 0) + netSkirtingM);
    }
  }

  let wallMaterialCost: number | null = 0;
  let knownWallCost = 0;
  for (const [matId, areaM2] of wallGroups) {
    const spec = getWallMaterial(matId);
    if (spec.unitPrice == null) {
      wallMaterialCost = null;
      continue;
    }
    const purchaseM2 = spec.packSizeM2 && spec.packSizeM2 > 0
      ? ceilPacks(areaM2, spec.packSizeM2) * spec.packSizeM2
      : areaM2;
    const cost = roundMoney(purchaseM2 * spec.unitPrice);
    knownWallCost = roundMoney(knownWallCost + cost);
    if (wallMaterialCost !== null) wallMaterialCost = roundMoney(wallMaterialCost + cost);
  }

  let wallDetailBars = 0;
  let wallDetailCost = 0;
  for (const [detailId, lengthM] of wallDetailLengths) {
    const detail = getDetailAssembly(detailId);
    const bars = ceilPacks(lengthM, detail.packLengthM);
    const billableM = bars * detail.packLengthM;
    wallDetailBars += bars;
    wallDetailCost = roundMoney(wallDetailCost + billableM * (detail.unitPrice ?? 0));
  }

  // Silence unused primaryAreasByZone lint if needed while keeping signature extensible
  void primaryAreasByZone;

  const totalDetailCost = roundMoney(spliceDetailCost + wallDetailCost);
  const totalAddonCost = spliceFloorCost !== null && wallMaterialCost !== null
    ? roundMoney(spliceFloorCost + wallMaterialCost + totalDetailCost)
    : null;
  const grandTotal = primaryFloorTotal !== null && totalAddonCost !== null
    ? roundMoney(primaryFloorTotal + totalAddonCost)
    : null;
  const knownGrandSubtotal = roundMoney(
    primaryFloorKnownSubtotal + knownSpliceFloorCost + knownWallCost + totalDetailCost,
  );
  const grandBudgetGap = budget !== null && grandTotal !== null
    ? roundMoney(budget - grandTotal)
    : null;

  return {
    primaryFloorTotal,
    spliceAreaM2,
    spliceBoxes,
    spliceFloorCost,
    spliceSeamLengthM,
    spliceDetailBars,
    spliceDetailCost,
    wallNetAreaM2,
    wallEnabledCount,
    wallMaterialCost,
    wallPerimeterNetM,
    wallDetailBars,
    wallDetailCost,
    totalDetailCost,
    totalAddonCost,
    grandTotal,
    knownGrandSubtotal,
    grandBudgetGap,
    perZoneWallAreaM2,
    perZoneSpliceAreaM2,
    perZoneSeamLengthM,
  };
}

export function evaluateSpatialComposite(params: Parameters<typeof evaluateLegacySpatialComposite>[0]): SpatialCompositeSnapshot;
export function evaluateSpatialComposite(params: Parameters<typeof calculateSpatial>): ReturnType<typeof calculateSpatial>;
export function evaluateSpatialComposite(
  params: Parameters<typeof evaluateLegacySpatialComposite>[0] | Parameters<typeof calculateSpatial>,
) {
  return Array.isArray(params) ? calculateSpatial(...params) : evaluateLegacySpatialComposite(params);
}

/* ─────────────────────────────────────────────────────────────────────────────
 * Revit-Style CAD Precision: Room-Anchored Grid Snap, Control Points & Edge Typing
 * ───────────────────────────────────────────────────────────────────────────── */

export function snapPointToRoomGrid(pt: Point2D, origin: Point2D, stepUnits: number): Point2D {
  if (!Number.isFinite(stepUnits) || stepUnits <= 1e-9) return pt;
  return [
    origin[0] + Math.round((pt[0] - origin[0]) / stepUnits) * stepUnits,
    origin[1] + Math.round((pt[1] - origin[1]) / stepUnits) * stepUnits,
  ];
}

export function insertPolygonVertex(points: readonly Point2D[], edgeIndex: number, pt?: Point2D): Point2D[] {
  const verts = openVertices(points);
  const n = verts.length;
  if (n < 3 || edgeIndex < 0 || edgeIndex >= n) return points.map(([x, y]) => [x, y] as Point2D);
  const a = verts[edgeIndex];
  const b = verts[(edgeIndex + 1) % n];
  const inserted: Point2D = pt ? [pt[0], pt[1]] : [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
  const next = [...verts.slice(0, edgeIndex + 1), inserted, ...verts.slice(edgeIndex + 1)];
  return [...next, [next[0][0], next[0][1]]];
}

export function removePolygonVertex(points: readonly Point2D[], vertexIndex: number): Point2D[] {
  const verts = openVertices(points);
  const n = verts.length;
  if (n <= 3 || vertexIndex < 0 || vertexIndex >= n) return points.map(([x, y]) => [x, y] as Point2D);
  const next = verts.filter((_, i) => i !== vertexIndex);
  return [...next, [next[0][0], next[0][1]]];
}

export function polygonEdgeLengthsM(points: readonly Point2D[], metersPerUnit: number): number[] {
  const verts = openVertices(points);
  const n = verts.length;
  if (n < 3 || !Number.isFinite(metersPerUnit) || metersPerUnit <= 0) return [];
  const lengths: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = verts[i];
    const b = verts[(i + 1) % n];
    lengths.push(Math.hypot(b[0] - a[0], b[1] - a[1]) * metersPerUnit);
  }
  return lengths;
}

export interface EdgeResizeResult {
  points: Point2D[];
  actualLengthM: number;
  clampedToWall: boolean;
  mode: 'orthogonal_side' | 'vertex';
}

/**
 * Revit-style exact edge length editing:
 * - For an orthogonal side (e.g. rectangle edge), translates the perpendicular opposite side cleanly.
 * - For arbitrary/chamfered control-point edges, moves the edge endpoint along the edge vector.
 * - Strictly clamps against the room's architectural wall boundary via collinear binary search.
 */
export function resizePolygonEdge(
  points: readonly Point2D[],
  wallPoly: readonly Point2D[],
  edgeIndex: number,
  targetLengthM: number,
  metersPerUnit: number,
): EdgeResizeResult {
  const verts = openVertices(points).map(([x, y]) => [x, y] as Point2D);
  const n = verts.length;
  if (n < 3 || edgeIndex < 0 || edgeIndex >= n || !Number.isFinite(targetLengthM) || targetLengthM <= 0 || metersPerUnit <= 0) {
    return {
      points: [...verts, [verts[0][0], verts[0][1]]],
      actualLengthM: 0,
      clampedToWall: false,
      mode: 'vertex',
    };
  }

  const i = edgeIndex;
  const j = (i + 1) % n;
  const k = (j + 1) % n;
  const m = (k + 1) % n;

  const A = verts[i];
  const B = verts[j];
  const C = verts[k];
  const D = verts[m];

  const vx = B[0] - A[0];
  const vy = B[1] - A[1];
  const curLen = Math.hypot(vx, vy);
  if (curLen < 1e-9) {
    return {
      points: [...verts, [verts[0][0], verts[0][1]]],
      actualLengthM: 0,
      clampedToWall: false,
      mode: 'vertex',
    };
  }

  const ux = vx / curLen;
  const uy = vy / curLen;
  const targetUnits = Math.max(0.05 / metersPerUnit, targetLengthM / metersPerUnit);
  const deltaUnits = targetUnits - curLen;
  const dx = ux * deltaUnits;
  const dy = uy * deltaUnits;

  // Detect orthogonal sliding side (perpendicular at B and C, preserving clean 90° corners like Revit)
  const e2x = C[0] - B[0], e2y = C[1] - B[1];
  const e2Len = Math.hypot(e2x, e2y);
  const e3x = D[0] - C[0], e3y = D[1] - C[1];
  const e3Len = Math.hypot(e3x, e3y);
  const perpAtB = e2Len > 1e-6 && Math.abs((ux * e2x + uy * e2y) / e2Len) < 0.03;
  const perpAtC = e2Len > 1e-6 && e3Len > 1e-6 && Math.abs((e2x * e3x + e2y * e3y) / (e2Len * e3Len)) < 0.03;
  const isOrthoSide = n >= 4 && perpAtB && perpAtC && m !== j;

  let clampedToWall = false;
  let mode: 'orthogonal_side' | 'vertex' = isOrthoSide ? 'orthogonal_side' : 'vertex';

  if (isOrthoSide) {
    const testAt = (t: number) => {
      const nb: Point2D = [B[0] + dx * t, B[1] + dy * t];
      const nc: Point2D = [C[0] + dx * t, C[1] + dy * t];
      return pointInPolygon(nb, wallPoly) && pointInPolygon(nc, wallPoly);
    };
    let bestT = 1;
    if (!testAt(1)) {
      clampedToWall = true;
      let lo = 0, hi = 1;
      for (let step = 0; step < 22; step++) {
        const mid = (lo + hi) * 0.5;
        if (testAt(mid)) lo = mid;
        else hi = mid;
      }
      bestT = lo;
    }
    verts[j] = [B[0] + dx * bestT, B[1] + dy * bestT];
    verts[k] = [C[0] + dx * bestT, C[1] + dy * bestT];
  } else {
    const testAt = (t: number) => {
      const nb: Point2D = [B[0] + dx * t, B[1] + dy * t];
      return pointInPolygon(nb, wallPoly);
    };
    let bestT = 1;
    if (!testAt(1)) {
      clampedToWall = true;
      let lo = 0, hi = 1;
      for (let step = 0; step < 22; step++) {
        const mid = (lo + hi) * 0.5;
        if (testAt(mid)) lo = mid;
        else hi = mid;
      }
      bestT = lo;
    }
    verts[j] = [B[0] + dx * bestT, B[1] + dy * bestT];
  }

  const nextClosed: Point2D[] = [...verts, [verts[0][0], verts[0][1]]];
  // Guard against degenerate or self-intersecting edit
  if (isPolygonSelfIntersecting(nextClosed) || polygonAreaM2(nextClosed, metersPerUnit) < 0.01) {
    return {
      points: points.map(([x, y]) => [x, y] as Point2D),
      actualLengthM: curLen * metersPerUnit,
      clampedToWall: true,
      mode,
    };
  }

  const actualLengthM = Math.hypot(verts[j][0] - verts[i][0], verts[j][1] - verts[i][1]) * metersPerUnit;
  return { points: nextClosed, actualLengthM, clampedToWall, mode };
}


