import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Hono } from 'hono';
import { WebSocket } from 'ws';
import type { BrokerAudit } from '../src/audit/broker.ts';
import type { TrunkFrame } from '../src/broker/protocol.ts';
import { FrameDecoder, encodeRecord } from '../src/server/jcs-wire.ts';
import { createRemoteListeners } from '../src/server/listeners.ts';
import type { StaticTrunkConnection } from '../src/server/trunk-v1-static.ts';

const origin = 'https://preprod.remote.sent-tech.ca';
const trunkPath = '/trunk/v1';

function harness() {
  const events: string[] = [];
  const audit = { record: (event: string) => { events.push(event); }, flush: () => Promise.resolve() } as unknown as BrokerAudit;
  const app = new Hono();
  app.get('/shell', (context) => context.text('shell'));
  const listeners = createRemoteListeners({
    app,
    origin,
    cookieName: '__Host-remote_session',
    authorizeWebSocket: async (request) => request.headers.get('cookie') === '__Host-remote_session=valid'
      ? { siteSessionId: 'site', expiresAt: Date.now() + 3_600_000, meshId: 'remote-preprod', tenantId: 'sentropic', userId: 'owner' }
      : null,
    trunk: { dial: () => undefined },
    kill: async () => {
      events.push('site-kill-all');
      return true;
    },
    health: (request) => Promise.resolve(new URL(request.url).pathname === '/readyz'
      ? new Response(null, { status: 200 }) : undefined),
  });
  return { listeners, events };
}

function dial(port: number, path: string, headers: Record<string, string> = {}) {
  const socket = new WebSocket('ws://127.0.0.1:' + port + path, { headers: { origin, ...headers } });
  const closed = new Promise<number>((resolve) => { socket.onclose = (event) => resolve(event.code); });
  const opened = new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error('socket refused'));
  });
  return { socket, closed, opened };
}

test('should split the public and private listeners', async (t) => {
  const { listeners } = harness();
  const publicPort = await listeners.listenPublic(0);
  const healthPort = await listeners.listenHealth(0);
  t.after(() => listeners.close());
  assert.equal((await fetch('http://127.0.0.1:' + publicPort + '/shell')).status, 200);
  assert.equal((await fetch('http://127.0.0.1:' + publicPort + '/readyz')).status, 404);
  assert.equal((await fetch('http://127.0.0.1:' + healthPort + '/readyz')).status, 200);
  assert.equal((await fetch('http://127.0.0.1:' + healthPort + '/shell')).status, 404);
});

test('should refuse /ws/v1 without the exact Origin and the session cookie', async (t) => {
  const { listeners, events } = harness();
  const port = await listeners.listenPublic(0);
  t.after(() => listeners.close());
  for (const headers of [{ origin: 'https://remote.sent-tech.ca' }, { cookie: '__Host-remote_session=valid' }]) {
    const { closed, opened } = dial(port, '/ws/v1', headers);
    opened.catch(() => undefined);
    assert.ok(Number.isInteger(await closed));
  }
  assert.ok(events.filter((event) => event === 'upgrade-refused').length >= 1);
});

test('should bridge live trunk frames to the browser and close both channels on kill', async (t) => {
  const { listeners, events } = harness();
  const port = await listeners.listenPublic(0);
  t.after(() => listeners.close());
  const decoder = new FrameDecoder();
  const codes: number[] = [];
  listeners.replaceTrunk({
    dial: (request: Request, socket) => {
      assert.equal(new URL(request.url).hostname, 'preprod.remote.sent-tech.ca');
      return {
        attachment: { meshId: 'remote-preprod', tenantId: 'sentropic', userId: 'owner', enrolmentRef: 'pin', nodeId: 'ws-1' },
        socket: {
          write: (frame: TrunkFrame) => socket.write(frame),
          flush: () => Promise.resolve(),
          close: () => { codes.push(1000); },
        },
      } as unknown as StaticTrunkConnection;
    },
  });
  const browser = dial(port, '/ws/v1', { cookie: '__Host-remote_session=valid' });
  await browser.opened;
  const trunk = dial(port, trunkPath);
  await trunk.opened;
  const seen: Record<string, unknown>[] = [];
  browser.socket.on('message', (data: Buffer) => { seen.push(...decoder.push(data)); });
  const upstream = new FrameDecoder();
  trunk.socket.on('message', (data: Buffer) => { seen.push(...upstream.push(data)); });
  browser.socket.send(JSON.stringify({ v: 1, t: 'credit', ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131_072 }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  trunk.socket.send(encodeRecord({ v: 1, t: 'watch.start', ch: 1, s: 1 }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(seen.every((record) => typeof record.t === 'string'));
  const kill = await fetch('http://127.0.0.1:' + port + '/api/v1/kill', { method: 'POST', headers: { origin } });
  assert.equal(kill.status, 200);
  await Promise.all([browser.closed, trunk.closed]);
  assert.ok(events.includes('site-kill-all'));
  assert.deepEqual(codes, [1000]);
});
