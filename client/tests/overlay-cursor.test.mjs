import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: [import.meta.dirname + '/../src/editions/overlayGuard.ts'], write: false, format: 'esm', platform: 'node',
});
const { hasOpenOverlay } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

test('unlabelled open native dialogs and ARIA-only overlays both block shortcuts', () => {
  for (const selector of ['dialog[open]', '[role="dialog"]', 'dialog', '']) {
    const doc = { querySelector: query => query.split(', ').includes(selector) ? {} : null };
    assert.equal(hasOpenOverlay(doc), selector.includes('['));
  }
});

const read = file => readFile(new URL('../src/editions/' + file, import.meta.url), 'utf8');

test('suppression excludes the native top layer, including keyboard-opened dialogs', async () => {
  const css = await read('editions.css');
  assert.ok(css.includes('.ea-has-vector-cursor:not(:has(dialog[open])) *'));
  assert.ok(css.includes('.ea-has-vector-cursor:has(dialog[open]) .ea-vector-cursor'));
  assert.ok(css.includes('dialog[open]::backdrop'));
  assert.ok(!css.includes('.ea-has-vector-cursor * {'));
  assert.ok((await read('PdfCatalogReview.tsx')).includes('<dialog role="dialog"'));
});

test('cursor hides without mouse motion, stays hidden on close and resumes only on a valid move', async () => {
  let effect, observer, suspended = false;
  const listeners = new Map();
  const bind = (name, listener) => listeners.set(name, listener);
  const unbind = name => listeners.delete(name);
  const doc = { body: {}, querySelector: () => suspended, addEventListener: bind, removeEventListener: unbind };
  const win = { innerWidth: 800, innerHeight: 600, addEventListener: bind, removeEventListener: unbind };
  const classes = new Set();
  const root = { classList: { add: k => classes.add(k), remove: k => classes.delete(k) },
    addEventListener: bind, removeEventListener: unbind };
  const layer = { dataset: {}, style: {} };
  class Element { closest() { return null; } }
  class MutationObserver {
    constructor(callback) { observer = callback; }
    observe(target, options) {
      assert.equal(target, doc.body);
      assert.deepEqual(options, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] });
    }
    disconnect() { observer = null; }
  }
  const { outputFiles } = await build({
    entryPoints: [import.meta.dirname + '/../src/editions/AuroraCursor.tsx'],
    write: false, format: 'cjs', platform: 'node', jsx: 'automatic',
  });
  const mod = {};
  const hooks = { useEffect: fn => { effect = fn; }, useRef: () => ({ current: layer }), jsx: () => null, jsxs: () => null };
  Function('module', 'require', 'window', 'document', 'MutationObserver', 'Element', 'matchMedia',
    'cancelAnimationFrame', outputFiles[0].text)(mod, () => hooks, win, doc, MutationObserver, Element,
    query => ({ matches: query.includes('fine'), addEventListener() {}, removeEventListener() {} }), () => {});
  mod.exports.default({ rootRef: { current: root } });
  const cleanup = effect();
  const event = { pointerType: 'mouse', target: new Element(), clientX: 17, clientY: 19, button: 0 };
  const move = () => listeners.get('pointermove')(event);
  move();
  assert.ok(classes.has('ea-has-vector-cursor'));
  suspended = true;
  observer();
  assert.equal(classes.size, 0);
  move();
  listeners.get('pointerdown')(event);
  assert.equal(layer.dataset.visible, undefined);
  suspended = false;
  listeners.get('close')();
  assert.equal(classes.size, 0);
  move();
  assert.equal(layer.dataset.visible, 'true');
  listeners.get('visibilitychange')();
  assert.equal(classes.size, 0);
  cleanup();
  assert.equal(observer, null);
});
