import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

// Bundle the application modules in memory, including the project's @ aliases.
const { outputFiles } = await build({
  stdin: { contents: "export * from './src/lib/roomGeometry.ts'; export * from './src/lib/axonGeometry.ts'; export * from './src/fastCalc.ts';", resolveDir: import.meta.dirname + '/..' },
  bundle: true, write: false, format: 'esm', platform: 'node',
});
const api = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

const box = [[0, 0], [4, 0], [4, 3], [0, 3], [0, 0]];
const u = [[0, 0], [4, 0], [4, 5], [3, 5], [3, 1], [1, 1], [1, 5], [0, 5], [0, 0]];
const identity = p => p;

test('typed room resize translates both corners, while finish containment remains available', () => {
  for (let edge = 0; edge < 4; edge++) {
    const target = edge % 2 ? 4 : 5;
    const edit = api.resizePolygonEdge(box, box, edge, target, 1, 'unconstrained');
    assert.equal(edit.mode, 'orthogonal_side');
    assert.equal(edit.clampedToWall, false);
    assert.equal(edit.actualLengthM, target);
    assert.equal(api.polygonAreaM2(edit.points, 1), edge % 2 ? 16 : 15);
    assert.equal(api.polygonPerimeterM(edit.points, 1), 16);
    assert.deepEqual(edit.points[0], edit.points.at(-1));
    const constrained = api.resizePolygonEdge(box, box, edge, target, 1, 'clamped-to-wall');
    assert.equal(constrained.clampedToWall, true);
    assert.ok(constrained.actualLengthM < target);
  }
  assert.equal(box[1][0], 4);
  const invalid = api.resizePolygonEdge(u, u, 2, 4, 1, 'unconstrained');
  assert.ok(invalid.invalid);
  assert.deepEqual(invalid.points, u);
});

test('closed rings reject touching, crossing, backtracking, zero edges and sub-minimum scaled area', () => {
  assert.ok(api.validRoomRing(box, 1));
  assert.ok(api.validRoomRing(u, 1));
  for (const points of [
    box.slice(0, 4), [[0, 0], [1, 0], [0, 0]], [[0, 0], [1, 2], [0, 2], [3, 0], [0, 0]],
    [[0, 0], [4, 0], [2, 0], [2, 4], [0, 0]], [[0, 0], [3, 0], [3, 4], [1, 0], [0, 4], [0, 0]],
    [...box, box[0]], [[0, 0], [NaN, 0], [0, 3], [0, 0]],
  ]) assert.equal(api.validRoomRing(points, 1), false);
  assert.equal(api.validRoomRing(box, .01), false);
  assert.equal(api.validRoomRing(box, 0), true); // not calibrated yet
});

test('midpoint insert/delete handles the closing edge and keeps at least three vertices', () => {
  const ring = api.insertPolygonVertex(box, 3);
  assert.deepEqual(ring[4], [0, 1.5]);
  assert.ok(api.validRoomRing(ring));
  assert.deepEqual(api.removePolygonVertex(ring, 4), box);
  const triangle = api.removePolygonVertex(box, 0);
  assert.ok(api.validRoomRing(triangle));
  assert.deepEqual(api.removePolygonVertex(triangle, 1), triangle);
  assert.deepEqual(api.snapPointToRoomGrid([-1.08, .11], [0, 0], .2), [-1, .2]);
  assert.equal(api.passedDragThreshold(2, 2, 0, 0), false);
  assert.equal(api.passedDragThreshold(4, 0, 0, 0), true);
});

test('concave cuts exclude gaps and walls on either axis, including reversed winding', () => {
  for (const axis of ['x', 'y']) {
    const pts = axis === 'y' ? u : u.map(([x, y]) => [y, x]);
    for (const ring of [pts, pts.slice().reverse()]) {
      for (const [ratio, area] of [[.5, 7], [.2, 4]]) {
        const split = api.clipPolygonByAxis(ring, axis, ratio);
        assert.equal(split.seams.length, 2);
        assert.equal(split.seamLengthUnits, 2);
        assert.equal(api.polygonAreaM2(split.primary, 1), area);
        assert.equal(api.polygonAreaM2(split.secondary, 1), 12 - area);
      }
    }
  }
  const view = api.projectRoom(u, identity, { enabled: true, axis: 'y', ratio: .5 });
  assert.equal(view.seamPath, 'M0,2.5L1,2.5 M3,2.5L4,2.5');
  assert.deepEqual(view.handle, [.5, 2.5]);
  assert.equal(view.view.length, u.length);
  assert.equal(api.polygonAreaM2(view.view, 1), 12);
});

test('axon uses one normalization for perimeter and both seam islands, including source Y-up', () => {
  const expanded = api.resizePolygonEdge(box, box, 0, 5, 1, 'unconstrained').points;
  const axon = api.normalizePoly(expanded);
  assert.equal(axon.pts.length, 4);
  assert.equal(axon.signedArea, .6);
  assert.notDeepEqual(axon.pts, api.normalizePoly(box).pts);
  const room = api.normalizePoly(u, true);
  const splice = api.axonSplice(u, room, 'y', .2, 'secondary');
  assert.equal(splice.direction, -1);
  assert.equal(splice.cut, .3);
  assert.equal(splice.seams.length, 2);
  assert.deepEqual(splice.seams[0][0], room.project([0, 1]));
});
