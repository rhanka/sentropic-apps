import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import type { BrokerAudit } from '../src/audit/broker.ts';
import type { BrokerSocket, TrunkFrame } from '../src/broker/protocol.ts';
import { canonicalBytes, encodeRecord, FrameDecoder } from '../src/server/jcs-wire.ts';
import { createStaticTrunkAdapter } from '../src/server/trunk-v1-static.ts';
import type { StaticTrunkAdapter, StaticTrunkConnection } from '../src/server/trunk-v1-static.ts';
import { Clock } from './fixtures/broker/scenario.ts';

const keys = generateKeyPairSync('ed25519');
const timeboxEnd = 1_798_761_600_000;
const upgrade = { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' };

class Peer implements BrokerSocket<TrunkFrame> {
  readonly buffers: Buffer[] = [];
  readonly closes: string[] = [];
  readonly #decoder = new FrameDecoder();

  write(frame: TrunkFrame) {
    this.buffers.push(encodeRecord(frame));
    return true;
  }

  flush = () => Promise.resolve();
  close = (reason: 'disconnected' | 'protocol-error' | 'session-ended' | 'draining') => { this.closes.push(reason); };

  records(): Record<string, unknown>[] {
    return this.buffers.flatMap((buffer) => this.#decoder.push(buffer));
  }

  last(t: string) {
    const record = this.records().filter((frame) => frame.t === t).at(-1);
    assert.ok(record, 'expected ' + t);
    return record;
  }
}

function harness() {
  const clock = new Clock();
  const events: string[] = [];
  const audit = {
    record: (event: string) => { events.push(event); },
    flush: () => Promise.resolve(),
  } as unknown as BrokerAudit;
  const adapter = createStaticTrunkAdapter({
    meshId: 'remote-preprod',
    endpoint: 'wss://preprod.remote.sent-tech.ca/trunk/v1',
    tenantId: 'sentropic',
    userId: 'owner',
    nodeId: 'workstation-1',
    enrolmentRef: 'remote-pinned-node',
    publicKey: keys.publicKey,
    v1ExpiresAtMs: timeboxEnd,
    clock,
    audit,
  });
  return { adapter, clock, events };
}

function dial(adapter: StaticTrunkAdapter, headers: Record<string, string> = {}, socket = new Peer()) {
  const accepted: StaticTrunkConnection | undefined =
    adapter.dial(new Request('https://preprod.remote.sent-tech.ca/trunk/v1', { headers: { ...upgrade, ...headers } }), socket);
  assert.ok(accepted, 'the adapter admits a header-valid upgrade');
  return { socket, server: accepted.socket };
}

function challenge(hello: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    v: 1, t: 'hello', ch: 0, nonce: hello.nonce, meshId: hello.meshId, endpoint: hello.endpoint,
    tenantId: hello.tenantId, serverTime: hello.serverTime, nodeId: 'workstation-1',
    enrolmentRef: 'remote-pinned-node', protocolVersions: [1], clientTime: hello.serverTime,
    clientMeta: { agent: 'h2a', agentVersion: '0.98.12' }, ...extra,
  };
}

function auth(body: Record<string, unknown>, privateKey = keys.privateKey) {
  return {
    v: 1, t: 'auth', ch: 0, s: 2, nonce: body.nonce, sigB64: sign(null, canonicalBytes(body), privateKey).toString('base64'),
  };
}

function admitted(adapter: StaticTrunkAdapter) {
  const link = dial(adapter);
  const hello = link.socket.last('hello');
  const body = challenge(hello);
  link.server.receive(auth(body));
  link.server.receive({ v: 1, t: 'state.applied', ch: 0, s: 1 });
  return { ...link, hello, body };
}

test('should expose a canonical hello challenge bound to the pinned node tuple', () => {
  const { adapter } = harness();
  const hello = dial(adapter).socket.last('hello');
  assert.deepEqual(
    [hello.v, hello.t, hello.ch, hello.s, hello.meshId, hello.tenantId, hello.endpoint],
    [1, 'hello', 0, 1, 'remote-preprod', 'sentropic', 'wss://preprod.remote.sent-tech.ca/trunk/v1'],
  );
  assert.deepEqual(hello.protocolVersions, [1]);
  assert.match(String(hello.nonce), /^[A-Za-z0-9_-]{43}$/u);
  assert.match(String(hello.serverTime), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u);
});

test('should verify the signature first and admit only on state.applied', () => {
  const { adapter, events } = harness();
  const link = dial(adapter);
  const hello = link.socket.last('hello');
  const received = canonicalBytes(challenge(hello));
  link.server.receive({ v: 1, t: 'auth', ch: 0, s: 2, nonce: hello.nonce, sigB64: sign(null, received, keys.privateKey).toString('base64') });
  assert.deepEqual(link.socket.last('state.begin'), {
    v: 1, t: 'state.begin', ch: 0, s: 3, revocationCount: 0, grantCount: 0, partCount: 0,
  });
  assert.equal(link.socket.last('state.end').s, 4);
  assert.equal(adapter.activeLinkCount(), 0);
  link.server.receive({ v: 1, t: 'state.applied', ch: 0, s: 1 });
  assert.match(String(link.socket.last('state.active').serverTime), /^\d{4}-\d\d-\d\dT/u);
  assert.equal(adapter.activeLinkCount(), 1);
  assert.deepEqual(events, ['trunk-connected']);
});

test('should accept clientTime skewed by one hour either way and never reject on it', () => {
  for (const body of [{ clientTime: '1970-01-01T00:00:00.000Z' }, { clientTime: '2099-01-01T00:00:00.000Z' }]) {
    const { adapter } = harness();
    const link = dial(adapter);
    const hello = link.socket.last('hello');
    link.server.receive(auth(challenge(hello, body)));
    assert.equal(link.socket.last('state.begin').s, 3);
  }
});

test('should never lock out after 100 bad signatures and admit the 101st valid handshake', () => {
  const foreign = generateKeyPairSync('ed25519');
  const { adapter, events } = harness();
  for (let attempt = 0; attempt < 100; attempt++) {
    const link = dial(adapter);
    link.server.receive(auth(challenge(link.socket.last('hello')), foreign.privateKey));
    assert.deepEqual(link.socket.records().map(({ t }) => t), ['hello'], 'attempt ' + attempt);
  }
  assert.equal(events.filter((event) => event === 'auth-refused').length, 1);
  const valid = dial(adapter);
  valid.server.receive(auth(challenge(valid.socket.last('hello'))));
  assert.equal(valid.socket.last('state.begin').s, 3);
});

test('should refuse a replay, an expired nonce, a foreign tenant or endpoint and a foreign key', () => {
  const foreign = generateKeyPairSync('ed25519');
  const { adapter, clock } = harness();
  const link = dial(adapter);
  const hello = link.socket.last('hello');
  const body = challenge(hello);
  const valid = auth(body);
  link.server.receive(valid);
  const replay = dial(adapter);
  replay.server.receive(valid);
  assert.deepEqual(replay.socket.records().map(({ t }) => t), ['hello']);
  for (const refused of [
    auth(challenge(dial(adapter).socket.last('hello'), { tenantId: 'other' })),
    auth(challenge(dial(adapter).socket.last('hello'), { endpoint: 'wss://remote.sent-tech.ca/trunk/v1' })),
    auth(challenge(dial(adapter).socket.last('hello')), foreign.privateKey),
  ]) {
    const probe = dial(adapter);
    probe.server.receive(refused);
    assert.deepEqual(probe.socket.records().map(({ t }) => t), ['hello']);
  }
  const expired = dial(adapter);
  const pending = challenge(expired.socket.last('hello'));
  clock.advance(60_001);
  expired.server.receive(auth(pending));
  assert.deepEqual(expired.socket.records().map(({ t }) => t), ['hello']);
});

test('should displace a prior live socket for the pinned node', () => {
  const { adapter } = harness();
  const first = admitted(adapter);
  const second = admitted(adapter);
  assert.deepEqual(first.socket.closes, ['protocol-error']);
  assert.deepEqual(second.socket.closes, []);
  assert.equal(adapter.activeLinkCount(), 1);
});

test('should refuse a Cookie or Origin header on the trunk upgrade', () => {
  const { adapter } = harness();
  for (const headers of [{ origin: 'https://remote.sent-tech.ca' }, { cookie: '__Host-remote_session=abc' }]) {
    const socket = new Peer();
    assert.equal(adapter.dial(new Request('https://h/trunk/v1', { headers: { ...upgrade, ...headers } }), socket), undefined);
    assert.deepEqual(socket.buffers, []);
    assert.deepEqual(socket.closes, ['protocol-error']);
  }
});

test('should cap concurrent pre-auth sockets and refuse further upgrades', () => {
  const { adapter } = harness();
  for (let opened = 0; opened < 64; opened++) assert.equal(dial(adapter).socket.closes.length, 0);
  const overflow = new Peer();
  assert.equal(adapter.dial(new Request('https://h/trunk/v1', { headers: upgrade }), overflow), undefined);
  assert.deepEqual(overflow.closes, ['protocol-error']);
});

test('should fail closed past the v1 timebox for new handshakes and control acquire', () => {
  const { adapter, clock } = harness();
  const link = admitted(adapter);
  clock.advance(timeboxEnd);
  const late = new Peer();
  assert.equal(adapter.dial(new Request('https://h/trunk/v1', { headers: upgrade }), late), undefined);
  assert.deepEqual(late.closes, ['protocol-error']);
  link.server.receive({ ch: 2, s: 1, t: 'term.ctl', action: 'acquire', sid: 'sid', generation: 1, incarnation: 'host-1' });
  assert.deepEqual(link.socket.records().map(({ t }) => t), ['hello', 'state.begin', 'state.end', 'state.active']);
  assert.ok(clock.now() >= timeboxEnd);
});

test('should send kill to the active trunk and disconnect it', () => {
  const { adapter, events } = harness();
  const link = admitted(adapter);
  adapter.killAll();
  assert.deepEqual(link.socket.last('kill'), { v: 1, t: 'kill', ch: 0, s: 1 });
  assert.deepEqual(link.socket.closes, ['draining']);
  assert.equal(adapter.activeLinkCount(), 0);
  assert.ok(events.includes('site-kill-all'));
});
