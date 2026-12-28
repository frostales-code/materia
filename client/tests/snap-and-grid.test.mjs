import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

const { outputFiles } = await build({
  stdin: { contents: "export * from './src/lib/gridEngine'; export * from './src/lib/snapEngine';", resolveDir: import.meta.dirname + '/..' },
  bundle: true, write: false, format: 'esm', platform: 'node',
});
const api = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, a + ' ≠ ' + b);

const { DEFAULT_GRID, DEFAULT_SNAP, resolveGridOrigin, buildSnapIndex, resolveSnap } = api;
const room = [[5, 8], [9, 8], [9, 14], [5, 14], [5, 8]];
const bounds = { x_min: -12, y_min: -20 };
test('architectural module steps and independent datum modes', () => {
  assert.deepEqual(api.GRID_STEPS, [.05, .1, .2, .3, .5, 1]);
  for (const step of api.GRID_STEPS) {
    close(api.snapDeltaToGrid(-1.51 * step, step), -2 * step);
    const p = api.snapPointToGrid([5 - step * 2.1, 8 + step * .6], [5, 8], step);
    close(p[0], 5 - 2 * step);
    close(p[1], 8 + step);
  }
  for (const [originMode, expected] of [['room', [5, 8]], ['drawing', [-12, -20]], ['custom', [3, 2]]]) {
    assert.deepEqual(resolveGridOrigin({ ...DEFAULT_GRID, originMode, customOrigin: [3, 2] }, room, bounds), expected);
  }
  assert.deepEqual(resolveGridOrigin(DEFAULT_GRID, [], bounds), [-12, -20]);
});

test('pattern spacing and phase survive Y inversion, every zoom and quarter turn', () => {
  for (let z = 1; z <= 12; z++) for (let turn = 0; turn < 4; turn++) {
    const project = ([x,y]) => {
      for (let k = 0; k < turn; k++) [x,y] = [y,-x];
      return [x*z+17, 33-y*z];
    };
    const m = api.computeGridOverlayMetrics(DEFAULT_GRID, [5,8], .01, project);
    assert.deepEqual(m.phase, project([5,8]));
    close(m.minor, 10*z);
    close(m.major, 50*z);
  }
});

const grid = { ...DEFAULT_GRID, snapEnabled: true, origin: [0,0], stepUnits: .1 };
const snap = (point, zones, overrides = {}, opts = {}) => resolveSnap({
  point, index: buildSnapIndex(zones), settings: { ...DEFAULT_SNAP, ...overrides }, grid, viewScale: 100, ...opts,
});
test('priority tiers, foot, extensions and explicit grid fallback', () => {
  const other = [[7,6],[10,6],[10,10],[7,10],[7,6]];
  const zones = { room, other };
  assert.equal(snap([5.04,8.03], zones).kind, 'endpoint');
  assert.equal(snap([7.01,8.04], zones).kind, 'midpoint');
  assert.equal(snap([7.01,8.04], zones, { midpoint: false }).kind, 'intersection');
  const foot = snap([6.21,8.04], zones);
  assert.equal(foot.kind, 'perpendicular');
  assert.deepEqual(foot.point, [6.21,8]);
  assert.equal(foot.referenceZoneId, 'room');
  assert.equal(foot.referenceEdgeIndex, 0);
  assert.equal(snap([6.21,8.04], zones, { perpendicular: false }).kind, 'alignment');
  assert.equal(snap([6.21,8.04], zones, { enabled: false }).kind, 'grid');
  assert.equal(snap([6.21,8.04], zones, { enabled: false }, { grid: { ...grid, snapEnabled: false } }).kind, 'none');
  assert.equal(snap([2,8.03], { room }).guides[0].kind, 'extension');
});

test('two independent tracking axes across rooms and a diagonal extension', () => {
  const track = snap([9.02,2.03], { room, b: [[1,2],[2,2],[1,3],[1,2]] }, { intersection: false });
  assert.equal(track.kind, 'alignment');
  assert.deepEqual(track.point, [9,2]);
  assert.deepEqual(track.guides.map(g => g.kind), ['axis','axis']);
  const diagonal = snap([4,4.03], { b: [[0,0],[2,2],[0,2],[0,0]] });
  assert.equal(diagonal.guides[0].kind, 'extension');
  close(diagonal.point[0], diagonal.point[1]);
});

test('screen tolerance, frozen moving vertices, Alt bypass, Ortho and Polar', () => {
  const point = [5.06,8.02];
  assert.equal(snap(point, { room }, {}, { viewScale: 100 }).kind, 'endpoint');
  assert.notEqual(snap(point, { room }, {}, { viewScale: 200 }).kind, 'endpoint');
  const index = buildSnapIndex({ room }, 'room', [0,1]);
  assert.equal(index.vertices.length, 2);
  assert.equal(index.lines.length, 1);
  const opts = { anchor: [0,0], grid: undefined };
  const bypass = snap(point, { room }, {}, { ...opts, altKey: true, shiftKey: true });
  assert.equal(bypass.kind, 'none');
  assert.deepEqual(bypass.point, point);
  assert.deepEqual(snap([2,1], {}, {}, { ...opts, shiftKey: true }).point, [2,0]);
  assert.deepEqual(snap([1,2], {}, { polarMode: 'ortho' }, opts).point, [0,2]);
  const polar = snap([3,2], {}, { polarMode: 'polar45' }, opts);
  close(polar.point[0], 2.5);
  close(polar.point[1], 2.5);
});

test('the full pushed wall acquires an endpoint away from the grip, keeping its normal', () => {
  const index = buildSnapIndex({ room, b: [[5.7,6],[6,5],[6.7,5.3],[5.7,6]] }, 'room', [0,1]);
  const r = resolveSnap({point:[7,6.04], anchor:[7,8], direction:[0,-1], index, settings:DEFAULT_SNAP, viewScale:100});
  assert.equal(r.kind,'endpoint');
  assert.deepEqual(r.targetPoint,[5.7,6]);
  assert.deepEqual(r.point,[7,6]);
});

test('right angle at an adjacent vertex is independent of alignment tracking', () => {
  const index = buildSnapIndex({ room }, 'room', [0]);
  const r = resolveSnap({point:[3,8.03], anchor:[5,8], index, settings:{...DEFAULT_SNAP, alignment:false}, viewScale:100});
  assert.equal(r.kind,'perpendicular');
  assert.deepEqual(r.point,[3,8]);
  assert.deepEqual(r.guides,[{from:[9,8], to:[3,8], kind:'perp'}]);
});
