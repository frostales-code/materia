import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';

async function loadTelemetryModule() {
  const fileUrl = new URL('../src/editions/telemetry.ts', import.meta.url);
  const src = await fs.readFile(fileUrl, 'utf8');
  const compiled = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  return import(`data:text/javascript;base64,${Buffer.from(compiled, 'utf8').toString('base64')}`);
}

const mod = await loadTelemetryModule();

test('PostHog B2B funnel enforces strict property allowlist, enum validation, and redacts PII/paths/phones/prices', () => {
  const clean = mod.sanitizeTelemetryProperties('material_selected', {
    mode: 'guest_static',
    surface: 'floor',
    priceTier: 'formal',
    sourceKind: 'C:\\Users\\Frost\\secret.csv',
    action: '¥148.00/m² quote',
    count: 2,
    // Disallowed sensitive keys must be dropped completely
    rawQuery: 'DP-ZS-6012W 东鹏 148元 内部报价',
    unitPrice: 148,
    supplierEmail: 'sales@vendor.cn',
  });

  assert.deepEqual(clean, {
    mode: 'guest_static',
    surface: 'floor',
    priceTier: 'formal',
    sourceKind: '[REDACTED]',
    action: '[REDACTED]',
    count: 2,
  });
  assert.equal('rawQuery' in clean, false);
  assert.equal('unitPrice' in clean, false);
  assert.equal('supplierEmail' in clean, false);

  // Free-form text, phone numbers, and Linux paths in allowlisted string fields must all redact
  const freeText = mod.sanitizeTelemetryProperties('material_selected', {
    mode: 'local_api',
    surface: '13812345678',
    priceTier: 'free-form custom tier note',
    sourceKind: '/home/designer/private_quotes.csv',
    action: '021-55551234',
  });
  assert.deepEqual(freeText, {
    mode: 'local_api',
    surface: '[REDACTED]',
    priceTier: '[REDACTED]',
    sourceKind: '[REDACTED]',
    action: '[REDACTED]',
  });

  // Valid allowlisted enums pass through untouched (including real producer values wall_library, intake, study_frozen, discover)
  const validCompare = mod.sanitizeTelemetryProperties('comparison_completed', {
    mode: 'guest_static',
    surface: 'wall',
    pickCount: 3,
    channel: 'rag_probe',
    abstained: true,
    abstentionReason: 'NO_RELEVANT_EVIDENCE',
  });
  assert.deepEqual(validCompare, {
    mode: 'guest_static',
    surface: 'wall',
    pickCount: 3,
    channel: 'rag_probe',
    abstained: true,
    abstentionReason: 'NO_RELEVANT_EVIDENCE',
  });

  const validProducers = mod.sanitizeTelemetryProperties('material_selected', {
    mode: 'local_api',
    surface: 'wall',
    priceTier: 'inquiry',
    sourceKind: 'wall_library',
    action: 'pool',
    count: 1,
  });
  assert.equal(validProducers.sourceKind, 'wall_library');
  assert.equal(mod.sanitizeTelemetryProperties('material_selected', { sourceKind: 'intake' }).sourceKind, 'intake');
  assert.equal(mod.sanitizeTelemetryProperties('material_selected', { sourceKind: 'study_frozen' }).sourceKind, 'study_frozen');
  assert.equal(mod.sanitizeTelemetryProperties('evidence_opened', { tab: 'discover' }).tab, 'discover');

  // Numeric phone numbers & quote prices passed into string enum keys or count keys must be redacted/nulled
  const numericAbuse = mod.sanitizeTelemetryProperties('material_selected', {
    mode: 'guest_static',
    surface: 13812345678,
    action: 148.5,
    sourceKind: 999999,
    count: 13812345678,
  });
  assert.deepEqual(numericAbuse, {
    mode: 'guest_static',
    surface: '[REDACTED]',
    action: '[REDACTED]',
    sourceKind: '[REDACTED]',
    count: null,
  });
});

test('PostHog source accesses import.meta.env.VITE_POSTHOG_* statically for Vite build-time replacement', async () => {
  const fileUrl = new URL('../src/editions/telemetry.ts', import.meta.url);
  const src = await fs.readFile(fileUrl, 'utf8');
  assert.match(src, /import\.meta\.env\.VITE_POSTHOG_KEY/);
  assert.match(src, /import\.meta\.env\.VITE_POSTHOG_HOST/);
});

test('PostHog client stays 100% air-gapped with zero network calls when apiKey is unset', () => {
  let fetchCalls = 0;
  const client = mod.createTelemetryClient({
    apiKey: '',
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response('ok', { status: 200 });
    },
  });

  assert.equal(client.isConfigured(), false);
  const r1 = client.track('demo_opened', { edition: 'b', mode: 'guest_static', viewportClass: 'desktop' });
  const r1Dup = client.track('demo_opened', { edition: 'b', mode: 'guest_static', viewportClass: 'desktop' });
  const r2 = client.track('study_ready', { mode: 'guest_static', zoneCount: 4, poolCount: 4, realSkuCount: 42 });
  const r3 = client.track('material_selected', { mode: 'guest_static', surface: 'floor', priceTier: 'formal', count: 1 });
  const r4 = client.track('comparison_completed', { mode: 'guest_static', surface: 'floor', pickCount: 3, channel: 'compare_board' });
  const r5 = client.track('evidence_opened', { mode: 'guest_static', tab: 'compare', hasFrozenReport: true });
  const r6 = client.track('report_exported', { mode: 'guest_static', format: 'frozen_snapshot', isStale: false, candidateCount: 3 });

  assert.ok(r1);
  assert.equal(r1Dup, null); // session-once deduplication
  assert.ok(r2 && r3 && r4 && r5 && r6);
  assert.equal(client.getEvents().length, 6);
  assert.equal(fetchCalls, 0);
});

test('PostHog client sends sanitized anonymous capture payload when apiKey is configured and respects opt-out', async () => {
  const sent = [];
  const client = mod.createTelemetryClient({
    apiKey: 'phc_test_demo_key',
    host: 'https://eu.i.posthog.com/',
    fetchImpl: async (endpoint, init) => {
      sent.push({ endpoint, body: JSON.parse(String(init?.body || '{}')) });
      return new Response('{"status":1}', { status: 200 });
    },
  });

  assert.equal(client.isConfigured(), true);
  client.track('report_exported', {
    mode: 'guest_static',
    format: 'frozen_html',
    isStale: true,
    candidateCount: 2,
    rawNotes: 'private supplier quote',
  });

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].endpoint, 'https://eu.i.posthog.com/capture/');
  assert.equal(sent[0].body.api_key, 'phc_test_demo_key');
  assert.equal(sent[0].body.event, 'report_exported');
  assert.equal(sent[0].body.properties.$process_person_profile, false);
  assert.equal(sent[0].body.properties.format, 'frozen_html');
  assert.equal('rawNotes' in sent[0].body.properties, false);

  // Disabled client emits nothing
  const disabled = mod.createTelemetryClient({ apiKey: 'phc_test', enabled: false });
  assert.equal(disabled.track('demo_opened', { edition: 'b' }), null);
});

test('Opt-out skips sessionStorage entirely and host window.posthog is bypassed for anonymous /capture/', async () => {
  const prevWindow = globalThis.window;
  let sessionStorageTouched = 0;
  let hostPosthogCalls = 0;
  let optOutValue = '1';

  const mockWindow = {
    localStorage: {
      getItem: (k) => (k === 'materia_telemetry_opt_out' ? optOutValue : null),
    },
    sessionStorage: {
      getItem: () => {
        sessionStorageTouched += 1;
        return null;
      },
      setItem: () => {
        sessionStorageTouched += 1;
      },
    },
    posthog: {
      capture: () => {
        hostPosthogCalls += 1;
      },
    },
  };

  try {
    globalThis.window = mockWindow;

    // 1. With opt-out active, creating client & tracking must NOT touch sessionStorage or send fetch
    let fetchCalls = 0;
    const optedOutClient = mod.createTelemetryClient({
      apiKey: 'phc_optout_probe_key_1234567890',
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response('{"status":1}', { status: 200 });
      },
    });
    assert.equal(optedOutClient.track('demo_opened', { edition: 'b', mode: 'guest_static' }), null);
    assert.equal(sessionStorageTouched, 0);
    assert.equal(fetchCalls, 0);
    assert.equal(hostPosthogCalls, 0);

    // 2. When not opted out, host window.posthog must still be bypassed in favor of anonymous /capture/
    optOutValue = '0';
    const sent = [];
    const activeClient = mod.createTelemetryClient({
      apiKey: 'phc_active_probe_key_1234567890',
      host: 'https://us.i.posthog.com',
      fetchImpl: async (endpoint, init) => {
        sent.push({ endpoint, body: JSON.parse(String(init?.body || '{}')) });
        return new Response('{"status":1}', { status: 200 });
      },
    });
    assert.ok(activeClient.track('evidence_opened', { mode: 'guest_static', tab: 'citations', hasFrozenReport: false }));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(hostPosthogCalls, 0);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].endpoint, 'https://us.i.posthog.com/capture/');
    assert.equal(sent[0].body.properties.$process_person_profile, false);
    assert.ok(sessionStorageTouched > 0);
  } finally {
    if (prevWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = prevWindow;
    }
  }
});
