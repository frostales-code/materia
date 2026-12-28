import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

// Run the real report generator with deterministic study totals and browser I/O.
async function loadModule(name, dependencies = {}) {
  const source = await readFile(new URL('../src/editions/' + name + '.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  Function('exports', 'require', outputText)(exports, id => {
    assert.ok(Object.hasOwn(dependencies, id), 'Unexpected dependency ' + id);
    return dependencies[id];
  });
  return exports;
}

const selection = await loadModule('compareSelection');
const report = await loadModule('evidenceBoard', {
  './compareSelection': selection,
  './fmt': await loadModule('fmt'),
  '@/spatialCost': { SURFACE_NAMES: { floor: '地面', wall: '墙面', ceiling: '吊顶' } },
  '@/detailLibrary': { PRICE_TIER_LABEL: {} },
  './useAuroraEngine': { resolveCalibratedAnchor: () => null },
});

function card(id, extra = {}) {
  return { id, name: id, domain: 'floor', sources: [], brand: '合同测试', spec: '待核', packUnit: '箱',
    unitPrice: 100, priceAnchor: {}, priceBasis: '手动录入价', color: '#123456', ...extra };
}

test('comparison includes only the current card and up to three distinct explicit picks', () => {
  const [a, b, c, d, e] = ['a', 'b', 'c', 'd', 'e'].map(id => card(id));
  const select = (current, pins) => selection.compareSelection(current, pins, 'floor');
  assert.deepEqual(select(a, []), [a]);
  assert.deepEqual(select(a, [c]), [a, c]);
  assert.deepEqual(select(null, [b]), [b]);
  assert.deepEqual(select(a, [a, b, b, card('wall', { domain: 'wall' }), c, d, e]), [a, b, c, d]);
});

test('Datum navigation waits for a successful pool commit and stays put after a conflict', async () => {
  const picked = card('candidate');
  for (const ok of [false, true]) {
    let finish;
    const opened = [];
    const saving = selection.openDatumComparison(picked, true,
      () => new Promise(resolve => { finish = resolve; }), item => opened.push(item.id));
    assert.deepEqual(opened, []);
    finish(ok);
    await saving;
    assert.deepEqual(opened, ok ? [picked.id] : []);
  }
});

test('a legacy category reference cannot supply pack sizes or performance to a report', () => {
  const legacy = card('old', { referenceBasis: '同类规格参考 · 旧卡', packSizeM2: 8, fireRating: 'A1',
    slipRating: 'R11', thickness: '17 mm', provenance: { fireRating: { state: 'researched', basis: '同类规格参考' } } });
  const values = report.compareSpecs(legacy, { packSize: 8, packUnit: '箱' }).map(x => x.value);
  assert.deepEqual(values, ['待核', '待核', '待核']);
  assert.equal(report.verdictSpecs(legacy), '');
  legacy.provenance.packSizeM2 = { state: 'pending', basis: '用户编辑 · 自填' };
  assert.equal(report.compareSpecs(legacy)[0].value, '8 m²/箱');
});

test('HTML labels cost, flags the cheapest card’s risks, retains local originals and labels failed swatches', async t => {
  const current = card('当前方案');
  const picked = card('低价地材', { imageUrl: '/missing.png', matchGaps: ['防滑不足', '防火待核'],
    sourceUrl: '/api/poc/materials/team/docs/original.pdf', sources: [{ url: 'https://example.org/product', title: '型号页面' }] });
  const subtotal = { total: '100.00', knownSubtotal: '100.00' };
  const engine = { compareCurrent: current, compareCandidates: selection.compareSelection(current, [picked], 'floor'),
    comparePurchase: c => ({ total: c === current ? '100' : '80', rows: [], row: { unitPrice: '10' } }),
    spatial: { ...subtotal, rooms: {}, surfaces: { floor: subtotal, wall: subtotal, ceiling: subtotal, detail: subtotal } },
    spatialConfig: { labor: { enabled: false } }, pinned: [], zone: { name: '一区' }, studyName: '测试研究',
    regionOptions: [], regionFactor: 1, costLens: 'material_only' };
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 404 }));
  const oldWindow = globalThis.window;
  globalThis.window = { location: { origin: 'http://localhost:5173' } };
  t.after(() => { if (oldWindow === undefined) delete globalThis.window; else globalThis.window = oldWindow; });
  const html = await report.buildEvidenceBoard(engine, '一区', 'floor');
  assert.equal((html.match(/<article>/g) || []).length, 2);
  assert.match(html, /本区采购成本比较/);
  assert.doesNotMatch(html, /AI 决策结论/);
  assert.match(html, /节省 ¥20.00/);
  assert.match(html, /风险提示 · 防滑不足、防火待核/);
  assert.ok(html.includes('href="http://localhost:5173/api/poc/materials/team/docs/original.pdf"'));
  assert.match(html, /本地已存档样册原件/);
  assert.ok(html.includes('href="https://example.org/product"'));
  assert.equal((html.match(/色块预览回退（实物小样未嵌入）/g) || []).length, 2);
  assert.ok(html.includes('data:image/svg+xml;base64,'));
});

test('fastCalc matches exact Decimal box ceiling at high-precision boundaries and keeps unknown knownAmount null', async () => {
  const loadSrc = async (rel, deps = {}) => {
    const source = await readFile(new URL('../src/' + rel, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    const exports = {};
    Function('exports', 'require', outputText)(exports, id => {
      assert.ok(Object.hasOwn(deps, id), 'Unexpected dependency ' + id);
      return deps[id];
    });
    return exports;
  };
  const spatial = await loadSrc('spatialCost.ts', {});
  const fast = await loadSrc('fastCalc.ts', {
    './detailLibrary': { getDetailAssembly: () => null, getWallMaterial: () => null },
    './spatialCost': spatial,
  });

  const baseRule = {
    zoneId: 'z1',
    materialId: 'm1',
    materialRevision: 1,
    unit: 'm2',
    wasteRate: 0.08,
    packSize: 1.44,
    unknownPack: false,
    moq: 0,
    unitPrice: 148,
    priceUnit: 'm2',
    tiers: [],
    taxMode: 'included',
    taxRate: null,
    freight: null,
    scope: 'material',
    quoteId: 'q1',
    quoteRevision: 1,
    quoteValid: true,
    procurementGroupKey: 'g1',
    deliveryBatch: 'b1',
    confirmed: true,
  };
  const unpricedRule = { ...baseRule, zoneId: 'z2', materialId: 'm2', unitPrice: null, quoteValid: false, procurementGroupKey: 'g2' };
  const constants = {
    costBoundary: 'material',
    budget: null,
    metersPerUnit: 0.01,
    baseline: [baseRule],
    replacement: [baseRule, unpricedRule],
    zoneBaseAreas: { z1: 40, z2: 10 },
    zoneBasePoints: { z1: null, z2: null },
  };

  // Exact boundary: 40 * 1.08 = 43.2 / 1.44 = 30 boxes => 6393.60
  const exact = fast.evaluateFastCalc(constants, { z1: 40, z2: 10 });
  assert.equal(exact.baseline.groups[0].packCount, 30);
  assert.equal(exact.baseline.total, 6393.6);

  // High-precision +1e-12 boundary: 40.000000000001 * 1.08 > 43.2 => 31 boxes => 6606.72 (matches Python Decimal & TS Spatial)
  const over = fast.evaluateFastCalc(constants, { z1: 40.000000000001, z2: 10 });
  assert.equal(over.baseline.groups[0].packCount, 31);
  assert.equal(over.baseline.total, 6606.72);

  // Unpriced group keeps knownAmount === null (never fabricated 0) and blocks total
  const missingGroup = exact.replacement.groups.find(g => g.materialId === 'm2');
  assert.equal(missingGroup.amount, null);
  assert.equal(missingGroup.knownAmount, null);
  assert.equal(exact.replacement.total, null);
  assert.equal(exact.replacement.knownSubtotal, 6393.6);
});
