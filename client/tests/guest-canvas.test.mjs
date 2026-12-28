import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

// Bundle the application modules in memory, including the project's @ aliases.
const { outputFiles } = await build({
  stdin: { contents: "export * from './src/editions/guestProvider.ts'; export * from './src/editions/studyCanvas.ts'; export * from './src/lib/axonGeometry.ts';", resolveDir: import.meta.dirname + '/..' },
  bundle: true, write: false, format: 'esm', platform: 'node',
});
const api = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

const bundle = JSON.parse(await readFile(new URL('../public/data/guest_demo_bundle_v1.json', import.meta.url), 'utf8'));
const rectangle = w => [[0, 0], [w, 0], [w, 300], [0, 300], [0, 0]];
const setup = async () => {
  const saved = new Map();
  const storage = { setItem: (k, v) => saved.set(k, v), getItem: k => saved.get(k) };
  const rt = api.createGuestRuntime(bundle, storage);
  const initial = await rt.handle('demo', 'poc?canvas=true');
  const changes = structuredClone(initial.study.changes);
  const canvas = changes.canvas = api.startCanvas(initial.replacement.board.zones, {});
  const [first] = canvas.zones;
  const { drawing_id, page } = first;
  canvas.calibration = { drawing_id, page, length_m: '4', points: [[0, 0], [400, 0]] };
  const id = 'added';
  canvas.zones.push({ ...first, id, name: 'Fifth', points: rectangle(400) });
  changes.assignments[id] = changes.assignments[first.id];
  changes.selected_zone = id;
  return { rt, initial, storage, id, changes, expected_revision: initial.study.revision };
};

test('Guest preview is isolated, 4→5 zones project onto both boards, 4×3→5×3 survives a fresh runtime', async () => {
  const { rt, initial, storage, id, changes, expected_revision } = await setup();
  const preview = await rt.handle('demo', 'poc/preview', 'POST', { changes, expected_revision });
  assert.equal(preview.spatial.rooms[id].floor, '12');
  assert.equal(preview.spatial.rooms[id].perimeter, '14');
  assert.equal((await rt.handle('demo', 'poc')).replacement.board.zones.length, 4);
  const first = await rt.handle('demo', 'poc', 'PATCH', { changes, expected_revision });
  assert.equal(first.study.revision, expected_revision + 1);
  changes.canvas.zones.at(-1).points = rectangle(500);
  changes.measurements[id] = { confirmed: true, quantity: '999', note: 'stale' };
  const next = await rt.handle('demo', 'poc', 'PATCH', { changes, expected_revision: first.study.revision });
  const reloaded = await api.createGuestRuntime(bundle, storage).handle('demo', 'poc?canvas=true');
  for (const result of [next, await rt.handle('demo', 'poc'), reloaded]) {
    assert.equal(result.study.revision, expected_revision + 2);
    assert.equal(result.study.scale_factor, '0.01');
    assert.equal(result.spatial_inputs.scales[id], '0.01');
    assert.deepEqual(result.study.source, initial.study.source);
    assert.equal(result.study.changes.measurements[id].quantity, '15');
    assert.equal(Object.keys(result.spatial.rooms).length, 5);
    for (const summary of [result.spatial_summary, result.baseline_spatial_summary]) {
      assert.equal(summary.zone_count, 5);
      assert.equal(summary.zones.at(-1).area_m2, '15');
    }
    assert.equal(result.spatial.rooms[id].floor, '15');
    assert.equal(result.spatial.rooms[id].perimeter, '16');
    for (const { board } of [result.baseline, result.replacement]) {
      assert.equal(board.zones.length, 5);
      const room = board.zones.at(-1);
      assert.equal(room.quantity, '15');
      assert.deepEqual(room.points, rectangle(500));
      assert.equal(api.normalizePoly(room.points).signedArea, .6);
      assert.ok(board.finishes.some(f => f.id === room.finish_id));
    }
  }
  assert.deepEqual(reloaded.spatial, next.spatial);
});

test('Guest refuses stale previews and saves with 409 before mutating any state', async () => {
  const { rt, changes, expected_revision } = await setup();
  const saved = await rt.handle('demo', 'poc', 'PATCH', { changes, expected_revision });
  for (const [url, method] of [['poc', 'PATCH'], ['poc/preview', 'POST'], ['poc/studies/demo', 'PATCH']]) {
    await assert.rejects(rt.handle('demo', url, method, { changes, expected_revision }), { status: 409 });
  }
  assert.deepEqual(await rt.handle('demo', 'poc'), saved);
});

test('Guest respects manual confirmations, drawing scale, removal and invalid geometry rejection', async () => {
  const { rt, changes, expected_revision } = await setup();
  changes.canvas.calibration = null;
  const [room] = changes.canvas.zones;
  const legacy = structuredClone(bundle.studyResult.study.changes);
  legacy.measurements[room.id] = { confirmed: true, quantity: '10', note: 'manual' };
  const measured = await rt.handle('demo', 'poc', 'PATCH', { changes: legacy, expected_revision });
  const saved = await rt.handle('demo', 'poc', 'PATCH', { changes, expected_revision: measured.study.revision });
  assert.deepEqual(saved.study.changes.measurements[room.id], legacy.measurements[room.id]);
  assert.equal(saved.spatial_inputs.scales.added, '0.0254');
  changes.canvas.zones.pop();
  changes.selected_zone = room.id;
  delete changes.assignments.added;
  const result = await rt.handle('demo', 'poc', 'PATCH', { changes, expected_revision: saved.study.revision });
  assert.equal(result.replacement.board.zones.length, 4);
  assert.equal(result.spatial.rooms.added, undefined);
  room.points = [[0, 0], [5, 1], [1, 0], [0, 2], [0, 0]];
  await assert.rejects(rt.handle('demo', 'poc', 'PATCH', { changes, expected_revision: result.study.revision }));
  assert.deepEqual(await rt.handle('demo', 'poc'), result);
});

for (const surface of ['floor', 'wall', 'ceiling']) {
  test(`Guest binds ${surface} to a new canvas room in the same revision as edited geometry and budget`, async () => {
    const { rt, initial, storage, id, changes, expected_revision } = await setup();
    changes.canvas.zones.at(-1).points = rectangle(500);
    changes.budget = '75100.50';
    changes.selected_zone = initial.study.changes.selected_zone;
    const card = bundle.catalogBySurface[surface][0];
    const payload = { expected_revision, changes, canvas: true, bind_zone_id: id,
      materials: [{ material_id: card.id }] };
    const submitted = structuredClone(payload);
    const result = await rt.handle('demo', 'poc/materials', 'POST', payload);
    assert.deepEqual(payload, submitted);
    await assert.rejects(rt.handle('demo', 'poc/materials', 'POST', payload), { status: 409 });
    assert.deepEqual(await rt.handle('demo', 'poc'), result);
    const restored = await api.createGuestRuntime(bundle, storage).handle('demo', 'poc?canvas=true');
    for (const saved of [result, restored]) {
      const applied = saved.study.changes;
      assert.equal(saved.study.revision, expected_revision + 1);
      assert.equal(applied.selected_zone, id);
      assert.equal(applied.budget, changes.budget);
      assert.deepEqual(applied.canvas, changes.canvas);
      assert.deepEqual(saved.study.source, initial.study.source);
      assert.equal(saved.spatial.rooms[id].floor, '15');
      assert.equal(saved.spatial.rooms[id].perimeter, '16');
      const board = saved.replacement.board;
      const room = board.zones.find(z => z.id === id);
      assert.deepEqual(room.points, rectangle(500));
      if (surface === 'floor') {
        assert.equal(applied.assignments[id], card.id);
        assert.equal(board.finishes.find(f => f.id === room.finish_id).material_id, card.id);
      } else {
        const selection = applied.spatial_config[surface + 's'][id];
        assert.equal(selection.materialId, card.id);
        assert.equal(selection.enabled, true);
        assert.equal(applied.assignments[id], changes.assignments[id]);
        assert.equal(saved.spatial.rooms[id][surface], surface === 'ceiling' ? '15' : '42.7');
      }
      assert.ok(saved.spatial.rows.some(r => r.surface === surface && r.id === card.id && r.zoneIds.includes(id)));
    }
  });
}
