import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import type { BrokerReceipt } from '../src/audit/broker.ts';
import { AuditPgSink, auditReadinessProbeSql } from '../src/audit/pg-sink.ts';
import { createMondayRemoteRuntime, readMondayServerConfig } from '../src/main.ts';
import type { BrokerGenerationState } from '../src/server/broker-generation.ts';
import { InMemoryControlStateStore } from '../src/server/control-state-store.ts';
import type { SiteLoginBackend } from '../src/server/site-login-adapter.ts';
import { PgStepUpJtiStore, stepUpJtiSchemaCheckSql, type StepUpProofSource } from '../src/server/step-up.ts';
import { Clock } from './fixtures/broker/scenario.ts';
import { preprodConfig } from './fixtures/config/activation.ts';

const publicPem = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
const nowMs = Date.parse('2026-12-07T12:00:00.000Z');

function mondayEnv(): Record<string, string> {
  return {
    ...preprodConfig, REMOTE_AUDIT_BACKEND: 'postgres', REMOTE_TENANT_ID: 'sentropic', REMOTE_OWNER_USER_ID: 'owner-sub',
    REMOTE_PINNED_NODE_ID: 'ws-1', REMOTE_PINNED_NODE_PUBLIC_KEY_REF: 'preprod-pinned-node-pub',
    REMOTE_V1_EXPIRES_AT: '2026-12-21T00:00:00.000Z', REMOTE_PUBLIC_PORT: '0', REMOTE_HEALTH_PORT: '0', REMOTE_UTC_ERROR_BOUND_MS: '100',
  };
}

function readFakeCredential(path: string): string {
  return path.endsWith('/preprod-pinned-node-pub') ? publicPem : 'postgres://stub@127.0.0.1:5432/stub';
}

const readySiteLoginBackend: SiteLoginBackend = {
  isAvailable: () => true,
  mount(root, routes) { root.post(routes.path + '/logout', () => new Response(null, { status: 200 })); },
  authorizeWebSocket: async () => null,
  authorizeRequest: async () => null,
};
const readyProofSource: StepUpProofSource = { isAvailable: () => true, readProof: async () => null };

function makeGeneration(clock: Clock, flag: { superseded: boolean }) {
  const state = (): BrokerGenerationState => ({
    confirmed: true, brokerGeneration: 1, bootId: 'boot-test', runState: 'running', recoveryRequiredAtBoot: false,
    confirmedAgeMs: 0, superseded: flag.superseded, stateGeneration: 1, fencedThroughGeneration: 0,
    authorityExpiresAtMs: clock.now() + 6_000, authorityBootDeadline: null, barrierPending: false, barrierComplete: true, clockUnqualified: false,
  });
  return {
    claim: async () => ({ kind: 'claimed' as const, claim: { brokerGeneration: 1, bootId: 'boot-test', recoveryRequired: false, killed: false, quarantined: false, revokedNodeFingerprints: [] as string[], stateGeneration: 1, fencedThroughGeneration: 0 } }),
    start: () => {}, isConfirmed: () => true, authorityValid: () => true, barrierComplete: () => true,
    checkClockContinuity: () => true, state, markCleanStop: async () => true, stop: () => {}, close: async () => {},
  };
}

function makeRuntime(listen?: { readonly public?: boolean; readonly healthHost?: string }, host?: string) {
  const clock = new Clock(); clock.advance(nowMs);
  const flag = { superseded: false };
  const pool = {
    query: (async (sql: string) => sql === auditReadinessProbeSql
      ? { rows: [{ has_table_privilege: true }], rowCount: 1 }
      : sql === stepUpJtiSchemaCheckSql ? { rows: [{ exists: true }], rowCount: 1 } : { rows: [{ '?column?': 1 }], rowCount: 1 }) as never,
  };
  const config = readMondayServerConfig(mondayEnv(), { readCredential: readFakeCredential, now: () => clock.now() });
  const runtime = createMondayRemoteRuntime(config, {
    readCredential: readFakeCredential, clock, siteLoginBackend: readySiteLoginBackend, stepUpProofSource: readyProofSource,
    auditSink: new AuditPgSink<BrokerReceipt>({ now: () => clock.now(), pool }),
    stepUpJtiStore: new PgStepUpJtiStore({ now: () => clock.now(), pool }),
    controlStateStore: new InMemoryControlStateStore({ now: () => clock.now() }),
    brokerGeneration: makeGeneration(clock, flag),
    qualifiedClock: { sample: () => ({ bootTimeMs: 1_000, utcMs: clock.now(), utcErrorBoundMs: 10 }) },
    ...(listen === undefined ? {} : { listen }), ...(host === undefined ? {} : { host }),
  });
  return { runtime, clock, flag };
}

test('embedded runtime: no public listener, loopback health, gates, shutdown', async (t) => {
  assert.throws(() => makeRuntime({ public: false, healthHost: '0.0.0.0' }), /loopback/, 'non-loopback embedded health refused');
  const { runtime, clock, flag } = makeRuntime({ public: false });
  t.after(async () => { const stopping = runtime.stop(); clock.advance(5_000); await stopping; });
  const ports = await runtime.start();
  assert.equal(ports.publicPort, 0, 'embedded start binds no public listener');
  assert.ok(ports.healthPort > 0, 'embedded start binds health');
  assert.equal((await fetch(`http://127.0.0.1:${ports.healthPort}/livez`)).status, 200, 'loopback health answers');
  const external = Object.values(networkInterfaces()).flat().find((entry) => entry?.family === 'IPv4' && !entry.internal);
  assert.ok(external, 'test requires a non-loopback IPv4 interface');
  await assert.rejects(fetch(`http://${external.address}:${ports.healthPort}/livez`, { signal: AbortSignal.timeout(2_000) }), 'embedded health is loopback-only despite the default host');
  assert.equal((await runtime.handler.fetch(new Request('http://127.0.0.1/readyz'))).status, 404, 'handler dispatch reaches the app');
  assert.equal(await runtime.handler.ready(), true);
  flag.superseded = true;
  const refused = await runtime.handler.fetch(new Request('http://127.0.0.1/readyz'));
  assert.equal(refused.status, 503); assert.equal(await refused.text(), '');
  assert.equal(refused.headers.get('cache-control'), 'no-store'); assert.equal(refused.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await runtime.handler.ready(), false); assert.equal(runtime.handler.superseded, true);
  const host = createServer();
  let refusedSocket: { destroyed: boolean; writable: boolean; destroy(): void } | undefined;
  host.on('upgrade', (request, socket, head) => { if (!runtime.handler.handleUpgrade(request, socket, head)) refusedSocket = socket; });
  await new Promise<void>((resolve) => { host.listen(0, '127.0.0.1', resolve); });
  const ws = new WebSocket(`ws://127.0.0.1:${(host.address() as { port: number }).port}/trunk/v1`);
  ws.on('error', () => undefined);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.ok(refusedSocket && !refusedSocket.destroyed && refusedSocket.writable, 'superseded upgrade socket untouched');
  refusedSocket.destroy(); ws.terminate();
  await new Promise<void>((resolve) => { host.close(() => resolve()); });
  flag.superseded = false;
  const stopping = runtime.stop();
  assert.equal((await runtime.handler.fetch(new Request('http://127.0.0.1/readyz'))).status, 503, 'stopping gate refuses HTTP');
  assert.equal(await runtime.handler.ready(), false);
  clock.advance(5_000); await stopping;
  await assert.rejects(fetch(`http://127.0.0.1:${ports.healthPort}/livez`, { signal: AbortSignal.timeout(2_000) }), 'shutdown closes the health listener');
});

test('standalone runtime: public listener bound and bypasses the handler gate', async (t) => {
  const { runtime, clock, flag } = makeRuntime(undefined, '127.0.0.1');
  t.after(async () => { const stopping = runtime.stop(); clock.advance(5_000); await stopping; });
  const ports = await runtime.start();
  assert.ok(ports.publicPort > 0 && ports.healthPort > 0, 'standalone binds both listeners');
  assert.equal((await fetch(`http://127.0.0.1:${ports.publicPort}/readyz`)).status, 404, 'standalone public listener serves the app');
  flag.superseded = true;
  assert.equal((await runtime.handler.fetch(new Request('http://127.0.0.1/readyz'))).status, 503, 'handler gate is closed');
  assert.equal((await fetch(`http://127.0.0.1:${ports.publicPort}/readyz`)).status, 404, 'standalone listener unchanged by the gate');
});
