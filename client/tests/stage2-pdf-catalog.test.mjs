import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

async function load(name, dependencies = {}) {
  const source = await readFile(new URL('../src/editions/' + name + '.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  Function('exports', 'require', outputText)(exports, id => {
    assert.ok(Object.hasOwn(dependencies, id), id);
    return dependencies[id];
  });
  return exports;
}
const { validBbox, drawnBox } = await load('pdfCatalog');
const report = await load('evidenceBoard', {
  './compareSelection': await load('compareSelection'), './fmt': await load('fmt'),
  '@/spatialCost': {}, '@/detailLibrary': {}, './useAuroraEngine': {},
});

test('pointer drags in either direction produce valid normalized bounds', () => {
  assert.deepEqual(drawnBox([.8,.2], [.1,.65]), [.1,.2,.8,.65]);
  assert.ok(validBbox([0,0,1,1]));
  for (const box of [[0,0,2,1], [1,0,0,1], [0,1,1,1], [0,0,1,NaN], [0,0,1]]) assert.equal(validBbox(box), false);
});

test('the report and matrix carry each original page and quote independently of the crop', () => {
  const card = { domain: 'floor', pdfEvidence: { page: 3, fieldCitations: {
    sku: { page: 1, snippet: 'Model AX-01' }, fireRating: { page: 2, snippet: 'EN 13501-1 A1fl' },
  } } };
  const doc = report.compareSpecs(card).find(row => row.label === '手册 / 检测依据');
  assert.equal(doc.value, '本地已存档样册原件 · P.3 · P.1 Model AX-01 · P.2 EN 13501-1 A1fl');
  assert.equal(report.formatDocCiteValue(card), doc.value);
});

test('archive swatch PNG bytes are embedded by the HTML exporter', async t => {
  const uri = '/api/poc/materials/team-pdf/0123456789abcdef/swatch/0123456789abcdef01234567.png';
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j92kAAAAASUVORK5CYII=';
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, uri);
    return new Response(Buffer.from(png, 'base64'), { headers: { 'Content-Type': 'image/png' } });
  });
  const saved = [globalThis.FileReader, globalThis.Image];
  globalThis.FileReader = class {
    async readAsDataURL(blob) { this.result = 'data:' + blob.type + ';base64,' + Buffer.from(await blob.arrayBuffer()).toString('base64'); this.onload(); }
  };
  globalThis.Image = class { naturalWidth = 1; async decode() {} };
  try { assert.deepEqual(await report.inlineSwatch({ imageUrl: uri }), { uri: 'data:image/png;base64,' + png, fallback: false }); }
  finally { [globalThis.FileReader, globalThis.Image] = saved; }
});
