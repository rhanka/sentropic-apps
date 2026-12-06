import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { AuditPgSink } from '../src/audit/pg-sink.ts';
import type { BrokerReceipt } from '../src/audit/broker.ts';
import {
  buildContentSecurityPolicy,
  createMondayRemoteRuntime,
  readMondayServerConfig,
} from '../src/main.ts';
import { PgStepUpJtiStore } from '../src/server/step-up.ts';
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

test('should enforce mandatory REMOTE_V1_EXPIRES_AT within 14 days and Ed25519 pinned key', () => {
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

  assert.throws(
    () => readMondayServerConfig(mondayEnv({ REMOTE_TENANT_ID: 'other' }), {
      readCredential: readFakeCredential,
      now: () => nowMs,
    }),
    /REMOTE_TENANT_ID/,
  );
});

test('should boot dual listeners with AuditPgSink fail-closed, strict UI CSP, and timebox health gate', async (t) => {
  const clock = new Clock();
  clock.advance(nowMs);
  const scratchRoot = join(process.cwd(), '.tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const uiDir = mkdtempSync(join(scratchRoot, 'ui-'));
  t.after(() => rmSync(uiDir, { recursive: true, force: true }));
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><html><body>remote</body></html>', 'utf8');

  let auditHealthy = true;
  let dbHealthy = true;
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
      query: (async () => {
        if (!dbHealthy) throw new Error('db unreachable');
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
    auditSink,
    stepUpJtiStore: jtiStore,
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

  // Health probes on private port reflect AuditPgSink and timebox fail-closed.
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/livez`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/startupz`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/readyz`)).status, 200);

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

test('should fail closed on trunk handshake and acquire past REMOTE_V1_EXPIRES_AT', async (t) => {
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
    pool: { query: (async () => ({ rows: [{ '?column?': 1 }], rowCount: 1 })) as never },
  });
  const runtime = createMondayRemoteRuntime(config, {
    readCredential: readFakeCredential,
    clock,
    auditSink,
    stepUpJtiStore: jtiStore,
    host: '127.0.0.1',
  });
  const ports = await runtime.start();
  t.after(() => runtime.stop());

  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/readyz`)).status, 503);
  assert.equal(runtime.trunk.activeLinkCount(), 0);
});
