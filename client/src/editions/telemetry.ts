/// <reference types="vite/client" />
/**
 * Privacy-first PostHog B2B Trial Funnel Telemetry (M5 / MIC-234).
 *
 * Canonical 6-step funnel:
 *   demo_opened -> study_ready -> material_selected -> comparison_completed -> evidence_opened -> report_exported
 *
 * Hard privacy / DLP invariants:
 * - Zero network calls when VITE_POSTHOG_KEY is unset (offline & local dev stay 100% air-gapped).
 * - Respects navigator.doNotTrack === '1' and localStorage 'materia_telemetry_opt_out' === '1'
 *   BEFORE touching sessionStorage or generating any session ID.
 * - Strict property allowlist AND strict string value enumerations: NEVER transmits free-text user
 *   queries, supplier quote prices, local file paths, emails, phone numbers, or private notes.
 * - Always uses anonymous `/capture/` transport with `$process_person_profile: false`.
 */

export type FunnelEventName =
  | 'demo_opened'
  | 'study_ready'
  | 'material_selected'
  | 'comparison_completed'
  | 'evidence_opened'
  | 'report_exported';

export type RuntimeTelemetryMode = 'guest_static' | 'local_api';

export interface TelemetryRecord {
  event: FunnelEventName;
  timestamp: string;
  distinctId: string;
  properties: Record<string, string | number | boolean | null>;
}

export interface TelemetryConfig {
  apiKey?: string;
  host?: string;
  fetchImpl?: typeof fetch;
  enabled?: boolean;
}

const ALLOWED_KEYS_BY_EVENT: Record<FunnelEventName, ReadonlySet<string>> = {
  demo_opened: new Set(['edition', 'mode', 'viewportClass']),
  study_ready: new Set(['mode', 'zoneCount', 'poolCount', 'realSkuCount']),
  material_selected: new Set(['mode', 'surface', 'priceTier', 'sourceKind', 'action', 'count']),
  comparison_completed: new Set(['mode', 'surface', 'pickCount', 'channel', 'abstained', 'abstentionReason']),
  evidence_opened: new Set(['mode', 'tab', 'hasFrozenReport']),
  report_exported: new Set(['mode', 'format', 'isStale', 'candidateCount']),
};

// Strict enumerated string vocabularies so free-form text / PII / supplier notes can never leak.
const ENUM_VALUES_BY_KEY: Record<string, ReadonlySet<string>> = {
  edition: new Set(['a', 'b', 'c', 'workbench']),
  mode: new Set(['guest_static', 'local_api']),
  viewportClass: new Set(['mobile', 'tablet', 'desktop']),
  surface: new Set(['floor', 'wall', 'ceiling', 'detail']),
  priceTier: new Set(['formal', 'public', 'range', 'inquiry', 'trial']),
  sourceKind: new Set([
    'official_catalog',
    'pdf_knowledge',
    'web_manufacturer',
    'manufacturer_live',
    'open_epd',
    'team_private',
    'intake',
    'wall_library',
    'study_frozen',
    'study_mock',
    'unknown',
  ]),
  action: new Set(['apply', 'compare', 'pool']),
  channel: new Set(['compare_board', 'rag_probe']),
  abstentionReason: new Set([
    'NO_RELEVANT_EVIDENCE',
    'NO_EVIDENCE_MATCH',
    'PRICE_UNVERIFIED_ABSTAIN',
    'STANDARD_NON_EQUIVALENT',
    'UNIT_MISMATCH_BLOCKED',
    'SURFACE_MISMATCH',
    'CONSTRAINT_NOT_MET',
    'CONSTRAINT_UNMET_ABSTAIN',
    'OCR_UNVERIFIED_REQUIRES_REVIEW',
  ]),
  tab: new Set(['plan', 'discover', 'library', 'compare', 'schedule', 'tectonic', 'archive', 'gates', 'formulas', 'citations', 'telemetry']),
  format: new Set(['frozen_snapshot', 'frozen_html', 'frozen_csv', 'study_csv']),
};

const NUMERIC_KEYS: ReadonlySet<string> = new Set([
  'zoneCount',
  'poolCount',
  'realSkuCount',
  'count',
  'pickCount',
  'candidateCount',
]);

const BOOLEAN_KEYS: ReadonlySet<string> = new Set([
  'abstained',
  'hasFrozenReport',
  'isStale',
]);

const MAX_SAFE_COUNT = 10000;

const FORBIDDEN_VALUE_PATTERNS: readonly RegExp[] = [
  /[A-Za-z]:\\/,
  /(?<![A-Za-z0-9._:/])\/Users\/[A-Za-z0-9._-]+\//,
  /(?<![A-Za-z0-9._:/])\/home\/[A-Za-z0-9._-]+\//,
  /127\.0\.0\.1|localhost/i,
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i,
  /(?:\+?\d{1,3}[\s-]?)?(?:1[3-9]\d{9}|\d{3,4}[-\s]\d{7,8})/,
  /[¥￥$€]\s*\d/,
];

const MAX_RING_BUFFER = 60;
const SESSION_ONCE_EVENTS = new Set<FunnelEventName>(['demo_opened', 'study_ready']);

function readDefaultPostHogKey(): string {
  try {
    // Direct static property access so Vite replaces VITE_POSTHOG_KEY at build time.
    return String(import.meta.env.VITE_POSTHOG_KEY || '').trim();
  } catch {
    return '';
  }
}

function readDefaultPostHogHost(): string {
  try {
    return String(import.meta.env.VITE_POSTHOG_HOST || '').trim() || 'https://us.i.posthog.com';
  } catch {
    return 'https://us.i.posthog.com';
  }
}

export function isTelemetryOptedOut(): boolean {
  try {
    if (typeof navigator !== 'undefined' && (navigator.doNotTrack === '1' || navigator.doNotTrack === 'yes')) {
      return true;
    }
    if (typeof window !== 'undefined' && window.localStorage?.getItem('materia_telemetry_opt_out') === '1') {
      return true;
    }
  } catch {
    // Ignore storage restrictions in sandboxed iframes
  }
  return false;
}

function getOrCreateDistinctId(): string {
  const storageKey = 'materia_anon_session_id';
  try {
    if (typeof window !== 'undefined' && window.sessionStorage) {
      const existing = window.sessionStorage.getItem(storageKey);
      if (existing) return existing;
      const generated =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? `anon-${crypto.randomUUID()}`
          : `anon-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      window.sessionStorage.setItem(storageKey, generated);
      return generated;
    }
  } catch {
    // Fallback to ephemeral in-memory ID
  }
  return `anon-${Date.now().toString(36)}`;
}

export function sanitizeTelemetryProperties(
  event: FunnelEventName,
  raw: Record<string, unknown> = {},
): Record<string, string | number | boolean | null> {
  const allowed = ALLOWED_KEYS_BY_EVENT[event];
  const clean: Record<string, string | number | boolean | null> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!allowed.has(key)) continue;
    if (val === undefined) continue;
    if (val === null) {
      clean[key] = null;
      continue;
    }
    if (BOOLEAN_KEYS.has(key)) {
      if (typeof val === 'boolean') clean[key] = val;
      continue;
    }
    if (NUMERIC_KEYS.has(key)) {
      if (typeof val === 'number' && Number.isInteger(val) && val >= 0 && val <= MAX_SAFE_COUNT) {
        clean[key] = val;
      } else {
        clean[key] = null;
      }
      continue;
    }
    const allowedEnum = ENUM_VALUES_BY_KEY[key];
    if (allowedEnum) {
      if (typeof val !== 'string') {
        clean[key] = '[REDACTED]';
        continue;
      }
      const trimmed = val.trim().slice(0, 64);
      if (FORBIDDEN_VALUE_PATTERNS.some((re) => re.test(trimmed))) {
        clean[key] = '[REDACTED]';
        continue;
      }
      clean[key] = allowedEnum.has(trimmed) ? trimmed : '[REDACTED]';
    } else {
      clean[key] = '[REDACTED]';
    }
  }
  return clean;
}

export function createTelemetryClient(config: TelemetryConfig = {}) {
  const apiKey = (config.apiKey ?? readDefaultPostHogKey()).trim();
  const host = (config.host ?? readDefaultPostHogHost()).replace(/\/+$/, '');
  const fetchImpl = config.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
  let distinctId: string | null = null;
  const firedOnce = new Set<FunnelEventName>();
  const ring: TelemetryRecord[] = [];

  function track(event: FunnelEventName, rawProps: Record<string, unknown> = {}): TelemetryRecord | null {
    if (config.enabled === false || isTelemetryOptedOut()) return null;
    if (SESSION_ONCE_EVENTS.has(event) && firedOnce.has(event)) return null;
    if (SESSION_ONCE_EVENTS.has(event)) firedOnce.add(event);

    if (distinctId === null) {
      distinctId = getOrCreateDistinctId();
    }

    const properties = sanitizeTelemetryProperties(event, rawProps);
    const record: TelemetryRecord = {
      event,
      timestamp: new Date().toISOString(),
      distinctId,
      properties,
    };

    ring.push(record);
    if (ring.length > MAX_RING_BUFFER) ring.shift();
    try {
      if (typeof window !== 'undefined') {
        (window as unknown as { __MATERIA_FUNNEL_EVENTS__?: TelemetryRecord[] }).__MATERIA_FUNNEL_EVENTS__ = [...ring];
      }
    } catch {
      // Ignore non-browser globals
    }

    // Air-gapped default: zero external requests unless VITE_POSTHOG_KEY is explicitly configured
    if (!apiKey) return record;

    // Always use our controlled anonymous `/capture/` transport ($process_person_profile: false)
    if (fetchImpl) {
      const payload = JSON.stringify({
        api_key: apiKey,
        event,
        distinct_id: distinctId,
        timestamp: record.timestamp,
        properties: {
          ...properties,
          $lib: 'materia-telemetry',
          $process_person_profile: false,
        },
      });
      void Promise.resolve(
        fetchImpl(`${host}/capture/`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
          keepalive: true,
        }),
      ).catch(() => {
        // Telemetry failures must NEVER interrupt material costing or UI state
      });
    }
    return record;
  }

  return {
    track,
    getEvents: () => [...ring],
    isConfigured: () => Boolean(apiKey),
    resetSessionDedupe: () => firedOnce.clear(),
  };
}

const defaultClient = createTelemetryClient();

export function trackFunnelEvent(
  event: FunnelEventName,
  properties: Record<string, unknown> = {},
): TelemetryRecord | null {
  return defaultClient.track(event, properties);
}

export function getRecordedFunnelEvents(): TelemetryRecord[] {
  return defaultClient.getEvents();
}

export function detectViewportClass(): 'mobile' | 'tablet' | 'desktop' {
  if (typeof window === 'undefined') return 'desktop';
  const w = window.innerWidth;
  if (w < 768) return 'mobile';
  if (w < 1200) return 'tablet';
  return 'desktop';
}
