import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const bundle = JSON.parse(await readFile(new URL('../public/data/guest_demo_bundle_v1.json', import.meta.url)));

// Exercise the TSX handlers and the engine without a DOM. Retain hook state
// between explicit renders, leaving browser-only effects to the Chromium suite.
async function mount(entry, mocks = {}, effects) {
  let cursor;
  const slots = [];
  function useRef(initial) {
    const index = cursor++;
    return slots[index] ??= { current: initial };
  }
  const react = {
    ...require('react'), useRef,
    useState(initial) {
      const state = useRef();
      if (!state.ready) {
        state.current = typeof initial === 'function' ? initial() : initial;
        state.ready = true;
      }
      return [state.current, value => {
        state.current = typeof value === 'function' ? value(state.current) : value;
      }];
    },
    useMemo: fn => fn(), useCallback: fn => fn, useLayoutEffect() {}, useEffect(fn, deps) { effects?.push({ fn, deps }); },
    useSyncExternalStore: (_, read) => read(),
  };
  const imports = { react, ...mocks };
  const { outputFiles } = await build({
    stdin: { contents: entry, resolveDir: import.meta.dirname + '/../src' },
    bundle: true, write: false, platform: 'node', format: 'cjs', packages: 'external',
    loader: { '.css': 'empty' }, external: Object.keys(imports),
    define: { 'import.meta.env': '{}' },
  });
  const mod = {};
  Function('module', 'require', outputFiles[0].text)(mod, id => imports[id] ?? require(id));
  return (...args) => { cursor = 0; return mod.exports.render(...args); };
}

function nodes(element) {
  if (Array.isArray(element)) return element.flatMap(nodes);
  return element?.props ? [element, ...nodes(element.props.children)] : [];
}
function text(element) {
  if (Array.isArray(element)) return element.map(text).join('');
  if (element?.props) return text(element.props.children);
  return ['string', 'number'].includes(typeof element) ? String(element) : '';
}
function button(tree, label) {
  const node = nodes(tree).find(el => el.type === 'button' && text(el).includes(label));
  assert.ok(node, 'Missing control: ' + label);
  return node.props;
}

test('Tectonic distinguishes empty severity filters from zero risks and labels global discard', async () => {
  const report = { ready: true, alerts: [], zones: [], totalKnownCny: 0,
    blockingCount: 0, warningCount: 0, complianceBundlePatches: [], veBundlePatches: [] };
  let discarded = 0;
  const engine = { hasDraft: true, discardDraft: () => discarded++, revert: () => assert.fail('geometry undo') };
  const render = await mount("export { default as render } from './tectonic/TectonicWorkspace';", {
    './auroraTectonicBridge': { auditAuroraStudy: () => report },
    './TectonicLoopPreview': {}, '@/DetailDiagram': {},
  });
  const view = () => render({ engine });
  assert.match(text(view()), /全部通过建构核验/);
  button(view(), '撤销全部未保存修改').onClick();
  assert.equal(discarded, 1);
  for (const [severity, filter] of [['WARNING', '阻断 0'], ['BLOCKING', '警告 0']]) {
    report.alerts = [1, 2].map(id => ({ id, title: '待核风险', severity, zoneId: null, patches: [] }));
    report.warningCount = severity === 'WARNING' ? 2 : 0;
    report.blockingCount = severity === 'BLOCKING' ? 2 : 0;
    button(view(), filter).onClick();
    const empty = view();
    assert.match(text(empty), /当前筛选条件下无匹配项（其余级别仍有 2 项风险）/);
    assert.doesNotMatch(text(empty), /全部通过|无冲突/);
    button(empty, '查看全部风险').onClick();
    assert.match(text(view()), /待核风险/);
  }
});

test('probe chips lock before the next render and release after success and failure', async () => {
  const calls = [];
  let resolve, reject;
  const render = await mount("export { InspectabilityDrawer as render } from './editions/edition-b/InspectabilityDrawer';", {
    '../ragClient': { searchEvidence: (_, query) => {
      calls.push(query);
      return new Promise((ok, fail) => { resolve = ok; reject = fail; });
    } },
    '../telemetry': { trackFunnelEvent() {} },
  });
  const engine = { regionOptions: [], spatial: bundle.studyResult.spatial };
  const view = () => render({ engine, open: true });
  button(view(), '原文与 RAG').onClick();
  const idle = view();
  const first = button(idle, 'Marazzi');
  const second = button(idle, '东鹏');
  first.onClick();
  second.onClick();
  const busy = view();
  assert.deepEqual(calls, [first.children]);
  assert.equal(button(busy, '东鹏').disabled, true);
  assert.equal(nodes(busy).find(n => n.type === 'input').props.value, first.children);
  resolve({ candidates: [] });
  await Promise.resolve();
  assert.equal(button(view(), '东鹏').disabled, false);
  button(view(), '东鹏').onClick();
  reject(new Error('probe failed'));
  await Promise.resolve();
  assert.match(text(view()), /probe failed/);
  assert.equal(button(view(), 'Marazzi').disabled, false);
  assert.deepEqual(calls, [first.children, second.children]);
});

async function mountEngine(transform = result => result) {
  const render = await mount(`
    import { useAuroraEngine } from './editions/useAuroraEngine';
    import { formatAreaDisplay } from './nova/novaShared';
    import { activateGuestMode, createGuestRuntime } from './editions/guestProvider';
    import { registerGuestFallback } from './api';
    let guest;
    export function render(bundle, transform) {
      if (!guest) {
        activateGuestMode('test');
        guest = createGuestRuntime(bundle);
        registerGuestFallback({ isActive: () => true, handle: async (ws, path, method, body) =>
          transform(await guest.handle(ws, path, method, body), path, method) });
      }
      const engine = useAuroraEngine(true);
      return { ...engine, syncArea: () => engine.setArea(formatAreaDisplay(engine.draft?.measurements[engine.selectedId]?.quantity)) };
    }
  `, { './telemetry': { trackFunnelEvent() {} } });
  const view = () => render(bundle, transform);
  await view().load();
  view().syncArea();
  assert.equal(view().error, '');
  return view;
}

test('manual pins survive material updates, apply-and-compare, and same-study reloads', async () => {
  const view = await mountEngine();
  const [removed, kept] = view().pinned;
  const added = bundle.catalogBySurface.floor[0];
  view().togglePin(removed);
  assert.equal(await view().commitMaterials([added]), true);
  view().togglePin(added.id);
  const expected = [kept, added.id];
  assert.deepEqual(view().pinned, expected);
  assert.equal(await view().commitMaterials([bundle.catalogBySurface.wall[0]], { apply: true, compare: true }), true);
  assert.deepEqual(view().pinned, expected);
  await view().load();
  view().setRightTab('floor');
  assert.deepEqual(view().pinned, expected);
  assert.deepEqual(view().compareCandidates.slice(1).map(c => c.id), expected);
  const next = structuredClone(bundle.studyResult);
  next.study.id = 'other-study';
  next.study.compare_ids = [removed];
  view().openCreatedStudy(next, 'local');
  assert.deepEqual(view().pinned, [removed]);
});

test('an unbound success response cannot advance the visible revision or report application', async () => {
  for (const surface of ['floor', 'wall', 'ceiling']) {
    const view = await mountEngine((result, path) => {
      if (path.endsWith('/materials')) result.study.changes = structuredClone(bundle.studyResult.study.changes);
      return result;
    });
    const before = view().saved.study.revision;
    assert.equal(await view().commitMaterials([bundle.catalogBySurface[surface][0]], { apply: true }), false);
    assert.equal(view().saved.study.revision, before);
    assert.match(view().error, /材料不一致/);
    assert.doesNotMatch(view().notice, /已应用/);
  }
});

test('Guest refuses the picker, drops, extraction and both study downloads without blocking frozen reports', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Guest hit the network'));
  const view = await mountEngine();
  const engine = view();
  assert.equal(engine.canExport, false);
  assert.equal(engine.canFreezeReport, true);
  await engine.exportCadDxf();
  assert.match(view().notice, /DXF\/CSV/);
  await engine.exportCsv();
  assert.match(view().notice, /DXF\/CSV/);
  assert.match((await engine.previewContours()).error, /提取底图轮廓/);
  assert.equal(await engine.extractContours(), false);
  const plan = await mount("export { DatumPlan as render } from './editions/edition-b/DatumPlan';", {
    '../EditionSharedViews': {}, './Specimen': {}, '@/DetailDiagram': {},
  });
  const tree = plan({ engine });
  const picker = button(tree, '导入底图');
  assert.equal(picker['aria-disabled'], true);
  assert.equal(nodes(tree).find(n => n.props.id === 'dt-floorplan-file').props.disabled, true);
  picker.onClick();
  assert.match(view().notice, /导入本机 DXF\/PDF\/底图需连接本地 FastAPI 服务/);
  engine.setNotice('');
  const sheet = nodes(tree).find(n => n.props.className === 'dt-sheet');
  let prevented = false;
  sheet.props.onDrop({ preventDefault() { prevented = true; }, dataTransfer: { files: [{ name: 'draft.dxf' }] } });
  assert.equal(prevented, true);
  assert.equal(view().notice, picker.title);
  const contours = await mount("export { CadContours as render } from './editions/edition-b/CadContours';");
  const toolbar = contours({ engine: { ...engine, floorplan: { format: 'dxf' } } });
  assert.equal(button(toolbar, '提取轮廓').disabled, true);
  assert.equal(fetch.mock.callCount(), 0);
});

test('Guest library keeps intake closed on click and on image, PDF and bulk drops', async () => {
  const view = await mountEngine();
  const library = await mount("export { LiveDiscoverView as render } from './editions/EditionSharedViews';", {
    './useDiscoveryJob': { useDiscoveryJob: () => ({}) }, './PdfCatalogReview': {},
  });
  const render = () => library({ engine: view(), variant: 'b' });
  const control = button(render(), '导入');
  assert.equal(control['aria-disabled'], true);
  control.onClick();
  assert.match(text(render()), /批量导入材料需连接本地 FastAPI/);
  for (const [name, type] of [['sample.jpg', 'image/jpeg'], ['book.pdf', 'application/pdf'], ['items.csv', 'text/csv']]) {
    let prevented = false;
    render().props.onDrop({ preventDefault() { prevented = true; }, dataTransfer: { files: [{ name, type }] } });
    assert.equal(prevented, true);
    assert.equal(nodes(render()).some(n => n.props.type === 'file'), false);
    assert.equal(button(render(), '导入')['aria-expanded'], false);
  }
});

test('library apply and compare adoption wait for a verified binding and keep the unsaved budget', async () => {
  const view = await mountEngine();
  const [candidate] = view().compareCandidates.slice(1);
  const zone = view().selectedId;
  view().setBudget('66001.25');
  view().confirmBudget();
  assert.equal(view().hasDraft, true);
  const card = bundle.catalogBySurface.floor[0];
  assert.equal(await view().commitMaterials([card], { apply: true, compare: true }), true);
  assert.equal(view().tab, 'compare');
  assert.equal(view().saved.study.changes.budget, '66001.25');
  assert.equal(view().compareCurrent.id, card.id);
  assert.equal(await view().applyCard(candidate, true), true);
  assert.equal(view().saved.study.changes.assignments[zone], candidate.id);
  assert.equal(view().compareCurrent.id, candidate.id);
  assert.match(view().notice, /已应用/);
});

test('Local plan accepts file drops and allows contour preview', async () => {
  const view = await mountEngine();
  const picks = [];
  const engine = { ...view(), capabilities: { floorplanImport: true, cadContourExtraction: true },
    floorplan: { format: 'dxf', warnings: [] }, moveFloorplan: file => picks.push(file) };
  const plan = await mount("export { DatumPlan as render } from './editions/edition-b/DatumPlan';", {
    '../EditionSharedViews': {}, './Specimen': {}, '@/DetailDiagram': {},
  });
  const tree = plan({ engine });
  assert.equal(button(tree, '导入底图')['aria-disabled'], false);
  const sheet = nodes(tree).find(n => n.props.className === 'dt-sheet');
  const file = { name: 'plan.dxf' };
  sheet.props.onDrop({ preventDefault() {}, dataTransfer: { files: [file] } });
  assert.deepEqual(picks, [file]);
  const contours = await mount("export { CadContours as render } from './editions/edition-b/CadContours';");
  assert.equal(button(contours({ engine }), '提取轮廓').disabled, false);
});

async function localEngine(t) {
  const render = await mount("export { useAuroraEngine as render } from './editions/useAuroraEngine';",
    { './telemetry': { trackFunnelEvent() {} } });
  const view = () => render(true);
  const data = structuredClone(bundle.studyResult);
  data.study.id = 'study-A';
  data.study.floorplan = null;
  data.study.changes.canvas = { zones: [], calibration: null, constraints: [] };
  const calls = [];
  const backend = { data, upload: () => Response.json(data) };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push([url, init.method]);
    if (url.startsWith('/api/state?')) return Response.json(bundle.state);
    if (url.startsWith('/api/poc/studies?')) return Response.json([]);
    if (url.includes('/drawing?')) return backend.upload(init.signal);
    return Response.json(backend.data);
  });
  await view().load({ kind: 'confirmed', workspace: 'local', studyId: data.study.id });
  assert.equal(view().error, '');
  assert.equal(view().hasDraft, false);
  return { view, backend, calls };
}

test('a mismatched switch never retargets the next floorplan write', async t => {
  const { view, backend, calls } = await localEngine(t);
  const pending = view().switchStudy('confirmed:local:study-B');
  assert.equal(view().loading, true);
  assert.equal(view().target.studyId, 'study-A');
  await pending;
  assert.match(view().error, /切换研究失败/);
  assert.equal(view().target.studyId, view().saved.study.id);
  assert.equal(view().target.studyId, 'study-A');
  await view().moveFloorplan(new File(['img'], 'a.png'));
  assert.deepEqual(calls.filter(([, method]) => method === 'POST'),
    [['/api/poc/studies/study-A/drawing?workspace=local', 'POST']]);
  backend.data.study.id = 'study-B';
  await view().switchStudy('confirmed:local:study-B');
  assert.equal(view().target.studyId, 'study-B');
  assert.equal(view().saved.study.id, 'study-B');
});

test('lost upload response reconciles only a newer floorplan and leaves unchanged revisions retryable', async t => {
  const { view, backend } = await localEngine(t);
  const file = new File(['img'], 'a.webp');
  backend.upload = () => { throw new TypeError('Failed to fetch'); };
  const failed = view().moveFloorplan(file);
  assert.match(view().notice, /正在导入并解析底图/);
  await failed;
  assert.equal(view().busy, false);
  assert.match(view().error, /连接失败/);
  assert.equal(view().canImportFloorplan(), true);
  assert.equal(view().floorplan, null);
  backend.data.study.revision++;
  backend.data.study.floorplan = { id: 'persisted', filename: 'a.webp', format: 'webp', warnings: [] };
  backend.upload = () => Response.json({ detail: 'conflict' }, { status: 409 });
  await view().moveFloorplan(file);
  assert.equal(view().floorplan.id, 'persisted');
  assert.match(view().notice, /底图已在后台保存并已同步/);
  assert.equal(view().error, '');
});

test('a dirty budget blocks the picker and drop, and a new study resets the view', async t => {
  const { view, backend, calls } = await localEngine(t);
  view().setBudget('654321');
  assert.equal(view().canImportFloorplan(), false);
  await view().moveFloorplan(new File(['img'], 'a.png'));
  assert.match(view().notice, /保存或撤销/);
  assert.equal(calls.some(([, method]) => method === 'POST'), false);
  view().setCanvasView('split');
  view().openCreatedStudy(backend.data, 'local');
  assert.equal(view().canvasView, '2d');
});

test('the upload deadline is 45 seconds and a timed-out write can still reconcile', async t => {
  const { view, backend } = await localEngine(t);
  const original = globalThis.setTimeout;
  const timers = t.mock.method(globalThis, 'setTimeout', (fn, ms) => original(fn, ms === 45_000 ? 1 : ms));
  backend.upload = signal => new Promise((_, reject) => {
    backend.data.study.revision++;
    backend.data.study.floorplan = { id: 'late', filename: 'late.png', format: 'png', warnings: [] };
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  await view().moveFloorplan(new File(['img'], 'late.png'));
  assert.equal(timers.mock.calls[0].arguments[1], 45_000);
  assert.equal(view().floorplan.id, 'late');
  assert.match(view().notice, /底图已在后台保存并已同步/);
  assert.equal(view().busy, false);
});


const planFile = {
  id: 'test-plan', format: 'dxf', filename: 'plan.dxf', warnings: [], extracted_contour_count: 2,
  bounds: { page: 1, width: 100, height: 100, x_min: 0, y_min: 0, coordinate_system: 'source_xy_y_up' },
};

test('fixed study suppresses both Workbench entry points, including empty import and broken document links', async () => {
  const effects = [];
  const render = await mount("export { default as render } from './DrawingSurface';", {}, effects);
  const props = {
    ctx: { state: { drawings: [] }, navigate: () => assert.fail('Workbench navigation') },
    board: { zones: [], finishes: [] }, selected: [], fixedStudy: true, adoptionDisabled: true,
    authoring: { floorplan: planFile, preview: '/test-image', editableGeometry: true,
      primary: { empty: true }, disabled: false },
  };
  const view = () => render(props);
  const legacy = /尚未分配区域|选择边界|定义边界|先保存草稿|校准 \/ 描区/;
  for (const [fixedStudy, adoptionDisabled] of [[true, true], [true, false], [false, true]]) {
    const tree = render({ ...props, fixedStudy, adoptionDisabled });
    assert.doesNotMatch(text(tree), legacy);
    assert.ok(!nodes(tree).some(n => n.type === 'a' || n.props['aria-label'] === '选择候选边界'));
  }
  assert.doesNotMatch(text(render({ ...props, authoring: undefined })), /去项目导入/);
  effects.length = 0;
  assert.equal(button(view(), '手绘分区').disabled, true);
  // Run the drawing load effect only. The SVG load event enables authoring.
  effects.find(effect => effect.deps?.includes(planFile.id)).fn();
  nodes(view()).find(n => n.type === 'image').props.onLoad();
  for (const [label, prompt] of [['校准比例', '选点 A'], ['手绘分区', '点击顶点']]) {
    const action = button(view(), label);
    assert.equal(action.disabled, false);
    action.onClick();
    assert.ok(text(view()).includes(prompt));
    assert.ok(!nodes(view()).some(n => n.props.className === 'ds-plan-actions'));
    button(view(), '取消').onClick();
  }
  props.authoring.primary.empty = false;
  props.baseScaleFactor = .001;
  assert.match(text(view()), /已校准.*新增分区/);
});

test('primary CAD and drawer share one dialog, and both zero-result exits request the right tool', async () => {
  const engine = { ...(await mountEngine())(), capabilities: { cadContourExtraction: true, floorplanImport: true },
    floorplan: planFile, source: { zones: [] }, canvasView: '3d', setCanvasView: mode => { engine.canvasView = mode; },
    previewContours: async () => ({ data: { contours: [], layers: [], report: { excludedReview: 5 } } }) };
  const plan = await mount("export { DatumPlan as render } from './editions/edition-b/DatumPlan';", {
    '../EditionSharedViews': { LiveCanvasStage: 'stage' }, './Specimen': {}, '@/DetailDiagram': {},
  });
  const view = () => plan({ engine });
  const drafting = () => nodes(view()).find(n => n.type === 'stage').props.drafting;
  const primary = drafting().contours;
  const trigger = await mount("export { CadContours as render } from './editions/edition-b/CadContours';");
  button(trigger(primary.props), '提取 CAD 轮廓 (2)').onClick();
  for (const [label, tool] of [['关闭并校准比例', 'calibrate'], ['关闭并手绘分区', 'draw']]) {
    const dialogs = () => nodes(view()).filter(n => n.props.start && n.props.onClose);
    assert.equal(dialogs().length, 1);
    const effects = [];
    const modal = await mount("export { CadContourDialog as render } from './editions/edition-b/CadContours';", {}, effects);
    const modalView = () => modal(dialogs()[0].props);
    modalView();
    effects[0].fn();
    await new Promise(resolve => setImmediate(resolve));
    assert.match(text(modalView()), /嵌套边界/);
    button(modalView(), label).onClick();
    assert.equal(dialogs().length, 0);
    assert.equal(engine.canvasView, '2d');
    assert.equal(drafting().tool, tool);
    drafting().consume();
    assert.equal(drafting().tool, null);
    if (tool === 'calibrate') {
      button(view(), '画布工具').onClick();
      const secondary = nodes(view()).find(n => n.props.onOpen && n.props.engine);
      button(trigger(secondary.props), '提取轮廓').onClick();
    }
  }
});

test('empty split and 3D axons launch drawing or calibration for the current room', async () => {
  const render = await mount(`
    import { LiveCanvasStage } from './editions/EditionSharedViews';
    export function render(engine, start) {
      const stage = LiveCanvasStage({ engine, variant: 'b', theme: 'dark', drafting: { start } });
      const axon = stage.props.children[1];
      return axon.type(axon.props);
    }
  `);
  const engine = { ...(await mountEngine())(), floorplan: planFile, baseScaleFactor: null,
    pointsByZone: {}, draft: { canvas: { zones: [] } } };
  for (const canvasView of ['split', '3d']) {
    for (const [zone, label, expected] of [[null, '去平面新增分区', 'draw'],
      [{ points: [[0,0], [2,0], [2,2], [0,0]] }, '去平面校准比例', 'calibrate']]) {
      let tool;
      const action = button(render({ ...engine, canvasView, zone }, value => { tool = value; }), label);
      assert.equal(action.disabled, false);
      action.onClick();
      assert.equal(tool, expected);
    }
  }
});

test('truncated previews require selection and applying a DXF scale requires confirmation', async () => {
  for (const confirm of [false, true]) {
    const effects = [];
    const modal = await mount("export { CadContourDialog as render } from './editions/edition-b/CadContours';", {}, effects);
    const data = { contours: [{ id: 'room', name: 'Office', points: [[0,0],[1,0],[1,1],[0,0]], areaRaw: 0.5 }],
      layers: [], bounds: planFile.bounds, report: { scaleProvenance: 'declared', suggestedScaleFactor: '0.001',
        scaleConfirmed: false, truncation: { rooms: 3 } } };
    let sent;
    const engine = { floorplan: planFile, previewContours: async () => ({ data }),
      extractContours: async opts => { sent = opts; return true; } };
    const view = () => modal({ engine, onClose() {} });
    view();
    effects[0].fn();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(button(view(), '采纳所选 0 个房间').disabled, true);
    button(view(), '全选').onClick();
    const scale = nodes(view()).find(n => n.type === 'label' && text(n).includes('确认每图纸单位'));
    const checkbox = nodes(scale).find(n => n.type === 'input');
    assert.equal(checkbox.props.checked, false);
    if (confirm) checkbox.props.onChange({ target: { checked: true } });
    button(view(), '采纳所选 1 个房间').onClick();
    assert.equal(sent.apply_unit_scale, confirm);
  }
});
