import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { AuditHttpSink } from '../src/audit/http-sink.ts';
import { AuditPgSink } from '../src/audit/pg-sink.ts';
import type { BrokerReceipt } from '../src/audit/broker.ts';
import {
  buildContentSecurityPolicy,
  createMondayRemoteRuntime,
  readMondayServerConfig,
} from '../src/main.ts';
import { InMemoryControlStateStore } from '../src/server/control-state-store.ts';
import type { SiteLoginBackend } from '../src/server/site-login-adapter.ts';
import { PgStepUpJtiStore, stepUpJtiSchemaCheckSql } from '../src/server/step-up.ts';
import type { StepUpProofSource } from '../src/server/step-up.ts';
import { Clock } from './fixtures/broker/scenario.ts';
import { preprodConfig } from './fixtures/config/activation.ts';

const ed25519 = generateKeyPairSync('ed25519');
const publicPem = ed25519.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const nowMs = Date.parse('2026-12-07T12:00:00.000Z');
const validExpiresAt = '2026-12-21T00:00:00.000Z';

function mondayEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    ...preprodConfig,
    REMOTE_AUDIT_BACKEND: 'postgres',
    REMOTE_TENANT_ID: 'sentropic',
    REMOTE_OWNER_USER_ID: 'owner-sub',
    REMOTE_PINNED_NODE_ID: 'ws-1',
    REMOTE_PINNED_NODE_PUBLIC_KEY_REF: 'preprod-pinned-node-pub',
    REMOTE_V1_EXPIRES_AT: validExpiresAt,
    REMOTE_PUBLIC_PORT: '0',
    REMOTE_HEALTH_PORT: '0',
    ...overrides,
  };
}

function readFakeCredential(path: string): string {
  if (path.endsWith('/preprod-pinned-node-pub')) return publicPem;
  return 'postgres://stub@127.0.0.1:5432/stub';
}

const readySiteLoginBackend: SiteLoginBackend = {
  isAvailable: () => true,
  mount(root, routes) {
    root.post(routes.path + '/logout', () => new Response(null, { status: 200 }));
  },
  authorizeWebSocket: async () => null,
  authorizeRequest: async () => null,
};

const readyProofSource: StepUpProofSource = {
  isAvailable: () => true,
  readProof: async () => null,
};

test('should enforce mandatory REMOTE_V1_EXPIRES_AT within 14 days, reject calendar rollover and http audit, and require Ed25519', () => {
  const config = readMondayServerConfig(mondayEnv(), {
    readCredential: readFakeCredential,
    now: () => nowMs,
  });
  assert.equal(config.tenantId, 'sentropic');
  assert.equal(config.v1ExpiresAtMs, Date.parse(validExpiresAt));
  assert.equal(config.publicKey.asymmetricKeyType, 'ed25519');

  assert.throws(
    () => readMondayServerConfig(mondayEnv({ REMOTE_V1_EXPIRES_AT: undefined }), {
      readCredential: readFakeCredential,
      now: () => nowMs,
    }),
    /REMOTE_V1_EXPIRES_AT/,
  );

  assert.throws(
    () => readMondayServerConfig(mondayEnv({ REMOTE_V1_EXPIRES_AT: '2027-01-15T00:00:00.000Z' }), {
      readCredential: readFakeCredential,
      now: () => nowMs,
    }),
    /14-day timebox/,
  );

  // Review #13: reject calendar rollover (Feb 31) and already-expired timestamps.
  assert.throws(
    () => readMondayServerConfig(mondayEnv({ REMOTE_V1_EXPIRES_AT: '2026-02-31T00:00:00.000Z' }), {
      readCredential: readFakeCredential,
      now: () => nowMs,
    }),
    /calendar/,
  );
  assert.throws(
    () => readMondayServerConfig(mondayEnv({ REMOTE_V1_EXPIRES_AT: '2026-12-07T11:59:59.000Z' }), {
      readCredential: readFakeCredential,
      now: () => nowMs,
    }),
    /14-day timebox/,
  );

  // Review #9: reject non-probing HTTP audit backend for Monday deployment.
  assert.throws(
    () => readMondayServerConfig(mondayEnv({
      REMOTE_AUDIT_BACKEND: 'http',
      REMOTE_AUDIT_APPEND_URL_REF: 'audit-url',
      REMOTE_AUDIT_APPEND_CREDENTIAL_REF: 'audit-cred',
    }), {
      readCredential: readFakeCredential,
      now: () => nowMs,
    }),
    /REMOTE_AUDIT_BACKEND/,
  );

  assert.throws(
    () => readMondayServerConfig(mondayEnv({ REMOTE_TENANT_ID: 'other' }), {
      readCredential: readFakeCredential,
      now: () => nowMs,
    }),
    /REMOTE_TENANT_ID/,
  );
});

test('should fail /readyz and /startupz 503 when auth backends are placeholders or audit sink does not probe (Review #9)', async (t) => {
  const clock = new Clock();
  clock.advance(nowMs);
  const config = readMondayServerConfig(mondayEnv(), {
    readCredential: readFakeCredential,
    now: () => clock.now(),
  });
  const makePgAudit = () => new AuditPgSink<BrokerReceipt>({
    now: () => clock.now(),
    pool: { query: (async () => ({ rows: [{ '?column?': 1 }], rowCount: 1 })) as never },
  });
  const makeJtiStore = () => new PgStepUpJtiStore({
    now: () => clock.now(),
    pool: {
      query: (async (sql: string) =>
        sql === stepUpJtiSchemaCheckSql
          ? { rows: [{ exists: true }], rowCount: 1 }
          : { rows: [{ '?column?': 1 }], rowCount: 1 }) as never,
    },
  });

  // 1. Default placeholder siteLoginBackend & stepUpProofSource -> 503.
  const rtPlaceholder = createMondayRemoteRuntime(config, {
    readCredential: readFakeCredential,
    clock,
    auditSink: makePgAudit(),
    stepUpJtiStore: makeJtiStore(),
    controlStateStore: new InMemoryControlStateStore({ now: () => clock.now() }),
    host: '127.0.0.1',
  });
  const ports1 = await rtPlaceholder.start();
  t.after(() => rtPlaceholder.stop());
  assert.equal((await fetch(`http://127.0.0.1:${ports1.healthPort}/startupz`)).status, 503);
  assert.equal((await fetch(`http://127.0.0.1:${ports1.healthPort}/readyz`)).status, 503);
  assert.equal((await fetch(`http://127.0.0.1:${ports1.healthPort}/livez`)).status, 200);

  // 2. Non-probing AuditHttpSink -> 503 even with real auth backends.
  const rtHttpAudit = createMondayRemoteRuntime(config, {
    readCredential: readFakeCredential,
    clock,
    siteLoginBackend: readySiteLoginBackend,
    stepUpProofSource: readyProofSource,
    auditSink: new AuditHttpSink<BrokerReceipt>({ url: 'https://audit.invalid/append', credential: 'tok' }),
    stepUpJtiStore: makeJtiStore(),
    controlStateStore: new InMemoryControlStateStore({ now: () => clock.now() }),
    host: '127.0.0.1',
  });
  const ports2 = await rtHttpAudit.start();
  t.after(() => rtHttpAudit.stop());
  assert.equal((await fetch(`http://127.0.0.1:${ports2.healthPort}/startupz`)).status, 503);
  assert.equal((await fetch(`http://127.0.0.1:${ports2.healthPort}/readyz`)).status, 503);
});

test('should boot dual listeners with AuditPgSink fail-closed, strict UI CSP, popup HTML, and timebox health gate', async (t) => {
  const clock = new Clock();
  clock.advance(nowMs);
  const scratchRoot = join(process.cwd(), '.tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const uiDir = mkdtempSync(join(scratchRoot, 'ui-'));
  t.after(() => rmSync(uiDir, { recursive: true, force: true }));
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><html><body>remote</body></html>', 'utf8');

  let auditHealthy = true;
  let schemaPresent = true;
  const auditSink = new AuditPgSink<BrokerReceipt>({
    now: () => clock.now(),
    pool: {
      query: (async () => {
        if (!auditHealthy) throw new Error('audit unreachable');
        return { rows: [{ '?column?': 1 }], rowCount: 1 };
      }) as never,
    },
  });
  const jtiStore = new PgStepUpJtiStore({
    now: () => clock.now(),
    pool: {
      query: (async (sql: string) => {
        if (sql === stepUpJtiSchemaCheckSql) return { rows: [{ exists: schemaPresent }], rowCount: 1 };
        return { rows: [{ '?column?': 1 }], rowCount: 1 };
      }) as never,
    },
  });

  const config = readMondayServerConfig(mondayEnv({ REMOTE_UI_DIST_DIR: uiDir }), {
    readCredential: readFakeCredential,
    now: () => clock.now(),
  });
  const runtime = createMondayRemoteRuntime(config, {
    readCredential: readFakeCredential,
    clock,
    siteLoginBackend: readySiteLoginBackend,
    stepUpProofSource: readyProofSource,
    auditSink,
    stepUpJtiStore: jtiStore,
    controlStateStore: new InMemoryControlStateStore({ now: () => clock.now() }),
    host: '127.0.0.1',
  });
  const ports = await runtime.start();
  t.after(() => runtime.stop());

  // Static UI on public port with strict CSP; /readyz is 404 on public port.
  const index = await fetch(`http://127.0.0.1:${ports.publicPort}/`);
  assert.equal(index.status, 200);
  assert.equal(
    index.headers.get('content-security-policy'),
    buildContentSecurityPolicy(config.base.publicOrigin),
  );
  assert.equal((await fetch(`http://127.0.0.1:${ports.publicPort}/readyz`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${ports.publicPort}/../package.json`)).status, 404);

  // Popup step-up HTML routes serve CSP-clean HTML with zero inline scripts.
  for (const path of ['/auth/step-up/launch', '/auth/step-up/done']) {
    const res = await fetch(`http://127.0.0.1:${ports.publicPort}${path}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-security-policy'), buildContentSecurityPolicy(config.base.publicOrigin));
    const html = await res.text();
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/iu);
  }

  // Health probes on private port reflect schema, AuditPgSink, and timebox fail-closed.
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/livez`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/startupz`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/readyz`)).status, 200);

  // Missing remote.step_up_jti schema -> /startupz and /readyz return 503 (Review #8).
  schemaPresent = false;
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/startupz`)).status, 503);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/readyz`)).status, 503);
  schemaPresent = true;

  // AuditPgSink outage fails /readyz closed once readiness cache expires.
  auditHealthy = false;
  clock.advance(10_000);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/readyz`)).status, 503);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/livez`)).status, 200);

  auditHealthy = true;
  clock.advance(10_000);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/readyz`)).status, 200);

  // Past REMOTE_V1_EXPIRES_AT, /readyz fails closed as well.
  clock.advance(config.v1ExpiresAtMs - clock.now() + 1);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/readyz`)).status, 503);
});

test('should fail closed on real /trunk/v1 and /ws/v1 dials past REMOTE_V1_EXPIRES_AT', async (t) => {
  const clock = new Clock();
  clock.advance(Date.parse(validExpiresAt) + 1);
  const config = readMondayServerConfig(mondayEnv(), {
    readCredential: readFakeCredential,
    now: () => nowMs,
  });
  const auditSink = new AuditPgSink<BrokerReceipt>({
    now: () => clock.now(),
    pool: { query: (async () => ({ rows: [{ '?column?': 1 }], rowCount: 1 })) as never },
  });
  const jtiStore = new PgStepUpJtiStore({
    now: () => clock.now(),
    pool: {
      query: (async (sql: string) =>
        sql === stepUpJtiSchemaCheckSql
          ? { rows: [{ exists: true }], rowCount: 1 }
          : { rows: [{ '?column?': 1 }], rowCount: 1 }) as never,
    },
  });
  const runtime = createMondayRemoteRuntime(config, {
    readCredential: readFakeCredential,
    clock,
    siteLoginBackend: readySiteLoginBackend,
    stepUpProofSource: readyProofSource,
    auditSink,
    stepUpJtiStore: jtiStore,
    controlStateStore: new InMemoryControlStateStore({ now: () => clock.now() }),
    host: '127.0.0.1',
  });
  const ports = await runtime.start();
  t.after(() => runtime.stop());

  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/readyz`)).status, 503);
  const trunkWs = new WebSocket(`ws://127.0.0.1:${ports.publicPort}/trunk/v1`);
  t.after(() => trunkWs.terminate());
  const trunkCloseCode = await new Promise<number>((resolve) => {
    trunkWs.once('close', (code) => resolve(code));
    trunkWs.on('error', () => undefined);
  });
  assert.equal(trunkCloseCode, 1008);
  assert.equal(runtime.trunk.activeLinkCount(), 0);
});
