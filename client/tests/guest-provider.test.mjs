import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

async function loadTs(relPath, deps = {}) {
  const source = await readFile(new URL(relPath, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  Function('exports', 'require', outputText)(exports, id => {
    assert.ok(Object.hasOwn(deps, id), 'Unexpected dependency ' + id);
    return deps[id];
  });
  return exports;
}

const spatial = await loadTs('../src/spatialCost.ts', {});
const inspectStore = await loadTs('../src/editions/inspectabilityStore.ts', {});
const guestMod = await loadTs('../src/editions/guestProvider.ts', {
  '../spatialCost': spatial,
  './providerCapabilities': await loadTs('../src/editions/providerCapabilities.ts'),
  './inspectabilityStore': inspectStore,
});
const apiMod = await loadTs('../src/api.ts', {});

const bundleRaw = await readFile(new URL('../public/data/guest_demo_bundle_v1.json', import.meta.url), 'utf8');
const bundle = JSON.parse(bundleRaw);

test('guest_demo_bundle_v1 contains 42 desensitized real SKUs and all 4 live price tiers', () => {
  assert.equal(bundle.realSkuCount, 42);
  assert.equal(bundle.realSkuIds.length, 42);
  assert.deepEqual(bundle.realSkuTierCounts, { formal: 4, public: 16, range: 2, inquiry: 20 });
  for (const leak of ['C:\\Users', 'D:\\Codex', '/Users/', '127.0.0.1']) {
    assert.equal(bundleRaw.includes(leak), false, `Bundle leaked ${leak}`);
  }
  const sp = bundle.studyResult.spatial;
  assert.equal(sp.total, null);
  assert.equal(sp.formalTotal, null);
  assert.ok(sp.formalBlockedReasons.includes('HAS_UNPRICED_ITEMS'));
  assert.ok(sp.formalBlockedReasons.includes('HAS_RANGE_ONLY_ITEMS'));
  assert.ok(sp.formalBlockedReasons.includes('HAS_PUBLIC_REFERENCE_PRICES'));
});

test('GuestProvider recomputes tiers/MOQ via DecimalValue and flips frozen report from FRESH to STALE_FROZEN', async () => {
  const rt = guestMod.createGuestRuntime(bundle);
  const initial = await rt.handle('demo', 'poc', 'GET');
  const reportsBefore = await rt.handle('demo', 'poc/reports', 'GET');
  assert.equal(reportsBefore.reports.length, 1);
  assert.equal(reportsBefore.reports[0].freshnessStatus, 'FRESH');
  const frozenId = reportsBefore.reports[0].reportId;
  const replayBefore = await rt.handle('demo', `poc/reports/${frozenId}`, 'GET');

  // Increase zone 1 (Dongpeng formal SKU, tier >= 50m2 drops 148 -> 138/m2) to 55 m2
  const zoneA = initial.study.source.zones[0].id;
  const nextChanges = structuredClone(initial.study.changes);
  nextChanges.measurements[zoneA].quantity = '55';

  const saved = await rt.handle('demo', 'poc', 'PATCH', {
    expected_revision: initial.study.revision,
    changes: nextChanges,
  });
  assert.equal(saved.study.revision, initial.study.revision + 1);
  const dpRow = saved.spatial.rows.find(r => r.id === 'team-floor-b318594d68');
  assert.equal(dpRow.unitPrice, '138');
  assert.equal(dpRow.priceTier, 'formal');

  // Pre-frozen report must now report STALE_FROZEN while raw replay remains byte-identical
  const reportsAfter = await rt.handle('demo', 'poc/reports', 'GET');
  assert.equal(reportsAfter.reports[0].freshnessStatus, 'STALE_FROZEN');
  assert.ok(reportsAfter.reports[0].staleReasons.includes('ZONE_MEASUREMENT_CHANGED'));
  assert.ok(reportsAfter.reports[0].staleReasons.includes('STUDY_REVISION_DRIFT'));
  const replayAfter = await rt.handle('demo', `poc/reports/${frozenId}`, 'GET');
  assert.deepEqual(replayAfter, replayBefore);

  // Freezing a new report works offline and yields a valid 64-hex SHA-256
  const newFrozen = await rt.handle('demo', 'poc/reports', 'POST', {
    expected_revision: saved.study.revision,
    zone_id: zoneA,
    surface: 'floor',
    candidate_ids: ['team-floor-75fa24417e', 'team-floor-22e8642a12'],
    region_key: 'national',
    cost_lens: 'material_only',
    anchor_fill_enabled: false,
  });
  assert.match(newFrozen.contentSha256, /^[0-9a-f]{64}$/);
  assert.equal(newFrozen.candidateCount, 3);
});

test('GuestProvider offline RAG enforces 4-class abstention parity (PRICE/STANDARD/CONSTRAINT/NO_EVIDENCE) via synced ragIndex', async () => {
  // 0. Synced static RAG slice exists and is populated from backend single-source-of-truth
  assert.equal(bundle.ragIndex?.schemaVersion, 'materia-static-rag-slice-v1');
  assert.ok(Array.isArray(bundle.ragIndex?.synonyms) && bundle.ragIndex.synonyms.length >= 6);
  assert.equal(bundle.ragIndex?.standardsGraph?.schemaVersion, 'materia-standards-graph-v1');
  assert.ok(Object.keys(bundle.ragIndex?.invertedIndex || {}).length > 50);
  assert.ok(Array.isArray(bundle.ragIndex?.pdfCitations) && bundle.ragIndex.pdfCitations.length > 0);

  const rt = guestMod.createGuestRuntime(bundle);

  // 1. PRICE_UNVERIFIED_ABSTAIN + verified PDF citation
  const refused = await rt.handle('demo', 'poc/materials/rag/query', 'POST', {
    query: 'Marazzi R284 正式报价',
    top_k: 5,
  });
  assert.equal(refused.abstained, true);
  assert.equal(refused.abstentionReason, 'PRICE_UNVERIFIED_ABSTAIN');
  assert.ok(refused.citations.some(c => c.sourceType === 'pdf' && c.page === 3));

  // 2. STANDARD_NON_EQUIVALENT (slip DIN 51130 -> ANSI A326.3 DCOF / BS 7976 PTV)
  const crossSlip = await rt.handle('demo', 'poc/materials/rag/query', 'POST', {
    query: '东鹏 地面 DCOF >= 0.42 验收',
    top_k: 5,
  });
  assert.equal(crossSlip.abstained, true);
  assert.equal(crossSlip.abstentionReason, 'STANDARD_NON_EQUIVALENT');
  assert.equal(crossSlip.trace.standardComparison?.domain, 'slip');
  assert.equal(crossSlip.trace.standardComparison?.canSubstituteAcceptance, false);
  assert.equal(crossSlip.trace.standardComparison?.requiresLocalReinspection, true);

  // 3. CONSTRAINT_UNMET_ABSTAIN (R13 unreachable)
  const unmet = await rt.handle('demo', 'poc/materials/rag/query', 'POST', {
    query: '东鹏 R13 地面防滑',
    top_k: 5,
  });
  assert.equal(unmet.abstained, true);
  assert.equal(unmet.abstentionReason, 'CONSTRAINT_UNMET_ABSTAIN');

  // 4. NO_EVIDENCE_MATCH (both nonsense SKU and non-SKU gibberish zzyyqqvv -> P2-06!)
  const missing = await rt.handle('demo', 'poc/materials/rag/query', 'POST', {
    query: '深空量子膜 XFG-99999',
    top_k: 5,
  });
  assert.equal(missing.abstained, true);
  assert.equal(missing.abstentionReason, 'NO_EVIDENCE_MATCH');

  const gibberish = await rt.handle('demo', 'poc/materials/rag/query', 'POST', {
    query: 'zzyyqqvv',
    top_k: 5,
  });
  assert.equal(gibberish.abstained, true);
  assert.equal(gibberish.abstentionReason, 'NO_EVIDENCE_MATCH');

  // 4.5. P1-25/P1-26/P1-27/P2-07/P2-09 Codex audit parity checks
  const wrongRegion = await rt.handle('demo', 'poc/materials/rag/query', 'POST', {
    query: 'DP-ZS-6012W 北京正式报价',
    top_k: 5,
  });
  assert.equal(wrongRegion.abstained, true);
  assert.equal(wrongRegion.abstentionReason, 'PRICE_UNVERIFIED_ABSTAIN');

  const wrongUnit = await rt.handle('demo', 'poc/materials/rag/query', 'POST', {
    query: 'DP-ZS-6012W 元/块 正式报价',
    top_k: 5,
  });
  assert.equal(wrongUnit.abstained, true);
  assert.equal(wrongUnit.abstentionReason, 'UNIT_MISMATCH_BLOCKED');

  const totalPrice = await rt.handle('demo', 'poc/materials/rag/query', 'POST', {
    query: 'DP-ZS-6012W 总价',
    top_k: 5,
  });
  assert.equal(totalPrice.abstained, true);
  assert.equal(totalPrice.abstentionReason, 'PRICE_UNVERIFIED_ABSTAIN');

  const multiSkuPartial = await rt.handle('demo', 'poc/materials/rag/query', 'POST', {
    query: 'DP-ZS-6012W 和 R284 正式报价',
    top_k: 5,
  });
  assert.equal(multiSkuPartial.abstained, true);
  assert.equal(multiSkuPartial.abstentionReason, 'PRICE_UNVERIFIED_ABSTAIN');

  const wrongSurface = await rt.handle('demo', 'poc/materials/rag/query', 'POST', {
    query: '东鹏 墙砖 正式报价',
    top_k: 5,
  });
  assert.equal(wrongSurface.abstained, true);

  // 5. Compliant hit + P2-09 honest ranking (vectorRank=null, rrf=null)
  const hit = await rt.handle('demo', 'poc/materials/rag/query', 'POST', {
    query: '东鹏 R10 防滑 600x1200',
    top_k: 5,
  });
  assert.equal(hit.abstained, false);
  assert.ok(hit.candidates.some(c => c.id === 'team-floor-b318594d68'));
  assert.equal(hit.trace.ranking[0].vectorRank, null);
  assert.equal(hit.trace.ranking[0].rrf, null);
  assert.ok(hit.trace.latencyMs >= 0);

  // 6. Round-2 Codex parity closures (P0-03, P1-21, P1-25, P1-26, P1-27, New P1 expired display, P2-07)
  const cloned = JSON.parse(JSON.stringify(bundle));
  const dp = cloned.catalogBySurface.floor.find(c => c.sku === 'DP-ZS-6012W');
  assert.ok(dp);
  // 6a. P1-27 budget ceiling <= 100 rejects ¥148
  const budgetFail = await rt.handle('demo', 'poc/materials/rag/query', 'POST', {
    query: 'DP-ZS-6012W 上海地面单价不超过 100 元/m²',
    top_k: 5,
  });
  assert.equal(budgetFail.abstained, true);

  // 6b. P1-26 unsupported explicit grade EN 13501 D rejected
  const badGrade = await rt.handle('demo', 'poc/materials/rag/query', 'POST', {
    query: '1458 EN 13501 D',
    top_k: 5,
  });
  assert.equal(badGrade.abstained, true);

  // 6c. P0-03 validUntil=0, P1-25 amount mismatch (999 vs 148), P1-21 unverified DCOF, P1-27 missing domain, New P1 expired non-price display
  const dpZero = JSON.parse(JSON.stringify(dp));
  dpZero.id = 'test-zero-date';
  dpZero.sku = 'TZ-0001';
  dpZero.priceQuotes[0].validUntil = 0;

  const dpMismatch = JSON.parse(JSON.stringify(dp));
  dpMismatch.id = 'test-amt-mismatch';
  dpMismatch.sku = 'TM-0999';
  dpMismatch.unitPrice = 999;

  const dpExpired = JSON.parse(JSON.stringify(dp));
  dpExpired.id = 'test-exp-display';
  dpExpired.sku = 'TE-0148';
  dpExpired.priceQuotes[0].validUntil = '2026-01-01';

  const unvDcofCard = {
    id: 'test-unv-dcof',
    name: 'UnverifiedDcofTile',
    brand: 'TestBrand',
    sku: 'UD-0042',
    domain: 'floor',
    notes: 'DCOF >= 0.42',
    slipEvidence: 'unknown',
    priceTier: 'inquiry',
  };
  const missingDomainCard = {
    id: 'test-no-domain',
    name: 'NoDomainTile',
    brand: 'TestBrand',
    sku: 'ND-0001',
    priceTier: 'inquiry',
  };
  cloned.catalogBySurface.floor.push(dpZero, dpMismatch, dpExpired, unvDcofCard, missingDomainCard);
  const rtMut = guestMod.createGuestRuntime(cloned);

  const rZero = await rtMut.handle('demo', 'poc/materials/rag/query', 'POST', { query: 'TZ-0001 上海正式报价', top_k: 5 });
  assert.equal(rZero.abstained, true);
  assert.equal(rZero.abstentionReason, 'PRICE_UNVERIFIED_ABSTAIN');

  const rMis = await rtMut.handle('demo', 'poc/materials/rag/query', 'POST', { query: 'TM-0999 上海正式报价', top_k: 5 });
  assert.equal(rMis.abstained, true);
  assert.equal(rMis.abstentionReason, 'PRICE_UNVERIFIED_ABSTAIN');

  const rUnvDcof = await rtMut.handle('demo', 'poc/materials/rag/query', 'POST', { query: 'UD-0042 DCOF >= 0.42', top_k: 5 });
  assert.equal(rUnvDcof.abstained, true);

  const rNoDom = await rtMut.handle('demo', 'poc/materials/rag/query', 'POST', { query: 'ND-0001 地面', surface: 'floor', top_k: 5 });
  assert.equal(rNoDom.abstained, true);
  assert.equal(rNoDom.abstentionReason, 'SURFACE_MISMATCH');

  const rExpNonPrice = await rtMut.handle('demo', 'poc/materials/rag/query', 'POST', { query: 'TE-0148 厚度', top_k: 5 });
  assert.equal(rExpNonPrice.abstained, false);
  assert.ok(!rExpNonPrice.answer.includes('已核验报价 ¥148'));

  // 7. Round-3 Codex closures: per-box unit block, colon budget + strict '<' + thickness non-budget, Bfl-s2 vs Bfl-s1
  const rBox = await rt.handle('demo', 'poc/materials/rag/query', 'POST', { query: 'DP-ZS-6012W 上海每箱多少钱', top_k: 5 });
  assert.equal(rBox.abstained, true);
  assert.equal(rBox.abstentionReason, 'UNIT_MISMATCH_BLOCKED');

  const rColonBudget = await rt.handle('demo', 'poc/materials/rag/query', 'POST', { query: 'DP-ZS-6012W 上海单价预算：100元', top_k: 5 });
  assert.equal(rColonBudget.abstained, true);

  const rStrictBudget = await rt.handle('demo', 'poc/materials/rag/query', 'POST', { query: 'DP-ZS-6012W 上海单价低于148元', top_k: 5 });
  assert.equal(rStrictBudget.abstained, true);

  const rLitLtBudget = await rt.handle('demo', 'poc/materials/rag/query', 'POST', { query: 'DP-ZS-6012W 上海单价<148元', top_k: 5 });
  assert.equal(rLitLtBudget.abstained, true);

  const rBareBoxUnit = await rt.handle('demo', 'poc/materials/rag/query', 'POST', { query: 'DP-ZS-6012W 上海元/箱', top_k: 5 });
  assert.equal(rBareBoxUnit.abstained, true);
  assert.equal(rBareBoxUnit.abstentionReason, 'UNIT_MISMATCH_BLOCKED');

  const rRefWithUnit = await rt.handle('demo', 'poc/materials/rag/query', 'POST', { query: 'ML-RM-7515 参考价 元/平米', top_k: 5 });
  assert.equal(rRefWithUnit.abstained, false);
  assert.ok(rRefWithUnit.answer.includes('135'));

  const rMaxBudget = await rt.handle('demo', 'poc/materials/rag/query', 'POST', { query: 'DP-ZS-6012W 上海单价最高不超过100元', top_k: 5 });
  assert.equal(rMaxBudget.abstained, true);

  const rMmAndBudget = await rt.handle('demo', 'poc/materials/rag/query', 'POST', { query: 'DP-ZS-6012W 上海长不超过1500毫米 单价不超过100元', top_k: 5 });
  assert.equal(rMmAndBudget.abstained, true);

  for (const bq of ['DP-ZS-6012W 上海单价不超过100.', 'DP-ZS-6012W 上海单价不超过100.50.', 'DP-ZS-6012W 上海单价不超过100 米色']) {
    const r = await rt.handle('demo', 'poc/materials/rag/query', 'POST', { query: bq, top_k: 5 });
    assert.equal(r.abstained, true, bq);
  }

  const rTaxRealRange = await rt.handle('demo', 'poc/materials/rag/query', 'POST', { query: 'ML-RM-7515 含税实价区间 元/平米', top_k: 5 });
  assert.equal(rTaxRealRange.abstained, true);
  assert.equal(rTaxRealRange.abstentionReason, 'PRICE_UNVERIFIED_ABSTAIN');

  const rThickNotBudget = await rt.handle('demo', 'poc/materials/rag/query', 'POST', { query: 'DP-ZS-6012W 厚度不超过12mm', top_k: 5 });
  assert.equal(rThickNotBudget.abstained, false);

  const s2Card = {
    id: 'test-bfl-s2',
    name: 'EuroS2Tile',
    brand: 'TestBrand',
    sku: 'ES2-01',
    domain: 'floor',
    fireStandard: 'EN 13501-1',
    fireRating: 'Bfl-s2',
    fireEvidence: 'cited',
    priceTier: 'inquiry',
  };
  cloned.catalogBySurface.floor.push(s2Card);
  const rtMut2 = guestMod.createGuestRuntime(cloned);
  const rS2 = await rtMut2.handle('demo', 'poc/materials/rag/query', 'POST', { query: 'ES2-01 EN 13501-1 Bfl-s1', top_k: 5 });
  assert.equal(rS2.abstained, true);
});

test('api.ts never swallows real FastAPI 409 JSON conflicts, but falls back on static HTML 404 or network failure', async t => {
  let activated = false;
  let handledCalls = 0;
  apiMod.registerGuestFallback({
    isActive: () => activated,
    activate: () => { activated = true; },
    handle: async () => { handledCalls += 1; return { guest: true }; },
  });
  t.after(() => apiMod.registerGuestFallback(null));

  // 1. Real FastAPI 409 JSON error MUST throw HttpError(409) without activating guest mode
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ detail: 'conflict' }), {
    status: 409,
    headers: { 'content-type': 'application/json' },
  }));
  await assert.rejects(apiMod.request('demo', 'poc', 'PATCH', {}), err => err.status === 409);
  assert.equal(activated, false);
  assert.equal(handledCalls, 0);

  // 2. Fresh cold boot: static server returning HTML 404 activates guest fallback seamlessly
  apiMod.resetLiveBackendPinForTests();
  t.mock.method(globalThis, 'fetch', async () => new Response('<html>404 Not Found</html>', {
    status: 404,
    headers: { 'content-type': 'text/html' },
  }));
  const res = await apiMod.request('demo', 'poc', 'GET');
  assert.deepEqual(res, { guest: true });
  assert.equal(activated, true);
  assert.equal(handledCalls, 1);

  // 3. Fresh cold boot: gateway timeout 504 non-JSON on initial GET falls back cleanly
  activated = false;
  apiMod.resetLiveBackendPinForTests();
  t.mock.method(globalThis, 'fetch', async () => new Response('Gateway Timeout', {
    status: 504,
    headers: { 'content-type': 'text/plain' },
  }));
  const res504 = await apiMod.request('demo', 'poc', 'GET');
  assert.deepEqual(res504, { guest: true });
  assert.equal(activated, true);

  // 4. Live session pinned after JSON 200: PATCH 504, verification GET 504, background GET 504, and retry PATCH MUST NEVER switch to Guest!
  activated = false;
  handledCalls = 0;
  apiMod.resetLiveBackendPinForTests();
  let networkCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    networkCalls += 1;
    if (networkCalls === 1) {
      return new Response(JSON.stringify({ study: { id: 'live-123', revision: 5 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('<html>504 Gateway Timeout</html>', {
      status: 504,
      headers: { 'content-type': 'text/html' },
    });
  });

  // Step 4a: initial live load succeeds and pins live backend
  const loaded = await apiMod.request('local', 'poc/studies/live-123', 'GET');
  assert.equal(loaded.study.id, 'live-123');
  assert.equal(activated, false);

  // Step 4b: live PATCH hitting HTML 504 propagates HttpError(504)
  await assert.rejects(apiMod.request('local', 'poc/studies/live-123', 'PATCH', { changes: {} }), err => err.status === 504);
  assert.equal(activated, false);

  // Step 4c: save-verification GET hitting HTML 504 MUST NOT activate Guest
  await assert.rejects(apiMod.request('local', 'poc/studies/live-123', 'GET'), err => err.status === 504);
  assert.equal(activated, false);

  // Step 4d: background price-calibration GET hitting HTML 504 MUST NOT activate Guest
  await assert.rejects(apiMod.request('local', 'poc/studies/live-123/materials/price-calibration', 'GET'), err => err.status === 504);
  assert.equal(activated, false);

  // Step 4e: retry PATCH still hits real fetch (never silently succeeds in Guest)
  await assert.rejects(apiMod.request('local', 'poc/studies/live-123', 'PATCH', { changes: {} }), err => err.status === 504);
  assert.equal(activated, false);
  assert.equal(handledCalls, 0);
  assert.equal(networkCalls, 5);

  // 5. Concurrent startup race: state GET returns HTML 504 FIRST while sibling study GET returns JSON 200 SECOND.
  //    Live study MUST win, Guest MUST NOT activate, and subsequent PATCH MUST hit real fetch.
  activated = false;
  handledCalls = 0;
  apiMod.resetLiveBackendPinForTests();
  let patchHits = 0;
  t.mock.method(globalThis, 'fetch', async (reqUrl, init) => {
    const u = String(reqUrl);
    if (init?.method === 'PATCH') {
      patchHits += 1;
      return new Response('<html>504 Gateway Timeout</html>', {
        status: 504,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (u.includes('/api/state')) {
      return new Response('<html>504 Gateway Timeout</html>', {
        status: 504,
        headers: { 'content-type': 'text/html' },
      });
    }
    // Study GET resolves slower than state GET with real FastAPI JSON
    await new Promise(r => setTimeout(r, 25));
    return new Response(JSON.stringify({ study: { id: 'live-123', revision: 5 } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });

  const [studyOutcome, stateOutcome] = await Promise.allSettled([
    apiMod.request('local', 'poc/studies/live-123', 'GET'),
    apiMod.request('local', 'state', 'GET'),
  ]);
  assert.equal(studyOutcome.status, 'fulfilled');
  assert.equal(studyOutcome.value.study.id, 'live-123');
  assert.equal(stateOutcome.status, 'rejected');
  assert.equal(stateOutcome.reason.status, 504);
  assert.equal(activated, false);
  assert.equal(handledCalls, 0);

  await assert.rejects(apiMod.request('local', 'poc/studies/live-123', 'PATCH', { changes: {} }), err => err.status === 504);
  assert.equal(patchHits, 1);
  assert.equal(activated, false);
  assert.equal(handledCalls, 0);

  // 6. Concurrent static-host cold boot (both study & state return HTML 404) activates Guest ONCE and resolves both!
  activated = false;
  handledCalls = 0;
  let activateCount = 0;
  apiMod.registerGuestFallback({
    isActive: () => activated,
    activate: () => { activated = true; activateCount += 1; },
    handle: async (_ws, p) => { handledCalls += 1; return { guestPath: p }; },
  });
  t.mock.method(globalThis, 'fetch', async (reqUrl) => {
    if (String(reqUrl).includes('/api/poc')) await new Promise(r => setTimeout(r, 15));
    return new Response('<html>404</html>', { status: 404, headers: { 'content-type': 'text/html' } });
  });
  const [gStudy, gState] = await Promise.all([
    apiMod.request('demo', 'poc', 'GET'),
    apiMod.request('demo', 'state', 'GET'),
  ]);
  assert.equal(gStudy.guestPath, 'poc');
  assert.equal(gState.guestPath, 'state');
  assert.equal(activateCount, 1);
  assert.equal(handledCalls, 2);

  // 7. Overlapping startup batches (barrier re-entry race):
  //    Batch 1 (state + aux) returns HTML 504 -> barrier drains -> one microtask later Batch 2 starts while undecided
  //    and returns live JSON 200. Batch 1 MUST re-check pending probes, NOT activate Guest, and subsequent PATCH MUST hit HTTP.
  activated = false;
  handledCalls = 0;
  let batch2PatchHits = 0;
  apiMod.registerGuestFallback({
    isActive: () => activated,
    activate: () => { activated = true; },
    handle: async () => { handledCalls += 1; return { guest: true }; },
  });

  let releaseBatch1Second;
  let batch2Promise;
  t.mock.method(globalThis, 'fetch', async (reqUrl, init) => {
    const u = String(reqUrl);
    if (init?.method === 'PATCH') {
      batch2PatchHits += 1;
      return new Response('<html>504 Gateway Timeout</html>', {
        status: 504,
        headers: { 'content-type': 'text/html' },
      });
    }
    if (u.includes('/api/batch1-a')) {
      return new Response('<html>504</html>', { status: 504, headers: { 'content-type': 'text/html' } });
    }
    if (u.includes('/api/batch1-b')) {
      await new Promise(r => { releaseBatch1Second = r; });
      // Schedule Batch 2 inside headers.get() right BEFORE finishProbe() drains undecidedInFlight 1->0 and resolves
      // the barrier promise, so FIFO microtask order runs Batch 2 (0->1->2) BEFORE batch1-a resumes from the barrier!
      return {
        ok: false,
        status: 403,
        statusText: 'Forbidden',
        headers: {
          get: () => {
            queueMicrotask(() => {
              batch2Promise = Promise.all([
                apiMod.request('local', 'poc/studies/live-123', 'GET'),
                apiMod.request('local', 'state', 'GET'),
              ]);
            });
            return 'text/plain';
          },
        },
        json: async () => { throw new Error('not json'); },
      };
    }
    if (u.includes('/api/poc/studies/live-123')) {
      await new Promise(r => setTimeout(r, 15));
      return new Response(JSON.stringify({ study: { id: 'live-123', revision: 5 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    await new Promise(r => setTimeout(r, 15));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  });

  const b1a = apiMod.request('local', 'batch1-a', 'GET');
  const b1b = apiMod.request('local', 'batch1-b', 'GET');
  await new Promise(r => setTimeout(r, 5));
  releaseBatch1Second();

  const [r1a, r1b] = await Promise.allSettled([b1a, b1b]);
  assert.ok(batch2Promise, 'Batch 2 must have entered between barrier drain and batch1-a resume');
  const [liveStudy] = await batch2Promise;
  assert.equal(liveStudy.study.id, 'live-123');
  assert.equal(r1a.status, 'rejected');
  assert.equal(r1b.status, 'rejected');
  assert.equal(activated, false);
  assert.equal(handledCalls, 0);

  await assert.rejects(apiMod.request('local', 'poc/studies/live-123', 'PATCH', { changes: {} }), err => err.status === 504);
  assert.equal(batch2PatchHits, 1);
  assert.equal(activated, false);
  assert.equal(handledCalls, 0);
});

test('GuestProvider serves vector drawing view bounds, validates IDs/revisions, blocks quick creation & handles NaN coords', async () => {
  const rt = guestMod.createGuestRuntime(bundle);
  const drawing = bundle.state.drawings[0];
  const view = await rt.handle('demo', `drawings/${drawing.id}/view?expected_revision=${drawing.revision}`, 'GET');
  assert.equal(view.preview_supported, true);
  assert.equal(view.drawing_id, drawing.id);
  assert.equal(view.pages.length, 1);
  assert.equal(view.pages[0].coordinate_system, 'source_xy_y_up');
  assert.ok(view.pages[0].width > 400 && view.pages[0].height > 400);

  // Missing drawing ID and stale expected_revision must reject
  await assert.rejects(rt.handle('demo', 'drawings/nonexistent-id/view', 'GET'), /不存在/);
  await assert.rejects(rt.handle('demo', `drawings/${drawing.id}/view?expected_revision=999`, 'GET'), /版本冲突/);

  // POST poc/studies/quick and poc/studies must reject instead of falsely confirming creation
  await assert.rejects(rt.handle('local', 'poc/studies/quick', 'POST', { name: 'New Project' }), /新建持久化本地项目/);
  await assert.rejects(rt.handle('local', 'poc/studies', 'POST', { name: 'New Project' }), /新建持久化本地项目/);

  const svgUrl = guestMod.buildGuestFloorplanPreviewUrl(drawing, view.pages[0]);
  assert.ok(svgUrl.startsWith('data:image/svg+xml;charset=utf-8,'));
  const decoded = decodeURIComponent(svgUrl.slice('data:image/svg+xml;charset=utf-8,'.length));
  assert.match(decoded, /<svg /);
  assert.ok((decoded.match(/<path /g) || []).length >= 4);
  assert.equal(decoded.includes('NaN'), false);

  // Non-finite coordinates must never leak NaN into SVG paths
  const badSvgUrl = guestMod.buildGuestFloorplanPreviewUrl(
    { regions: [{ points: [[Number.NaN, 10], [Infinity, 20], [10, 10]] }] },
    { x_min: Number.NaN, y_min: 0, width: 100, height: 100, coordinate_system: 'source_xy_y_up' },
  );
  assert.equal(decodeURIComponent(badSvgUrl).includes('NaN'), false);
});

for (const surface of ['floor', 'wall', 'ceiling']) {
  test(`Guest materials POST binds ${surface} to the requested zone and preserves the unsaved budget`, async () => {
    const rt = guestMod.createGuestRuntime(bundle);
    const initial = await rt.handle('demo', 'poc');
    const changes = structuredClone(initial.study.changes);
    const zone = initial.study.source.zones[1].id;
    const card = bundle.catalogBySurface[surface][0];
    const path = 'poc/studies/' + initial.study.id + '/materials';
    changes.budget = '32123.45';
    assert.notEqual(changes.selected_zone, zone);
    const body = { expected_revision: initial.study.revision, changes, canvas: false,
      bind_zone_id: zone, materials: [{ material_id: card.id }] };
    const saved = await rt.handle('demo', path, 'POST', body);
    const applied = saved.study.changes;
    assert.equal(applied.budget, changes.budget);
    assert.equal(applied.selected_zone, zone);
    assert.equal(saved.study.revision, initial.study.revision + 1);
    assert.equal(saved.replacement.board.budget, changes.budget);
    if (surface === 'floor') {
      assert.equal(applied.assignments[zone], card.id);
      const board = saved.replacement.board;
      const room = board.zones.find(z => z.id === zone);
      assert.equal(board.finishes.find(f => f.id === room.finish_id).material_id, card.id);
    } else {
      const key = surface + 's';
      const selection = applied.spatial_config[key][zone];
      assert.equal(selection.enabled, true);
      assert.equal(selection.materialId, card.id);
      assert.deepEqual(applied.assignments, changes.assignments);
      if (surface === 'wall') assert.equal(selection.heightM, changes.spatial_config.walls[zone].heightM);
      else assert.equal(selection.moduleSize, '按覆盖面积');
    }
    assert.ok(saved.spatial.rows.some(r => r.surface === surface && r.id === card.id && r.zoneIds.includes(zone)));
    assert.deepEqual(initial.study.changes, bundle.studyResult.study.changes);
    await assert.rejects(rt.handle('demo', path, 'POST', body), { status: 409 });
    assert.deepEqual(await rt.handle('demo', 'poc'), saved);
    const report = await rt.handle('demo', 'poc/reports', 'POST', {
      expected_revision: saved.study.revision, zone_id: zone, surface,
      candidate_ids: [bundle.catalogBySurface[surface][1].id],
    });
    assert.equal(report.candidates[0].id, card.id);
    assert.equal(report.candidates[0].isCurrent, true);
    assert.equal(report.candidates[1].isCurrent, false);
    assert.deepEqual(await rt.handle('demo', 'poc'), saved);
  });
}

test('Guest rejects invalid material commits atomically and still accepts legacy apply/zone_id', async () => {
  const rt = guestMod.createGuestRuntime(bundle);
  const initial = await rt.handle('demo', 'poc');
  const zone = initial.study.source.zones[1].id;
  const card = bundle.catalogBySurface.floor[0];
  const body = { materials: [{ material_id: card.id }], bind_zone_id: zone };
  const commit = payload => rt.handle('demo', 'poc/materials', 'POST', payload);
  await assert.rejects(commit(body), { status: 422 });
  const expected_revision = initial.study.revision;
  await assert.rejects(commit({ ...body, expected_revision, bind_zone_id: 'missing' }), /分区不存在/);
  await assert.rejects(commit({ ...body, expected_revision, materials: [{ material_id: 'missing' }, ...body.materials] }), /材料/);
  assert.deepEqual(await rt.handle('demo', 'poc'), initial);
  const result = await commit({ materials: [{ id: card.id }], apply: true, zone_id: zone });
  assert.equal(result.study.changes.assignments[zone], card.id);
});

test('desktop launch and session navigation never auto-activate Guest on missing backend', async t => {
  const storage = new Map();
  const originalWindow = globalThis.window;
  const api = await loadTs('../src/api.ts');
  let activated = false;
  api.registerGuestFallback({ isActive: () => activated, activate: () => { activated = true; },
    handle: async () => assert.fail('unexpected Guest request') });
  globalThis.window = { location: { search: '?desktop=1' },
    sessionStorage: { setItem: (k, v) => storage.set(k, v), getItem: k => storage.get(k) } };
  t.after(() => {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  });
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('Failed to fetch'); });
  await assert.rejects(api.request('local', 'poc'), /本地算量引擎/);
  assert.equal(storage.get('materia.desktop'), '1');
  window.location.search = '';
  for (const status of [200, 404, 503]) {
    fetch.mock.mockImplementation(async () => new Response('<html>', { status, headers: { 'content-type': 'text/html' } }));
    await assert.rejects(api.request('local', 'poc'), /本地算量引擎/);
  }
  assert.equal(activated, false);
  fetch.mock.mockImplementation(async () => Response.json({ connected: true }));
  assert.deepEqual(await api.request('local', 'poc'), { connected: true });
});

test('DXF download retains the actual server mode when source copy fell back to overlay', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('DXF', {
    headers: { 'Content-Type': 'application/dxf', 'X-Aurora-CAD-Mode': 'overlay' },
  }));
  const api = await loadTs('../src/api.ts');
  const file = await api.requestServerExport('local', 'poc/export-dxf?mode=source_copy', 'dxf');
  assert.equal(file.dxfMode, 'overlay');
  assert.equal(await file.text(), 'DXF');
});
