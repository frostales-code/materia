import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateSpatial } from '../src/spatialCost.ts';
import SPATIAL_CATALOG from '../src/spatialCatalog.json' with { type: 'json' };

test('TypeScript spatialCost matches Python Decimal structured opening & skirting deduction exactly', () => {
  const zone = {
    id: 'z1',
    points: [[0, 0], [4000, 0], [4000, 3000], [0, 3000], [0, 0]],
    waste_rate: '0.05',
  };
  const wallSpec = SPATIAL_CATALOG.wall.find(w => w.id !== 'wall-none');
  const detailSpec = SPATIAL_CATALOG.details.find(d => d.category === 'wall_floor');
  const spatial3d = {
    version: 1,
    drawingId: 'd1',
    drawingRevision: 1,
    pageIndex: 0,
    topologyHash: 'hash-1',
    walls: [
      { id: 'w-bot', a: [0, 0], b: [4000, 0], faces: [{ zoneId: 'z1', edgeIndex: 0 }], thicknessM: '0.1524', thicknessSource: 'default', boundaryMode: 'clear' },
      { id: 'w-top', a: [0, 3000], b: [4000, 3000], faces: [{ zoneId: 'z1', edgeIndex: 2 }], thicknessM: '0.1524', thicknessSource: 'default', boundaryMode: 'clear' },
    ],
    rooms: {
      z1: { zoneId: 'z1', openingMode: 'structured', fallbackHeightM: '2.8', heightSource: 'default', flooringRotationDeg: 0, flooringOrigin: null, groutMm: '2' },
    },
    openings: [
      { id: 'op-d1', wallId: 'w-bot', kind: 'door', offsetM: '1.2', widthM: '0.9', sillM: '0', headM: '2.1', source: 'manual', confidence: 1, status: 'confirmed', heightSource: 'manual', interruptsSkirting: true, evidenceIds: [] },
      { id: 'op-w1', wallId: 'w-top', kind: 'window', offsetM: '1.0', widthM: '1.2', sillM: '0.9', headM: '2.4', source: 'manual', confidence: 1, status: 'confirmed', heightSource: 'manual', interruptsSkirting: false, evidenceIds: [] },
    ],
  };

  const result = calculateSpatial(
    {
      measurements: { z1: { quantity: '12', confirmed: true } },
      assignments: { z1: 'tile-a' },
      budget: null,
      spatial_config: {
        walls: { z1: { enabled: true, materialId: wallSpec.id, heightM: '2.8', openingDeductionM2: '2.1', detailId: detailSpec.id } },
        splices: {},
        ceilings: {},
        labor: { enabled: false, rates: { floor: '0', wall: '0', ceiling: '0', detail: '0' } },
      },
      canvas: { spatial3d },
    },
    [zone],
    {
      catalog: SPATIAL_CATALOG,
      scales: { z1: '0.001' },
      floorRules: { 'tile-a': { id: 'tile-a', name: '瓷砖 A', pack: '1.44', packUnit: '箱', unitPrice: '100', priceUnit: 'm2', priceTier: 'formal' } },
    },
  );

  assert.equal(result.rooms.z1.perimeter, '14');
  assert.equal(result.rooms.z1.wall, '35.51');
  assert.equal(result.rooms.z1.skirting, '13.1');
});

test('TypeScript spatialCost cross-room pooling reproduces exact +54 CNY split-box delta', () => {
  const zones = [
    { id: 'living', waste_rate: '0.05' },
    { id: 'study', waste_rate: '0.05' },
  ];
  const baseCfg = {
    walls: {}, splices: {}, ceilings: {},
    labor: { enabled: false, rates: { floor: '0', wall: '0', ceiling: '0', detail: '0' } },
  };
  const inputs = {
    catalog: SPATIAL_CATALOG,
    scales: {},
    floorRules: {
      'tile-a': { id: 'tile-a', name: '瓷砖 A', pack: '1.44', packUnit: '箱', unitPrice: '144', priceUnit: 'pack', priceTier: 'formal' },
      'tile-b': { id: 'tile-b', name: '瓷砖 B', pack: '1.44', packUnit: '箱', unitPrice: '129', priceUnit: 'pack', priceTier: 'formal' },
    },
  };
  const same = calculateSpatial(
    { measurements: { living: { quantity: '12', confirmed: true }, study: { quantity: '7', confirmed: true } }, assignments: { living: 'tile-a', study: 'tile-a' }, budget: null, spatial_config: baseCfg },
    zones, inputs,
  );
  const split = calculateSpatial(
    { measurements: { living: { quantity: '12', confirmed: true }, study: { quantity: '7', confirmed: true } }, assignments: { living: 'tile-a', study: 'tile-b' }, budget: null, spatial_config: baseCfg },
    zones, inputs,
  );
  assert.equal(same.total, '2016.00');
  assert.equal(split.total, '2070.00');
});

test('P0-06: Partial shared wall deducts door ONLY from facing room in TypeScript spatialCost', () => {
  const zones = [
    { id: 'room_a', points: [[0, 0], [6000, 0], [6000, 3000], [0, 3000], [0, 0]], waste_rate: '0' },
    { id: 'room_b', points: [[0, 3000], [2000, 3000], [2000, 5000], [0, 5000], [0, 3000]], waste_rate: '0' },
  ];
  const wallSpec = SPATIAL_CATALOG.wall.find((w) => w.id !== 'wall-none');
  const detailSpec = SPATIAL_CATALOG.details.find((d) => d.category === 'wall_floor');
  const wallCfg = {
    enabled: true, materialId: wallSpec.id, heightM: 2.8, openingDeductionM2: 0, detailId: detailSpec.id,
  };
  const spatial3d = {
    version: 1, drawingId: 'd1', drawingRevision: 1, pageIndex: 0, topologyHash: 'h',
    walls: [{
      id: 'w-shared', a: [0, 3000], b: [6000, 3000],
      faces: [
        { zoneId: 'room_a', edgeIndex: 2, startM: '0', endM: '6' },
        { zoneId: 'room_b', edgeIndex: 0, startM: '0', endM: '2' },
      ],
      thicknessM: '0.2', thicknessSource: 'measured', boundaryMode: 'clear',
    }],
    rooms: {
      room_a: { zoneId: 'room_a', openingMode: 'structured', fallbackHeightM: '2.8', heightSource: 'default', flooringRotationDeg: 0, flooringOrigin: null, groutMm: '2' },
      room_b: { zoneId: 'room_b', openingMode: 'structured', fallbackHeightM: '2.8', heightSource: 'default', flooringRotationDeg: 0, flooringOrigin: null, groutMm: '2' },
    },
    openings: [{
      id: 'op-d', wallId: 'w-shared', kind: 'door', offsetM: '4.0', widthM: '0.9', sillM: '0', headM: '2.1',
      source: 'manual', confidence: 1, status: 'confirmed', heightSource: 'default', interruptsSkirting: true, evidenceIds: [],
    }],
  };
  const inputs = {
    catalog: SPATIAL_CATALOG,
    scales: { room_a: '0.001', room_b: '0.001' },
    floorRules: { 'tile-a': { id: 'tile-a', name: 'Tile A', pack: '1.44', packUnit: '箱', unitPrice: '100', priceTier: 'formal' } },
  };
  const out = calculateSpatial({
    measurements: { room_a: { quantity: '18', confirmed: true }, room_b: { quantity: '4', confirmed: true } },
    assignments: { room_a: 'tile-a', room_b: 'tile-a' },
    budget: null,
    spatial_config: { walls: { room_a: wallCfg, room_b: wallCfg }, splices: {}, ceilings: {}, labor: { enabled: false } },
    canvas: { spatial3d },
  }, zones, inputs);
  assert.equal(out.rooms.room_a.wall, '48.51');
  assert.equal(out.rooms.room_a.skirting, '17.1');
  assert.equal(out.rooms.room_b.wall, '22.4');
  assert.equal(out.rooms.room_b.skirting, '8');
});

test('R3 P0: Exact Decimal face interval avoids rounding overcharge on 6m and 6.5m shared walls', () => {
  const wallSpec = SPATIAL_CATALOG.wall.find((w) => w.id !== 'wall-none');
  const detailSpec = SPATIAL_CATALOG.details.find((d) => d.category === 'wall_floor' && Number(d.packLengthM) === 2.5)
    ?? SPATIAL_CATALOG.details.find((d) => d.category === 'wall_floor');
  const wallCfg = {
    enabled: true, materialId: wallSpec.id, heightM: '2.8', openingDeductionM2: '0',
    detailId: detailSpec.id,
  };
  const expectedPacks = String(Math.ceil(7.5 / Number(detailSpec.packLengthM)));
  for (const sharedLen of [6000, 6500]) {
    const canvasZones = [
      { id: 'r_small', name: '小房', points: [[0, 0], [2000, 0], [2000, 2000], [0, 2000], [0, 0]] },
      { id: 'r_long', name: '大房', points: [[0, 2000], [sharedLen, 2000], [sharedLen, 5000], [0, 5000], [0, 2000]] },
    ];
    const zones = [
      { id: 'r_small', name: '小房', points: canvasZones[0].points, waste_rate: '0' },
      { id: 'r_long', name: '大房', points: canvasZones[1].points, waste_rate: '0' },
    ];
    const spatial3d = {
      version: 1, drawingId: 'd1', drawingRevision: 1, pageIndex: 0, topologyHash: 'h',
      walls: [{
        id: 'w-shared', a: [0, 2000], b: [sharedLen, 2000],
        faces: [
          { zoneId: 'r_small', edgeIndex: 2, startT: '0', endT: (2000 / sharedLen).toFixed(12) },
          { zoneId: 'r_long', edgeIndex: 0, startT: '0', endT: '1' },
        ],
        thicknessM: '0.1524', thicknessSource: 'default', boundaryMode: 'clear',
      }],
      rooms: {
        r_small: { zoneId: 'r_small', openingMode: 'structured', fallbackHeightM: '2.8', heightSource: 'default', flooringRotationDeg: 0, flooringOrigin: null, groutMm: '2' },
        r_long: { zoneId: 'r_long', openingMode: 'legacy', fallbackHeightM: '2.8', heightSource: 'default', flooringRotationDeg: 0, flooringOrigin: null, groutMm: '2' },
      },
      openings: [{
        id: 'op-d', wallId: 'w-shared', kind: 'door', offsetM: '1.5', widthM: '0.9', sillM: '0', headM: '2.1',
        source: 'manual', confidence: 1, status: 'confirmed', heightSource: 'default', interruptsSkirting: true, evidenceIds: [],
      }],
    };
    const inputs = {
      catalog: SPATIAL_CATALOG,
      scales: { r_small: '0.001', r_long: '0.001' },
      floorRules: { 'tile-a': { id: 'tile-a', name: 'Tile A', pack: '1.44', packUnit: '箱', unitPrice: '100', priceTier: 'formal' } },
    };
    const out = calculateSpatial({
      measurements: { r_small: { quantity: '4', confirmed: true }, r_long: { quantity: '18', confirmed: true } },
      assignments: { r_small: 'tile-a', r_long: 'tile-a' },
      budget: null,
      spatial_config: { walls: { r_small: wallCfg }, splices: {}, ceilings: {}, labor: { enabled: false } },
      canvas: { zones: canvasZones, spatial3d },
    }, zones, inputs);
    assert.equal(out.rooms.r_small.skirting, '7.5');
    const skirtRow = out.rows.find(r => r.surface === 'detail');
    assert.equal(skirtRow.packCount, expectedPacks);
  }
});

test('R5 P0: Exact DecimalValue clipping at 2.77m/1000px preserves 0.03994m deduction (7.5m, 3 packs)', async () => {
  const { buildClientWallTopology } = await import('../src/spatial3d/wallTopology.ts');
  const wallSpec = SPATIAL_CATALOG.wall.find((w) => w.id !== 'wall-none');
  const detailSpec = SPATIAL_CATALOG.details.find((d) => d.category === 'wall_floor' && Number(d.packLengthM) === 2.5)
    ?? SPATIAL_CATALOG.details.find((d) => d.category === 'wall_floor');
  const scaleStr = '0.00277';
  const rooms = [
    { id: 'r_a', name: 'A', points: [[0, 0], [722, 0], [722, 639], [0, 639], [0, 0]] },
    { id: 'r_b', name: 'B', points: [[0, 639], [2166, 639], [2166, 1500], [0, 1500], [0, 639]] },
  ];
  const initial = buildClientWallTopology(rooms, scaleStr, [], null);
  const sharedWall = initial.walls.find((w) => w.faces.length === 2);
  assert.ok(sharedWall);
  const prevS3d = {
    version: 1, drawingId: 'd1', drawingRevision: 1, pageIndex: 0, topologyHash: 'h',
    walls: initial.walls,
    rooms: {
      r_a: { zoneId: 'r_a', openingMode: 'structured', fallbackHeightM: '2.8', heightSource: 'default', flooringRotationDeg: 0, flooringOrigin: null, groutMm: '2' },
    },
    openings: [{
      id: 'op-r5', wallId: sharedWall.id, kind: 'door', offsetM: '1.96', widthM: '0.9', sillM: '0', headM: '2.1',
      source: 'manual', confidence: 1, status: 'confirmed', heightSource: 'default', interruptsSkirting: true, evidenceIds: [],
    }],
  };
  const afterDelete = buildClientWallTopology([rooms[0]], scaleStr, [], prevS3d);
  assert.equal(afterDelete.openings.length, 1);
  assert.equal(afterDelete.openings[0].widthM, '0.03994');

  const out = calculateSpatial({
    measurements: { r_a: { quantity: '1.278', confirmed: true } },
    assignments: { r_a: 'tile-a' },
    budget: null,
    spatial_config: {
      walls: { r_a: { enabled: true, materialId: wallSpec.id, heightM: '2.8', openingDeductionM2: '0', detailId: detailSpec.id } },
      splices: {}, ceilings: {}, labor: { enabled: false },
    },
    canvas: {
      zones: [rooms[0]],
      spatial3d: { ...prevS3d, walls: afterDelete.walls, openings: afterDelete.openings },
    },
  }, [{ id: 'r_a', name: 'A', points: rooms[0].points, waste_rate: '0' }], {
    catalog: SPATIAL_CATALOG,
    scales: { r_a: scaleStr },
    floorRules: { 'tile-a': { id: 'tile-a', name: 'Tile A', pack: '1.44', packUnit: '箱', unitPrice: '100', priceTier: 'formal' } },
  });
  assert.equal(out.rooms.r_a.skirting, '7.5');
  assert.equal(out.rows.find((r) => r.surface === 'detail').packCount, '3');
});
