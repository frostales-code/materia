import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

async function load(name) {
  const source = await readFile(new URL('../src/editions/' + name + '.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const exports = {};
  Function('exports', outputText)(exports);
  return exports;
}
const { quickProject, fromWorkbench } = await load('projectCreation');
const { pollJob, latestJob, remainingSeconds, jobLabel } = await load('discoveryJobs');

test('blank and frozen projects preserve omitted fields, revisions and explicit unknown quotes', () => {
  assert.deepEqual(quickProject('  材研  ', ' ', ''), { name: '材研' });
  assert.throws(() => quickProject(' ', '上海', ''));
  assert.throws(() => quickProject('测试', '', '2026-02-30'));
  const board = { id: 'board', revision: 3, zones: [{ id: 'room', surface_type: 'floor', unit: 'm2', quantity: '4', drawing_id: 'plan', region_id: 'r' }],
    materials: [{ id: 'mat', revision: 2, uses: ['floor'], unit: 'm2' }], quotes: [{ id: 'q', revision: 4, material_id: 'mat', material_revision: 2 }] };
  const make = (quote, zones = ['room']) => fromWorkbench('项目', board, zones, 'mat', quote);
  assert.deepEqual(make('').baseline.room, { material_id: 'mat', material_revision: 2, quote_id: null, quote_revision: null });
  assert.equal(make('q').baseline.room.quote_revision, 4);
  assert.equal(make('q').expected_workbench_revision, 3);
  assert.throws(() => make('wrong'));
  assert.throws(() => make('', []));
  assert.throws(() => make('', ['room', 'room']));
});

test('reconnected polling backs off, retains local results, publishes terminal state and stops', async () => {
  const running = { job_id: 'j', status: 'running', localItems: ['local'], items: ['local'] };
  const partial = { ...running, status: 'partial', reason: 'brand_ok_price_timeout', items: ['brand', 'local'] };
  const ctrl = new AbortController(), waits = [], updates = [], errors = [];
  let calls = 0;
  const get = async () => { if (++calls === 1) throw new Error('offline'); return partial; };
  await pollJob(latestJob([running]), ctrl.signal, get, j => updates.push(j), async ms => waits.push(ms), e => errors.push(e));
  assert.equal(calls, 2);
  assert.ok(waits[1] > waits[0]);
  assert.match(errors[0], /重连/);
  assert.deepEqual(updates, [partial]);
  await pollJob(latestJob([partial, running]), ctrl.signal, get, () => assert.fail(), async () => assert.fail(), () => assert.fail());
  assert.equal(calls, 2);
  assert.equal(latestJob([]), null);
});

test('unmount cancels pending reads and ignores a late response', async () => {
  for (const cancelAt of ['delay', 'fetch']) {
    const controller = new AbortController();
    await pollJob({ status: 'running' }, controller.signal, async () => {
      assert.equal(cancelAt, 'fetch'); controller.abort(); return { status: 'completed' };
    }, () => assert.fail(), async () => { if (cancelAt === 'delay') controller.abort(); }, () => assert.fail());
  }
});

test('explanations distinguish failures, partials, phases, and the server deadline', () => {
  for (const [reason, words] of Object.entries({ no_provider_key: /密钥/, rate_limited: /限流/, provider_error: /联网服务/,
    brand_ok_price_timeout: /品牌候选已保留/, deadline_exceeded: /总时限/, interrupted: /中断/ }))
    assert.match(jobLabel({ reason }), words);
  assert.match(jobLabel({ status: 'running', stage: 'price' }), /价格/);
  assert.equal(remainingSeconds({ deadlineAt: '2026-12-03T00:00:01Z' }, Date.parse('2026-12-03T00:00:00.200Z')), 1);
  assert.equal(remainingSeconds({ deadlineAt: '2026-12-03T00:00:01Z' }, Date.parse('2026-12-03T00:00:02Z')), 0);
});
