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
  hasExplicitModuleDims,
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

test('Step 1 & Step 2: staggered walls merge at 0.8m/2.0m, scale-shrink clips openings, seamless wall has groutMm=0, and 3D UX wiring', async () => {
  // 1. Staggered 0.8m overlap on 2.0m walls (40% < old 45%) pairs into 1 shared wall
  const staggered = [
    { id: 'r1', points: [[0, 0], [2000, 0], [2000, 2000], [0, 2000], [0, 0]] },
    { id: 'r2', points: [[1200, 2000], [3200, 2000], [3200, 4000], [1200, 4000], [1200, 2000]] },
  ];
  const stTopo = buildClientWallTopology(staggered, 0.001);
  assert.equal(stTopo.walls.length, 7);
  assert.equal(stTopo.walls.filter((w) => w.faces.length === 2).length, 1);

  // 2. Downward scale shrink clips partially overflowing opening in sameW fast-path and demotes overlaps
  const singleRoom = [{ id: 'z1', points: [[0, 0], [4000, 0], [4000, 3000], [0, 3000], [0, 0]] }];
  const baseTopo = buildClientWallTopology(singleRoom, 0.001);
  const wBot = baseTopo.walls.find((w) => w.faces[0].edgeIndex === 0);
  assert.ok(wBot);
  const shrunk = buildClientWallTopology(singleRoom, '0.0007', [], {
    version: 1, drawingId: 'd1', drawingRevision: 1, pageIndex: 0, topologyHash: '',
    walls: baseTopo.walls,
    rooms: {},
    openings: [
      {
        id: 'op-clip', wallId: wBot.id, kind: 'door', offsetM: '2.4', widthM: '0.9', sillM: '0', headM: '2.1',
        source: 'manual', confidence: 1, status: 'confirmed', heightSource: 'default', interruptsSkirting: true, evidenceIds: [],
      },
      {
        id: 'op-overlap', wallId: wBot.id, kind: 'door', offsetM: '2.5', widthM: '0.5', sillM: '0', headM: '2.1',
        source: 'manual', confidence: 1, status: 'confirmed', heightSource: 'default', interruptsSkirting: true, evidenceIds: [],
      },
      {
        id: 'op-gone', wallId: wBot.id, kind: 'door', offsetM: '3.0', widthM: '0.9', sillM: '0', headM: '2.1',
        source: 'manual', confidence: 1, status: 'confirmed', heightSource: 'default', interruptsSkirting: true, evidenceIds: [],
      },
    ],
  });
  const byId = new Map(shrunk.openings.map((o) => [o.id, o]));
  assert.equal(byId.has('op-gone'), false);
  assert.equal(byId.get('op-clip')?.widthM, '0.4');
  assert.equal(byId.get('op-clip')?.status, 'confirmed');
  assert.equal(byId.get('op-overlap')?.widthM, '0.3');
  assert.equal(byId.get('op-overlap')?.status, 'proposed');

  // 3. Seamless vs modular wall dimensions
  assert.equal(hasExplicitModuleDims('无缝批刮'), false);
  assert.equal(hasExplicitModuleDims('2400×600×21 mm'), true);
  assert.equal(parseMaterialDimensionsMm('无缝批刮', 'wall').groutMm, 0);
  assert.equal(parseMaterialDimensionsMm('涂布率 12 m²/L', 'wall').groutMm, 0);
  assert.ok(parseMaterialDimensionsMm('600×1200 mm', 'wall').groutMm > 0);

  // 4. Source contracts: specimen tier/color + 3D wall selection + opening tuner + wall textures
  const fs = await import('node:fs');
  const engineSrc = fs.readFileSync(new URL('../src/editions/useAuroraEngine.ts', import.meta.url), 'utf8');
  assert.match(engineSrc, /'型号', '颜色', '备注'/, 'seedSpecimenPack must include 颜色 column');
  assert.match(engineSrc, /s\.unitPrice, '公开参考'/, 'seedSpecimenPack must use 公开参考 so priceTier is public');
  assert.match(engineSrc, /function updateOpening\(/, 'useAuroraEngine must implement updateOpening');
  const sharedSrc = fs.readFileSync(new URL('../src/editions/EditionSharedViews.tsx', import.meta.url), 'utf8');
  assert.match(sharedSrc, /wallImageUrl:\s*wCard\?\.imageUrl/, 'EditionSharedViews must pass wallImageUrl into MultiRoomSpatial3D');
  assert.match(sharedSrc, /onUpdateOpening=/, 'EditionSharedViews must wire onUpdateOpening');
  const spatialSrc = fs.readFileSync(new URL('../src/MultiRoomSpatial3D.tsx', import.meta.url), 'utf8');
  assert.match(spatialSrc, /applyWallBoxWorldUVs/, 'MultiRoomSpatial3D must apply world-metre wall UVs');
  assert.match(spatialSrc, /selectedWallId/, 'MultiRoomSpatial3D must support 3D wall selection');
  assert.match(spatialSrc, /ed-opening-tuner/, 'MultiRoomSpatial3D must render inline opening position/width tuner');
});

test('Round 2: 3D floor splice splitRoom seams, non-passive wheel/pan/reset, draft-aware apply-unit & 3D undo history contracts', async () => {
  const { splitRoom } = await import('../src/spatialCost.ts');
  const rect = [[0, 0], [4000, 0], [4000, 3000], [0, 3000], [0, 0]];
  for (const axis of ['x', 'y']) {
    const sp = splitRoom(rect, axis, 0.4);
    assert.ok(sp.primary.length >= 4 && sp.secondary.length >= 4);
    assert.equal(sp.seams.length, 1);
    assert.ok(sp.seamLengthUnits > 0);
  }

  const fs = await import('node:fs');
  const engineSrc = fs.readFileSync(new URL('../src/editions/useAuroraEngine.ts', import.meta.url), 'utf8');
  assert.match(engineSrc, /hasDraft && draft \? \{ changes: draft \} : \{\}/, 'applyDrawingUnit must send unsaved draft changes');
  assert.match(engineSrc, /function updateSpatial3D\(mutator: \(prev: Spatial3D\) => Spatial3D, recordHistory = true\)/, 'updateSpatial3D must default recordHistory to true');

  const spatialSrc = fs.readFileSync(new URL('../src/MultiRoomSpatial3D.tsx', import.meta.url), 'utf8');
  assert.match(spatialSrc, /renderer\.localClippingEnabled = true/, 'MultiRoomSpatial3D must enable local clipping for spliced floors');
  assert.match(spatialSrc, /addEventListener\('wheel', onNativeWheel, \{ passive: false \}\)/, 'MultiRoomSpatial3D must attach non-passive wheel listener');
  assert.match(spatialSrc, /复位视角/, 'MultiRoomSpatial3D must provide camera reset button');
  assert.match(spatialSrc, /sliderDragRecordedRef/, 'MultiRoomSpatial3D must coalesce range slider undo history');

  const captureSrc = fs.readFileSync(new URL('../src/spatial3d/capture.ts', import.meta.url), 'utf8');
  assert.match(captureSrc, /clippingPlanes: clipsOf\(origMat\)/, 'capture.ts must preserve clippingPlanes on Surface ID pass');

  const datumSrc = fs.readFileSync(new URL('../src/editions/edition-b/DatumPlan.tsx', import.meta.url), 'utf8');
  assert.match(datumSrc, /3D 实体自动扣减/, 'DatumPlan wall inspector must disclose active 3D structured opening mode');
  assert.doesNotMatch(datumSrc, /applyDrawingUnit\(effectiveUnitForApply\)[\s\S]{0,10}hasDraft/, 'applyDrawingUnit button must not lock on hasDraft');
});
