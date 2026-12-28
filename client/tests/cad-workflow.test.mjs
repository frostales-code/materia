import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

const { outputFiles } = await build({
  stdin: { contents: "export * from './src/editions/studyCanvas.ts';", resolveDir: import.meta.dirname + '/..' },
  bundle: true, write: false, format: 'esm', platform: 'node',
});
const { cadOptions, cadSelection, cadDimensions, cadLayers, cadRegistration, cadFeedback, cadAdoption } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
);

test('initial filter mirrors server eligibility, including explicit empty and hidden overrides', () => {
  const layers = [{ name: 'ROOM', recommended: true }, { name: 'FURN', recommended: false }];
  assert.deepEqual(cadLayers(layers), ['ROOM']);
  assert.deepEqual(cadLayers(layers.map(l => ({ ...l, selected: false }))), []);
  assert.deepEqual(cadLayers(layers.map(l => ({ ...l, selected: !l.recommended }))), ['FURN']);
});

test('source image registration preserves margins at survey offsets and flips WCS Y only once', () => {
  const view = cadRegistration({ coordinate_system: 'source_xy_y_up', width: 100, height: 80, x_min: 1e9, y_min: -50 });
  assert.equal(view.viewBox, '0 0 100 80');
  assert.deepEqual(view.project([1e9+5, -40]), [5, 70]);
  assert.deepEqual(view.project([1e9, 30]), [0, 0]);
  const pdf = cadRegistration({ coordinate_system: 'page_xy_y_down', width: 300, height: 400, x_min: -50, y_min: 25 });
  assert.deepEqual(pdf.project([-30, 45]), [20, 20]);
  assert.deepEqual(pdf.project([250, 425]), [300, 400]);
});

test('empty results still disclose voids, exclusions, truncation, manual fallback and unconfirmed scale', () => {
  const report = {
    scaleProvenance: 'inferred', suggestedScaleFactor: '0.001', excludedVoids: 1, excludedReview: 1,
    excludedNoise: 4, truncation: { rooms: 2, vertices: 7, segments: 1 },
    warnings: [{ code: 'image_only', message: '请手动描区' }],
  };
  const text = cadFeedback(report).join(' ');
  for (const s of ['比例未确认', '1 个孔洞', '4 处干扰图元', '待复核', '房间超限 2', '顶点超限 7', '线段超限 1', '请手动描区']) {
    assert.ok(text.includes(s), s);
  }
  assert.match(cadFeedback({ scaleProvenance: 'declared', unit: 'mm' })[0], /声明单位 mm.*核对/);
  assert.match(cadFeedback({ scaleProvenance: 'calibrated' })[0], /手动校准/);
});

test('adoption only submits selected names and preserves unchanged geometry with a different zone id', () => {
  const canvas = { zones: [{ id: 'old' }] };
  const result = { contours: [{ id: 'a', existingZoneId: 'old', name: '客厅' }, { id: 'b', name: '主卧' }] };
  const state = cadAdoption(canvas, result, ['a', 'stale'], { a: '  公共客厅  ', b: 'B' }, false);
  assert.deepEqual(state.selected_ids, ['a']);
  assert.deepEqual(state.name_overrides, { a: '公共客厅' });
  assert.equal(state.needsConfirmation, false);
  assert.equal(cadAdoption(canvas, result, ['b'], {}, false).needsConfirmation, true);
});

test('matching id with edited corners cannot bypass replacement warning, page changes discard old calibration', () => {
  const canvas = { zones: [{ id: 'a' }], calibration: { page: 1 } };
  const edited = cadAdoption(canvas, { contours: [{ id: 'a', name: '客厅' }] }, ['a'], {}, false);
  assert.equal(edited.removed, 1);
  assert.equal(edited.needsConfirmation, true);
  const nextPage = cadAdoption({ ...canvas, zones: [] }, { contours: [] }, [], {}, true);
  assert.equal(nextPage.losesCalibration, true);
  assert.equal(nextPage.needsConfirmation, true);
});

test('preview and adoption share options and explicit empty layers never fall back to defaults', () => {
  assert.deepEqual(cadOptions({}), {
    page_index: 0, include_lines: true, include_blocks: true, bridge_openings: true, include_layers: null,
  });
  const filters = { include_layers: [], include_blocks: false, bridge_openings: false, page_index: 1 };
  assert.deepEqual(cadOptions(filters), { ...filters, include_lines: true });
});

test('changed filters retain explicit deselections and edited names only for surviving ids', () => {
  const contours = [{ id: 'a', name: '客厅' }, { id: 'b', name: '主卧' }, { id: 'c', name: '走廊' }];
  const next = cadSelection(contours, ['a', 'd'], { a: '新客厅', b: '主卧', d: '删除' });
  assert.deepEqual(next, { selected: ['a', 'c'], names: { a: '新客厅', b: '主卧', c: '走廊' } });
  const room = { points: [[0, 0], [4000, 0], [4000, 3000], [0, 0]], areaRaw: 6000000 };
  assert.equal(cadDimensions(room, { scaleProvenance: 'inferred', suggestedScaleFactor: '.001' }),
    '推测 4.00 × 3.00 m · 6.00 m²');
});
