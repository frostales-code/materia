import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

async function moduleUrl(path, apiUrl = '') {
  const source = await readFile(new URL(path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  return 'data:text/javascript;base64,' + Buffer.from(outputText.replace("'../api'", "'" + apiUrl + "'")).toString('base64');
}

const api = await moduleUrl('../src/api.ts');
const { readShowcase, readVeSummary, readProjectedSeams, fetchTectonic } = await import(
  await moduleUrl('../src/tectonic/tectonicRequests.ts', api)
);
const fixture = JSON.parse(await readFile(new URL('../public/data/tectonic_showcase_v1.json', import.meta.url)));

test('the showcase requires rendered tiers, including cases beyond the initial selection', () => {
  assert.equal(readShowcase(fixture).cases.length, 3);
  for (const bad of [null, {}, { ...fixture, cases: [] }]) assert.throws(() => readShowcase(bad));
  const incomplete = structuredClone(fixture);
  delete incomplete.cases[2].tiers[1].homography_projection;
  assert.throws(() => readShowcase(incomplete));
});

test('a missing VE receipt or subtotal cannot be displayed as a successful zero', () => {
  const summary = fixture.cases[0].tiers[1].summary;
  assert.equal(readVeSummary({ summary }), summary);
  assert.throws(() => readVeSummary({}));
  for (const value of [null, undefined, '', '  ', 'NaN']) {
    assert.throws(() => readVeSummary({ summary: { ...summary, known_subtotal_cny: value } }));
  }
  const partial = { ...summary, known_subtotal_cny: '0.00', has_missing_prices: true,
    cost_status: 'PARTIAL_UNKNOWN_PRICE_MISSING' };
  assert.equal(readVeSummary({ summary: partial }), partial);
});

test('the deadline covers a stalled showcase body and respects cancellation', async t => {
  t.mock.method(globalThis, 'fetch', async (_, { signal }) => ({
    ok: true,
    json: () => new Promise((_, reject) => {
      if (signal.aborted) reject(signal.reason);
      else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }),
  }));
  const ctrl = new AbortController();
  await assert.rejects(fetchTectonic('/cases', readShowcase, ctrl.signal, 20), /超时/);
  const pending = fetchTectonic('/cases', readShowcase, ctrl.signal, 1000);
  ctrl.abort();
  await assert.rejects(pending, { reason: 'cancelled' });
});

test('projected seams receipt rejects incomplete payloads and accepts valid segments', () => {
  const valid = {
    seam_segments: [{ start: { x: 10, y: 20 }, end: { x: 10, y: 120 }, orientation: 'vertical' }],
    edge_stretch_ratio: 1.12,
    vertical_vanishing_deviation_deg: 0.45,
    extreme_tilt_warning: false,
  };
  assert.deepEqual(readProjectedSeams(valid), valid);
  for (const bad of [
    null,
    {},
    { ...valid, seam_segments: 'bad' },
    { ...valid, seam_segments: [{ start: { x: 1, y: 2 }, end: { x: 3 }, orientation: 'vertical' }] },
    { ...valid, edge_stretch_ratio: Number.NaN },
  ]) {
    assert.throws(() => readProjectedSeams(bad));
  }
});
