import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: [import.meta.dirname + '/../src/lib/edgeDrive.ts'], write: false, format: 'esm', platform: 'node',
});
const { parseDimensionInput } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

test('bare lengths are metres regardless of magnitude, explicit suffixes always win', () => {
  for (const [input, lengthM] of [['99', 99], ['100', 100], ['4500', 4500], ['99mm', .099],
    ['100mm', .1], ['4500mm', 4.5], ['3.6m', 3.6], ['360cm', 3.6]]) {
    assert.deepEqual(parseDimensionInput(input, 5), { relative: false, valueM: lengthM, lengthM });
  }
});

test('signed offsets use the same units and must leave a positive dimension', () => {
  for (const [input, valueM] of [['+250mm', .25], ['-0.5m', -.5], ['+0.5', .5],
    ['-0.25', -.25], ['+500mm', .5], ['-200mm', -.2], ['+100', 100]]) {
    assert.deepEqual(parseDimensionInput(input, 2), { relative: true, valueM, lengthM: 2 + valueM });
  }
  for (const invalid of ['', '0', '100in', 'NaN', '-2', '-3m', '+0cm', 'mm', '1.2.3']) {
    assert.throws(() => parseDimensionInput(invalid, 2));
  }
});
