import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computeFloorplanOrigin,
  polygonCentroid2D,
  sourceToWorldXZ,
  worldXZToSource,
} from '../src/spatial3d/coordinates.ts';
import {
  buildClientWallTopology,
  sliceWallAroundOpenings,
} from '../src/spatial3d/wallTopology.ts';
import {
  parseMaterialDimensionsMm,
  SPATIAL_SPECIMEN_PACK,
} from '../src/spatial3d/materialSpecimens.ts';
import {
  providerCapabilities,
  requiredCapability,
} from '../src/editions/providerCapabilities.ts';

test('coordinates round-trip preserves world meters for both DXF (yUp=true) and raster/PDF (yUp=false)', () => {
  const rooms = [
    { points: [[0, 0], [4000, 0], [4000, 3000], [0, 3000], [0, 0]] },
    { points: [[4000, 0], [8000, 0], [8000, 3000], [4000, 3000], [4000, 0]] },
  ];
  for (const yUp of [true, false]) {
    const origin = computeFloorplanOrigin(rooms, 0.001, yUp);
    assert.equal(origin.scaleM, 0.001);
    const sample = [2500, 1800];
    const [wx, wz] = sourceToWorldXZ(sample, origin);
    const [rx, rz] = worldXZToSource(wx, wz, origin);
    assert.ok(Math.abs(rx - sample[0]) < 1e-6, `x round-trip mismatch for yUp=${yUp}`);
    assert.ok(Math.abs(rz - sample[1]) < 1e-6, `y round-trip mismatch for yUp=${yUp}`);
  }
  const c = polygonCentroid2D(rooms[0].points);
  assert.ok(Math.abs(c[0] - 2000) < 1e-6 && Math.abs(c[1] - 1500) < 1e-6);
});

test('wallTopology deduplicates shared walls across rooms and slices door/window openings without CSG', () => {
  const rooms = [
    { id: 'r1', points: [[0, 0], [4000, 0], [4000, 3000], [0, 3000], [0, 0]] },
    { id: 'r2', points: [[4000, 0], [8000, 0], [8000, 3000], [4000, 3000], [4000, 0]] },
  ];
  const topo = buildClientWallTopology(rooms, 0.001);
  // 2 rectangles = 8 directed edges, 1 shared partition -> 7 unique physical WallRuns
  assert.equal(topo.walls.length, 7);
  const shared = topo.walls.filter((w) => w.faces.length === 2);
  assert.equal(shared.length, 1);

  const { solids, frames } = sliceWallAroundOpenings(4.0, 2.8, [
    {
      id: 'd1', wallId: shared[0].id, kind: 'door', offsetM: '1.0', widthM: '0.9', sillM: '0', headM: '2.1',
      source: 'manual', confidence: 1, status: 'confirmed', heightSource: 'default', interruptsSkirting: true, evidenceIds: [],
    },
    {
      id: 'w1', wallId: shared[0].id, kind: 'window', offsetM: '2.4', widthM: '1.2', sillM: '0.9', headM: '2.1',
      source: 'manual', confidence: 1, status: 'confirmed', heightSource: 'default', interruptsSkirting: false, evidenceIds: [],
    },
  ]);
  assert.equal(frames.length, 2);
  const solidArea = solids.reduce((acc, s) => acc + (s.x1 - s.x0) * (s.y1 - s.y0), 0);
  const expectedArea = 4.0 * 2.8 - (0.9 * 2.1) - (1.2 * 1.2);
  assert.ok(Math.abs(solidArea - expectedArea) < 1e-6, `solid=${solidArea}, expected=${expectedArea}`);
});

test('materialSpecimens parses tile/plank mm formats and exposes 12 curated spatial templates', () => {
  assert.equal(SPATIAL_SPECIMEN_PACK.length, 12);
  const plank = parseMaterialDimensionsMm('1900×190×15 mm', 'floor');
  assert.equal(plank.isPlank, true);
  assert.equal(plank.widthMm, 190);
  assert.equal(plank.lengthMm, 1900);

  const tile = parseMaterialDimensionsMm('600x1200 mm', 'floor');
  assert.equal(tile.isPlank, false);
  assert.equal(tile.widthMm, 600);
  assert.equal(tile.lengthMm, 1200);
});

test('providerCapabilities cleanly gates Track A server-backed routes in Guest mode while keeping Local enabled', () => {
  assert.equal(providerCapabilities.local.magicRoomPick, true);
  assert.equal(providerCapabilities.local.cloudSpatialRender, true);
  assert.equal(providerCapabilities.guest.magicRoomPick, false);
  assert.equal(providerCapabilities.guest.cloudSpatialRender, false);

  assert.equal(requiredCapability('poc/studies/s1/drawing/apply-unit', 'POST'), 'magicRoomPick');
  assert.equal(requiredCapability('poc/studies/s1/drawing/pick-room', 'POST'), 'magicRoomPick');
  assert.equal(requiredCapability('poc/studies/s1/drawing/auto-rooms', 'POST'), 'magicRoomPick');
  assert.equal(requiredCapability('poc/studies/s1/spatial/captures', 'POST'), 'cloudSpatialRender');
  assert.equal(requiredCapability('poc/studies/s1/spatial/renders', 'POST'), 'cloudSpatialRender');
  assert.equal(requiredCapability('poc/studies/s1/drawing/vision-hints', 'POST'), 'cloudSpatialRender');
  assert.equal(requiredCapability('poc/studies/s1/spatial/topology', 'POST'), 'cadContourExtraction');
});

test('P0-06 & P1-06: buildClientWallTopology records scale-invariant [startT, endT] and keeps unique wall IDs on split', () => {
  const rooms = [
    { id: 'room_a', points: [[0, 0], [6000, 0], [6000, 3000], [0, 3000], [0, 0]] },
    { id: 'room_b', points: [[0, 3000], [2000, 3000], [2000, 5000], [0, 5000], [0, 3000]] },
  ];
  const topo = buildClientWallTopology(rooms, 0.001);
  const shared = topo.walls.filter((w) => w.faces.length === 2);
  assert.equal(shared.length, 1);
  const fA = shared[0].faces.find((f) => f.zoneId === 'room_a');
  const fB = shared[0].faces.find((f) => f.zoneId === 'room_b');
  assert.ok(fA && fB);
  assert.ok(Math.abs((Number(fA.endT) - Number(fA.startT)) * 6 - 6) < 1e-4);
  assert.ok(Math.abs((Number(fB.endT) - Number(fB.startT)) * 6 - 2) < 1e-3);

  // Pull room_b away by 1m -> shared wall splits into 2 walls with DISTINCT IDs!
  const splitRooms = [
    rooms[0],
    { id: 'room_b', points: [[0, 4000], [2000, 4000], [2000, 6000], [0, 6000], [0, 4000]] },
  ];
  const splitTopo = buildClientWallTopology(splitRooms, 0.001, [], {
    version: 1, drawingId: 'd1', drawingRevision: 1, pageIndex: 0, topologyHash: '',
    walls: topo.walls, rooms: {}, openings: [],
  });
  const ids = splitTopo.walls.map((w) => w.id);
  assert.equal(new Set(ids).size, ids.length, 'splitting a shared wall must produce unique wall IDs');
});

test('P0-02 / P1-09 / P1-12: engine contract uses captureId, scheme, bare render array, and 3-item commit chunks', async () => {
  const fs = await import('node:fs');
  const engineSrc = fs.readFileSync(new URL('../src/editions/useAuroraEngine.ts', import.meta.url), 'utf8');
  assert.match(engineSrc, /capture_id:\s*captureId/, 'captureAndRenderSpatial must map captureId -> capture_id');
  assert.match(engineSrc, /reuseCaptureId/, 'captureAndRenderSpatial must support reusing captureId across retries');
  const panelSrc = fs.readFileSync(new URL('../src/editions/SpatialRenderPanel.tsx', import.meta.url), 'utf8');
  assert.match(panelSrc, /!isFallbackBase\s*&&\s*!isUnverifiedConcept/, 'unverified concept fallback must not duplicate notes[0]');
  assert.match(engineSrc, /Array\.isArray\(res\)\s*\?\s*res/, 'listSpatialRenders must consume bare array response');
  assert.match(engineSrc, /imported\.items\s*\?\?\s*imported\.cards/, 'seedSpecimenPack must consume imported.items');
  assert.match(engineSrc, /for\s*\(let i = 0; i < cards\.length; i \+= 3\)/, 'seedSpecimenPack must chunk commits <= 3');
  assert.match(engineSrc, /apply_unit_scale:\s*opts\.apply_unit_scale\s*\?\?\s*false/, 'extractContours must default apply_unit_scale to false');
});
