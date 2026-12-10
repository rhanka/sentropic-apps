import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { BrokerAudit } from '../src/audit/broker.ts';
import { createRemoteHandler } from '../src/server/handler.ts';
import { createRemoteListeners } from '../src/server/listeners.ts';

test('handler seam: loopback health, upgrade routing, supersession and stopping gates', async (t) => {
  const state = { superseded: false, stopping: false, inner: 0, dialed: 0 };
  const audit = new BrokerAudit({ log: () => {}, metric: () => {}, audit: { isReady: () => true, append: async () => {} } });
  const healthFn = async (request: Request) => new URL(request.url).pathname === '/readyz' ? new Response(null, { status: 200 }) : undefined;
  const listeners = createRemoteListeners({
    app: { fetch: () => new Response('app') }, audit, origin: 'https://preprod.remote.sent-tech.ca', cookieName: '__Host-remote_session', trunk: { dial: () => { state.dialed += 1; return undefined; } }, health: healthFn, healthHost: '127.0.0.1',
  });
  const handler = createRemoteHandler({
    fetch: () => { state.inner += 1; return new Response('app'); }, handleUpgrade: (request, socket, head) => listeners.handleUpgrade(request, socket, head), health: healthFn,
    start: async () => ({ publicPort: 0, healthPort: 0 }), stop: async () => {}, isSuperseded: () => state.superseded, isStopping: () => state.stopping,
  });
  t.after(() => listeners.close());
  const healthPort = await listeners.listenHealth(0);
  assert.equal((await fetch(`http://127.0.0.1:${healthPort}/readyz`)).status, 200, 'loopback health answers');
  const external = Object.values(networkInterfaces()).flat().find((entry) => entry?.family === 'IPv4' && !entry.internal);
  assert.ok(external, 'test requires a non-loopback IPv4 interface');
  await assert.rejects(fetch(`http://${external.address}:${healthPort}/readyz`, { signal: AbortSignal.timeout(2_000) }), 'health is loopback-only');
  assert.equal((await handler.fetch(new Request('http://127.0.0.1/shell'))).status, 200); assert.equal(await handler.ready(), true);
  let refusedSocket: { destroyed: boolean; writable: boolean; destroy(): void } | undefined;
  const server = createServer();
  server.on('upgrade', (request, socket, head) => { if (!handler.handleUpgrade(request, socket, head)) refusedSocket = socket; });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); }));
  const hostPort = (server.address() as { port: number }).port;
  const ws = new WebSocket(`ws://127.0.0.1:${hostPort}/trunk/v1`);
  await new Promise((resolve) => { ws.once('open', () => { ws.close(); resolve(undefined); }); ws.once('error', () => resolve(undefined)); });
  assert.equal(state.dialed, 1, 'trunk upgrade routed to Remote');
  state.superseded = true;
  const refused = await handler.fetch(new Request('http://127.0.0.1/shell'));
  assert.equal(refused.status, 503); assert.equal(await refused.text(), '');
  assert.equal(refused.headers.get('cache-control'), 'no-store'); assert.equal(refused.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(state.inner, 1, 'superseded request never entered Remote'); assert.equal(await handler.ready(), false); assert.equal(handler.superseded, true);
  const ws2 = new WebSocket(`ws://127.0.0.1:${hostPort}/trunk/v1`);
  ws2.on('error', () => undefined);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(state.dialed, 1, 'superseded upgrade never dialed trunk');
  assert.ok(refusedSocket && !refusedSocket.destroyed && refusedSocket.writable, 'superseded upgrade socket untouched'); refusedSocket?.destroy(); ws2.terminate();
  state.superseded = false; state.stopping = true;
  assert.equal((await handler.fetch(new Request('http://127.0.0.1/shell'))).status, 503, 'stopping gate refuses HTTP');
  assert.equal(await handler.ready(), false); assert.equal(state.inner, 1, 'stopping request never entered Remote');
});
