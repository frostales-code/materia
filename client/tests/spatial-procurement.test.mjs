import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

const source = await readFile(new URL('../src/spatialCost.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { allocateSpatialRow, procurementStats } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputText).toString('base64')
);

test('each pooled row leaves the residual cent with its final zone', () => {
  const row = {
    knownAmount: '10.00',
    zoneIds: ['north', 'east', 'hall'],
    zoneNetQuantities: { north: '1.000000000001', east: '1.000000000001', hall: '1.000000000001' },
  };
  assert.deepEqual(allocateSpatialRow(row), { north: '3.33', east: '3.33', hall: '3.34' });
  assert.deepEqual(allocateSpatialRow({ ...row, knownAmount: null }), {});
});

test('rounding surplus uses paired material areas and sums packages only within units', () => {
  const material = { layer: 'material', quantityUnit: 'm2', requiredQuantity: '100', purchaseQuantity: '105', packCount: '7', packUnit: '箱' };
  const rows = [
    material,
    { ...material, requiredQuantity: '50', purchaseQuantity: null, packCount: null },
    { ...material, layer: 'labor', requiredQuantity: '150', purchaseQuantity: '150', packCount: null },
    { ...material, layer: 'linear', quantityUnit: 'm', packCount: '2', packUnit: '根' },
  ];
  const stats = procurementStats({ rows });
  assert.equal(stats.overagePct, 5);
  assert.equal(stats.totalBuyM2, 105);
  assert.equal(stats.packUnitBreakdown.replaceAll('\u202f', ' '), '7 箱 · 2 根');

  // Equivalent English/Chinese pack units ('box' and '箱') must normalize before aggregation
  const mixedStats = procurementStats({
    rows: [
      { ...material, packCount: '119', packUnit: '箱' },
      { ...material, packCount: '78', packUnit: 'box' },
      { ...material, layer: 'linear', quantityUnit: 'm', packCount: '6', packUnit: 'bucket' },
    ],
  });
  assert.equal(mixedStats.packUnitBreakdown.replaceAll('\u202f', ' '), '197 箱 · 6 桶');
});
