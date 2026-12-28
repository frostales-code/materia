import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

const { outputFiles } = await build({
  stdin: { contents: "export * from './src/lib/edgeDrive'; export * from './src/lib/constraintSolver'; export * from './src/editions/studyCanvas'; export * from './src/editions/guestProvider'; export { polygonAreaM2 } from './src/fastCalc';", resolveDir: import.meta.dirname + '/..' },
  bundle: true, write: false, format: 'esm', platform: 'node',
});
const api = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, a + ' ≠ ' + b);

const { parseDimensionInput, driveEdgeLength, driveEdgeOffset, edgeFrame, moveVertex, solveGeometryConstraints,
  detectSharedWallDependencies, polygonAreaM2, satisfied } = api;
const rect = (x,y,w,h) => [[x,y],[x+w,y],[x+w,y+h],[x,y+h],[x,y]];
const box = rect(0,0,4,3);
const ref = (zoneId, edgeIndex) => ({ zoneId, edgeIndex });
const lock = (edgeIndex, lengthM, zoneId='a') => ({
  ...ref(zoneId, edgeIndex), id: 'lock' + lengthM, active: true, kind: 'edge_length', lengthM,
});
const ortho = { id: 'o', kind: 'orthogonal', zoneId: 'a', active: true };
const solve = (editedPoints, constraints = [], overrides = {}) => solveGeometryConstraints({
  baseZonesById: { a: box }, scaleByZone: { a: 1 }, editedZoneId: 'a', editedPoints, editKind: 'vertex',
  editedIndices: [0], constraints, autoSharedWallCascade: false, ...overrides,
});
test('dimension units, relative offsets and invalid lengths', () => {
  for (const value of ['4.5', '4.5m', '4500', '4500mm', '450cm', ' 450 CM ']) {
    assert.deepEqual(parseDimensionInput(value), { relative: false, valueM: 4.5, lengthM: 4.5 });
  }
  for (const value of ['+0.5','+500mm','+50cm']) assert.equal(parseDimensionInput(value, 4).lengthM, 4.5);
  assert.equal(parseDimensionInput('-250mm').valueM, -.25);
  assert.equal(parseDimensionInput('-0.3', 1).lengthM, .7);
  assert.equal(parseDimensionInput('100').lengthM, .1);
  for (const input of ['NaN','1e2','Infinity','', '0', '-0', '+', '3ft','1.2.3', '-401cm','-4']) {
    assert.throws(() => parseDimensionInput(input, 4));
  }
});

test('start, centre, end and normal pushes preserve closed right-angle sides', () => {
  for (const [anchor, x] of [['start', 0], ['center', -.5], ['end', -1]]) {
    assert.deepEqual(driveEdgeLength(box, 0, 5, 1, anchor), rect(x,0,5,3));
  }
  assert.deepEqual(driveEdgeOffset(box, 3, .5), rect(-.5,0,4.5,3));
  assert.deepEqual(driveEdgeOffset(box, 0, -.5), rect(0,.5,4,2.5));
  assert.deepEqual(driveEdgeOffset(box.slice().reverse(), 3, .5), rect(0,-.5,4,3.5).reverse());
  const l = [[0,0],[5,0],[5,2],[3,2],[3,4],[0,4],[0,0]];
  assert.deepEqual(driveEdgeOffset(l,2,.5).slice(2,4), [[5,2.5],[3,2.5]]);
  assert.deepEqual(box, rect(0,0,4,3));
});

const bundle = JSON.parse(await readFile(new URL('../public/data/guest_demo_bundle_v1.json', import.meta.url)));
const rows = bundle.studyResult.replacement.board.zones;
const [first, second, third, hall] = rows.map(z => z.id);
const demo = Object.fromEntries(rows.map(z => [z.id, z.points]));
const scales = Object.fromEntries(rows.map(z => [z.id, .0254]));
const cascade = (zones, edge = 2, id = first, distance = .5) =>
  solve(driveEdgeOffset(zones[id], edge, distance, scales[id]), [], {
    baseZonesById: zones, editedZoneId: id, scaleByZone: scales, editKind: 'edge_offset',
    editedIndices: [edge, (edge+1)%(zones[id].length-1)], autoSharedWallCascade: true,
  });

test('real L hall: three partial spine links, return wall, both partitions and bidirectional propagation', () => {
  const links = detectSharedWallDependencies(demo, scales);
  assert.equal(links.length, 6);
  for (const c of links) {
    assert.equal(c.mode, 'offset');
    close(c.offsetM, .1524);
    assert.ok(satisfied(c, demo, scales));
  }
  const spine = links.filter(c => [c.a,c.b].some(r => r.zoneId === hall && r.edgeIndex === 3));
  assert.equal(spine.length, 3);
  for (const [id, edge] of [[hall,3], [third,3]]) {
    const result = cascade(demo, edge, id, .1);
    assert.ok(result.ok, JSON.stringify(result.conflicts));
    assert.equal(result.movedZoneIds.length, 4);
    for (const c of links) assert.ok(satisfied(c, result.zonesById, scales));
  }
});

test('partition push transfers exactly width × 0.5 m² with no new gap or overlap', () => {
  const flush = structuredClone(demo);
  flush[second] = flush[second].map(([x,y]) => [x,y-6]);
  for (const zones of [demo, flush]) {
    const result = cascade(zones);
    assert.ok(result.ok, JSON.stringify(result.conflicts));
    assert.deepEqual(result.movedZoneIds, [first,second]);
    const next = result.zonesById;
    const area = p => polygonAreaM2(p, .0254);
    close(area(next[first]) - area(zones[first]), 318 * .0254 * .5);
    close(area(next[second]) - area(zones[second]), -318 * .0254 * .5);
    close(area(next[first])+area(next[second]), area(zones[first])+area(zones[second]));
    for (const [i,j] of [[3,0],[2,1]]) {
      close(next[first][i][0],next[second][j][0]);
      close(next[second][j][1]-next[first][i][1], zones === demo ? 6 : 0);
    }
    assert.deepEqual(next[hall], zones[hall]);
    assert.deepEqual(next[third], zones[third]);
  }
});

test('orthogonal drag resizes a rectangle; locks move the free side, reject contradictory and direct edits', () => {
  const moved = moveVertex(box, 0, [-1,-1]);
  const square = solve(moved, [ortho]);
  assert.ok(square.ok);
  assert.deepEqual(square.zonesById.a, rect(-1,-1,5,4));
  const fixed = solve(moved, [ortho, lock(0,4)]);
  assert.ok(fixed.ok, JSON.stringify(fixed.conflicts));
  assert.deepEqual(fixed.zonesById.a, rect(-1,-1,4,4));
  const push = solve(driveEdgeOffset(box,1,.5), [lock(0,4)], { editKind: 'edge_offset', editedIndices: [1,2] });
  assert.deepEqual(push.zonesById.a, rect(.5,0,4,3));
  for (const bad of [
    solve(moved, [lock(0,4),lock(0,5)]),
    solve(driveEdgeLength(box,0,5), [lock(0,4)], { editKind: 'edge_length', editedIndices: [0,1] }),
    solve(moveVertex(box,0,[4,3])), solve(driveEdgeOffset(box,1,-5)),
  ]) {
    assert.equal(bad.ok, false);
    assert.ok(bad.conflicts.length);
    assert.deepEqual(bad.zonesById.a, box);
    assert.equal(bad.movedZoneIds.length, 0);
  }
});

test('equal-length cycle terminates, parallel and collinear work in either direction', () => {
  const base = { a: box, b: rect(10,0,4,3), c: rect(20,0,4,3) };
  const opts = { baseZonesById: base, scaleByZone: {a:1,b:1,c:1} };
  const link = (a,b,kind='equal_length') => ({ id:a+b, active:true, kind, a:ref(a,0), b:ref(b,0) });
  const loop = [link('a','b'), link('b','c'), link('c','a')];
  const same = solve(driveEdgeLength(box,0,5),loop,{...opts,editKind:'edge_length',editedIndices:[0,1]});
  assert.ok(same.ok);
  for (const p of Object.values(same.zonesById)) close(edgeFrame(p,0).length,5);
  const impossible = solve(driveEdgeLength(box,0,5),[...loop,lock(0,4,'b')],{...opts,editKind:'edge_length',editedIndices:[0,1]});
  assert.equal(impossible.ok,false);
  for (const kind of ['parallel','collinear']) for (const id of ['a','b']) {
    const c = link('a','b',kind);
    const edited = moveVertex(base[id],0,[base[id][0][0],.2]);
    const r = solve(edited,[c],{...opts,editedZoneId:id});
    assert.ok(r.ok, JSON.stringify(r.conflicts));
    assert.ok(satisfied(c,r.zonesById,opts.scaleByZone));
    assert.deepEqual(r.zonesById[id],edited);
  }
});

test('one guest revision, reload, one geometry undo and redo include every room, measurement and lock', async () => {
  const store = new Map();
  const storage = { getItem:k=>store.get(k), setItem:(k,v)=>store.set(k,v) };
  const runtime = () => api.createGuestRuntime(bundle,storage);
  const rt = runtime(), { study } = await rt.handle('demo','poc?canvas=true');
  const before = { ...study.changes, canvas: api.startCanvas(rows,{}) };
  const result = cascade(demo);
  const locks = [lock(2,318*.0254,first), ...detectSharedWallDependencies(demo,scales)];
  const after = api.updateCanvas(before, api.editRooms(before.canvas,result.zonesById,locks),
    before.canvas,()=>'.0254',before.assignments,first);
  const history = api.geometryHistory();
  history.record(before,after);
  const payload = { expected_revision:study.revision,changes:after };
  const saved = await rt.handle('demo','poc','PATCH',payload);
  assert.equal(saved.study.revision,study.revision+1);
  const reloaded = (await runtime().handle('demo','poc?canvas=true')).study.changes;
  assert.deepEqual(reloaded.canvas,after.canvas);
  for (const id of [first,second]) assert.equal(reloaded.measurements[id].quantity,after.measurements[id].quantity);
  const undo = history.step(reloaded);
  assert.deepEqual(undo.canvas,before.canvas);
  assert.deepEqual(undo.measurements,before.measurements);
  assert.equal(history.step(undo),null);
  assert.deepEqual(history.step(undo,true).canvas,after.canvas);
  for (const bad of [lock(9,1,first),lock(1,99,second),lock(0,1,'ghost')]) {
    const changes = structuredClone(after);
    changes.canvas.constraints = [bad];
    await assert.rejects(rt.handle('demo','poc','PATCH',{changes,expected_revision:saved.study.revision}));
    assert.deepEqual((await rt.handle('demo','poc')).study.changes,reloaded);
  }
});

test('single-corner locks, inactive links and invalid downstream rings', () => {
  const partial = solve(moveVertex(box,0,[-1,-1]), [{ ...ortho, vertexIndex:0 }]);
  assert.ok(partial.ok);
  assert.ok(satisfied(ortho,partial.zonesById,{a:1}));
  const baseZonesById = {a:box,b:rect(4,0,1,3)};
  const link = {id:'partition',kind:'shared_edge',a:ref('a',1),b:ref('b',3),mode:'coincident',active:true};
  const opts = {baseZonesById,scaleByZone:{a:1,b:1},editKind:'edge_offset',editedIndices:[1,2]};
  const push = driveEdgeOffset(box,1,.5);
  const linked = solve(push,[link],opts);
  assert.deepEqual(linked.zonesById.b,rect(4.5,0,.5,3));
  const independent = solve(push,[{...link,active:false}],{...opts,autoSharedWallCascade:true});
  assert.deepEqual(independent.movedZoneIds,['a']);
  for (const bad of [driveEdgeOffset(box,1,1), driveEdgeOffset(box,1,1.5), moveVertex(box,1,[NaN,3])]) {
    const rejected = solve(bad,[link],opts);
    assert.equal(rejected.ok,false);
    assert.deepEqual(rejected.zonesById,baseZonesById);
  }
});

test('every orthogonal corner of the 4-room demo can drive a cascade without losing a lock', () => {
  const detected = detectSharedWallDependencies(demo,scales);
  for (const [id,ring] of Object.entries(demo)) for (let i=0; i<ring.length-1; i++) {
    const constraints = [{...ortho,zoneId:id}];
    const r = solve(moveVertex(ring,i,api.along(ring[i],[1,1],15)),constraints,{
      baseZonesById:demo,editedZoneId:id,scaleByZone:scales,editedIndices:[i],autoSharedWallCascade:true,detected,
    });
    assert.ok(r.ok,JSON.stringify(r.conflicts));
    for (const c of [...constraints,...detected]) assert.ok(satisfied(c,r.zonesById,scales));
  }
});
