import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: [import.meta.dirname + '/../src/lib/viewportMath.ts'], write: false, format: 'esm', platform: 'node',
});
const { computePointerZoom, computeViewBox, fitViewport, normalizeWheelDelta } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-10, a + ' != ' + b);
const scales = [0.25, 1, 3, 12];

test('pointer zoom preserves a source point at all rotations, axis conventions, scales and pans', () => {
  for (const yUp of [false, true]) {
    // Off-centre source point on a 780 x 530 document.
    const x = 291, y = yUp ? 530 - 186 : 186;
    const rotations = [[780, 530, x, y], [530, 780, 530 - y, x],
      [780, 530, 780 - x, 530 - y], [530, 780, y, 780 - x]];
    for (const [w, h, u, v] of rotations) {
      for (const scale of scales) for (const next of scales) {
        const pan = [72.5, -39.25];
        const [left, top, width, height] = computeViewBox(w, h, scale, pan);
        const result = computePointerZoom(scale, pan, w, h, [u, v], next);
        assert.equal(result.scale, next);
        const [l, t, dx, dy] = computeViewBox(w, h, result.scale, result.pan);
        close((u - left) / width, (u - l) / dx);
        close((v - top) / height, (v - t) / dy);
      }
    }
  }
});

test('zoom clamps before anchoring and fit resets the entire view', () => {
  for (const [input, expected] of [[0, .25], [99, 12]]) {
    const result = computePointerZoom(1, [20, -30], 800, 600, [120, 70], input);
    assert.equal(result.scale, expected);
    const [x, y] = computeViewBox(800, 600, result.scale, result.pan);
    close((120 - x) * expected, 140);
    close((70 - y) * expected, 40);
  }
  const fit = fitViewport();
  assert.deepEqual(fit, { scale: 1, pan: [0, 0] });
  assert.deepEqual(computeViewBox(800, 600, fit.scale, fit.pan), [0, 0, 800, 600]);
});

test('wheel converts lines and pages, boosts pinch and bounds device jumps', () => {
  assert.equal(normalizeWheelDelta(-3, 0, false), -3);
  assert.equal(normalizeWheelDelta(-3, 1, false), -48);
  assert.equal(normalizeWheelDelta(0.1, 2, false), 80);
  assert.equal(normalizeWheelDelta(1, 2, false), 240);
  assert.equal(normalizeWheelDelta(-2, 0, true), -10);
  assert.equal(normalizeWheelDelta(-2000, 0, true), -240);
});
