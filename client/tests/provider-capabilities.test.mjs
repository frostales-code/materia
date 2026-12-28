import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { build } from 'esbuild';

const { outputFiles } = await build({
  stdin: { contents: `
    export * from './src/api.ts';
    export * from './src/editions/providerCapabilities.ts';
    export { createGuestRuntime } from './src/editions/guestProvider.ts';
  `, resolveDir: import.meta.dirname + '/..' },
  bundle: true, write: false, format: 'esm', platform: 'node',
});
const api = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
const { providerCapabilities, guestUnavailable, request, requestServerExport, registerGuestFallback } = api;
const bundle = JSON.parse(await readFile(new URL('../public/data/guest_demo_bundle_v1.json', import.meta.url)));

test('Local supports all five server capabilities, Guest exposes none', () => {
  const features = ['floorplanImport', 'cadContourExtraction', 'serverFileExports', 'serverMaterialIntake', 'studyCreation'];
  for (const key of features) {
    assert.equal(providerCapabilities.local[key], true, key);
    assert.equal(providerCapabilities.guest[key], false, key);
    assert.match(guestUnavailable[key], /本地 FastAPI/);
  }
});

test('Guest rejects file operations and creation without fetching or advancing the study', async t => {
  const guest = api.createGuestRuntime(bundle);
  registerGuestFallback({ isActive: () => true, handle: guest.handle });
  t.after(() => registerGuestFallback(null));
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Guest hit the network'));
  const initial = await request('demo', 'poc');
  for (const base of ['poc', 'poc/studies/demo']) {
    for (const [path, feature] of [
      ['drawing', 'floorplanImport'], ['drawing/extract-contours', 'cadContourExtraction'],
      ['materials/intake', 'serverMaterialIntake'], ['materials/import-batch', 'serverMaterialIntake'],
      ['materials/import-pdf-llm', 'serverMaterialIntake'], ['materials/import-url', 'serverMaterialIntake'],
      ['export?spatial=true', 'serverFileExports'], ['export-dxf?mode=overlay', 'serverFileExports'],
    ]) {
      const method = path.startsWith('export') ? 'GET' : 'POST';
      await assert.rejects(request('demo', base + '/' + path, method, new FormData()), { message: guestUnavailable[feature] });
    }
  }
  for (const path of ['poc/studies', 'poc/studies/quick']) {
    await assert.rejects(request('demo', path, 'POST', {}), { message: guestUnavailable.studyCreation });
  }
  for (const format of ['csv', 'dxf']) {
    await assert.rejects(requestServerExport('demo', 'poc/export', format), /本地 FastAPI/);
  }
  const discovery = await request('demo', 'poc/materials/discover', 'POST', { surface: 'wall', local_only: true });
  assert.ok(discovery.items.length);
  assert.ok((await request('demo', 'poc/reports')).reports.length);
  assert.deepEqual(await request('demo', 'poc'), initial);
  assert.equal(fetch.mock.callCount(), 0);
});

test('Local file export validates the exact media type, status and content before returning bytes', async t => {
  let response;
  const fetch = t.mock.method(globalThis, 'fetch', async () => response);
  for (const [format, type, wrong] of [['csv', 'text/csv', 'application/dxf'], ['dxf', 'application/dxf', 'text/csv']]) {
    const path = 'poc/studies/abc/' + (format === 'csv' ? 'export' : 'export-dxf') + '?expected_revision=5';
    const download = () => requestServerExport('local', path, format);
    for (const invalid of ['text/html', 'application/json', wrong, type + '-html', '']) {
      response = new Response('<html>SPA fallback</html>', { headers: { 'Content-Type': invalid } });
      await assert.rejects(download(), /格式异常/);
      assert.equal(response.bodyUsed, false);
    }
    response = new Response('', { headers: { 'Content-Type': type } });
    await assert.rejects(download(), /为空/);
    response = Response.json({ detail: 'stale' }, { status: 409 });
    await assert.rejects(download(), { status: 409, message: 'stale' });
    response = new Response('file bytes', { headers: { 'Content-Type': type.toUpperCase() + '; charset=utf-8' } });
    assert.equal(await (await download()).text(), 'file bytes');
    assert.equal(fetch.mock.calls.at(-1).arguments[0], '/api/' + path + '&workspace=local');
  }
});
