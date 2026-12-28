import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

// Bundle the application modules in memory, including the project's @ aliases.
const { outputFiles } = await build({
  stdin: { contents: "export * from './src/editions/studyCanvas.ts'; export * from './src/lib/roomGeometry.ts';", resolveDir: import.meta.dirname + '/..' },
  bundle: true, write: false, format: 'esm', platform: 'node',
});
const api = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

const box = [[0, 0], [4, 0], [4, 3], [0, 3], [0, 0]];
const expanded = [[0, 0], [5, 0], [5, 3], [0, 3], [0, 0]];
const zones = ['a', 'b'].map(id => ({ id, name: id, drawing_id: 'plan', drawing_revision: 7, page: 2, points: box }));
const draft = {
  assignments: { a: 'first', b: 'second' }, selected_zone: 'a', budget: '2400',
  measurements: { a: { quantity: '11', confirmed: true, note: 'manual A' },
    b: { quantity: '10', confirmed: true, note: 'manual B' } },
};
const start = api.startCanvas(zones, {});
const advance = (current, points) => {
  const prior = current.canvas ?? start;
  return api.updateCanvas(current, api.editRoom(prior, 'a', points), prior, () => '1', current.assignments, 'a');
};

test('first geometry commit promotes a bound legacy board without losing manual quantities or identity', () => {
  assert.equal(api.canPromote(zones), true);
  assert.equal(api.canPromote([...zones, { id: 'unbound' }]), false);
  assert.equal(draft.canvas, undefined);
  const next = advance(draft, expanded);
  assert.deepEqual(next.canvas.zones.map(z => [z.id, z.drawing_revision, z.page]), [['a', 7, 2], ['b', 7, 2]]);
  assert.deepEqual(next.assignments, draft.assignments);
  assert.equal(next.measurements.a.quantity, '15');
  assert.deepEqual(next.measurements.b, draft.measurements.b);
  assert.deepEqual(api.authoringZones(zones, next.canvas)[0].points, expanded);
  assert.deepEqual(zones[0].points, box);
  assert.equal(api.scaleFromCalibration({ points: [[0, 0], [400, 0]], length_m: '4' }), .01);
});

test('geometry history survives autosave clones, restores manual measurement, keeps later materials and branches', () => {
  const history = api.geometryHistory(2);
  const before = { ...draft, canvas: start };
  const next = advance(draft, expanded);
  history.record(before, next);
  const saved = structuredClone(next);
  saved.assignments.a = 'replacement';
  saved.budget = '500';
  const undo = history.step(saved);
  assert.deepEqual(undo.canvas, start);
  assert.deepEqual(undo.measurements, draft.measurements);
  assert.equal(undo.assignments.a, 'replacement');
  assert.equal(history.hasRedo, true);
  assert.equal(undo.budget, '500');
  const redo = history.step(structuredClone(undo), true);
  assert.equal(history.hasRedo, false);
  assert.deepEqual(redo.canvas, next.canvas);
  assert.equal(redo.measurements.a.quantity, '15');
  const restored = history.step(redo);
  const alternate = advance(restored, [[0, 0], [6, 0], [6, 3], [0, 3], [0, 0]]);
  history.record(restored, alternate);
  assert.equal(history.step(alternate, true), null);
  history.record(alternate, next);
  history.record(next, before);
  assert.ok(history.step(before));
  assert.ok(history.step(next));
  assert.equal(history.step(alternate), null);
  history.clear();
  assert.equal(history.step(next, true), null);
});

test('cancel and invalid drop restore all projected geometry, including splice and label anchor', () => {
  const project = ring => api.projectRoom(ring, ([x, y]) => [x, 10 - y], { enabled: true, axis: 'x', ratio: .55 });
  assert.notDeepEqual(project(box), project(expanded));
  for (const drop of [api.vertexDrop(box, expanded, 1, true),
    api.vertexDrop(box, [[0, 0], [3, 4], [4, 0], [0, 3], [0, 0]], 1)]) {
    assert.equal(drop.accepted, false);
    assert.deepEqual(project(drop.points), project(box));
  }
  assert.equal(api.vertexDrop(box, expanded, 1).accepted, true);
});
