import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrokerAudit } from '../src/audit/broker.ts';
import type { BrokerReceipt } from '../src/audit/broker.ts';
import { RemoteBroker } from '../src/broker/broker.ts';
import type {
  BrowserFrame, BrowserSession, BrokerSocket, TrunkFrame, TrunkRecord,
} from '../src/broker/protocol.ts';
import { evaluateObserve } from '../src/broker/predicates.ts';
import { Clock } from './fixtures/broker/scenario.ts';

/**
 * MAJOR-1 (§4.3.7): observe is `BASE + SHARED`, evaluated at open, forward,
 * relay and publish time — never replaced by trunk-admission gates.
 */
test('MAJOR-1: evaluateObserve composes BASE with the exact opt-in decision', () => {
  assert.deepEqual(evaluateObserve({ ok: true }, { ok: true }), { ok: true });
  assert.deepEqual(
    evaluateObserve({ ok: false, reason: 'killed' }, { ok: true }),
    { ok: false, reason: 'killed' },
  );
  assert.deepEqual(
    evaluateObserve({ ok: true }, { ok: false, reason: 'not-opted-in' }),
    { ok: false, reason: 'not-opted-in' },
  );
  assert.deepEqual(
    evaluateObserve({ ok: false, reason: 'barrier-pending' }, { ok: false, reason: 'stale-incarnation' }),
    { ok: false, reason: 'barrier-pending' },
  );
});

interface ObserveHarness {
  broker: RemoteBroker;
  conn: NonNullable<ReturnType<RemoteBroker['connectBrowser']>>;
  frames: BrowserFrame[];
  trunkFrames: TrunkFrame[];
  receive(record: TrunkRecord, encodedBytes?: number): void;
  setBarrier(v: boolean): void;
}

function observeHarness(): ObserveHarness {
  const clock = new Clock();
  const receipts: BrokerReceipt[] = [];
  const audit = new BrokerAudit({ log: () => {}, metric: () => {}, audit: { isReady: () => true, append: async (r) => { receipts.push(r); } } });
  let barrier = true;
  const broker = new RemoteBroker(clock, audit, { barrierComplete: () => barrier });
  const trunkFrames: TrunkFrame[] = [];
  const trunkSocket: BrokerSocket<TrunkFrame> = {
    write: (frame) => { trunkFrames.push(frame); return true; },
    flush: () => Promise.resolve(),
    close: () => {},
  };
  const attachment = {
    meshId: 'remote-preprod', tenantId: 'sentropic', userId: 'owner-1',
    enrolmentRef: 'remote-pinned-node', nodeId: 'ws-1',
  };
  const trunk = broker.connectTrunk(attachment, trunkSocket, () => true)!;
  const session: BrowserSession = {
    siteSessionId: 'site-1', expiresAt: 8 * 3_600_000, meshId: 'remote-preprod', tenantId: 'sentropic', userId: 'owner-1',
  };
  const frames: BrowserFrame[] = [];
  const socket: BrokerSocket<BrowserFrame> = {
    write: (frame) => { frames.push(frame); return true; },
    flush: () => Promise.resolve(),
    close: () => {},
  };
  const conn = broker.connectBrowser(session, socket)!;
  const receive = (record: TrunkRecord, encodedBytes?: number) => trunk.receive(record, encodedBytes);
  // One opted-in operable session.
  receive({
    v: 1, s: 1, t: 'cat.snapshot.part', ch: 1, catSeq: 1, nodeId: 'ws-1',
    snapId: 's1', part: 0,
    rows: [{
      sid: 'sess-1', name: 'main', workspaceLabel: 'repo', cliHost: 'claude',
      workStatus: 'idle', terminalHost: 'h2a', updatedAt: '2026-12-07T12:00:00.000Z',
      operable: true, generation: 1, incarnation: 'inc-1',
    }],
  }, 260);
  receive({ v: 1, s: 2, t: 'cat.snapshot.end', ch: 1, catSeq: 2, nodeId: 'ws-1', snapId: 's1', partCount: 1, totalRows: 1, truncatedRows: 0 }, 140);
  return { broker, conn, frames, trunkFrames, receive, setBarrier: (v: boolean) => { barrier = v; } };
}

function openChannel(h: ObserveHarness, ch = 2): void {
  h.conn.receive({
    t: 'term.open', ch, sid: 'sess-1', nodeId: 'ws-1', mode: 'observe',
    afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24,
  });
}

test('MAJOR-1: a fenced broker refuses term.open and forwards nothing', () => {
  const h = observeHarness();
  h.setBarrier(false);
  openChannel(h);
  const err = h.frames.findLast((f) => f.t === 'err');
  assert.ok(err && err.t === 'err');
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.open').length, 0);
});

test('MAJOR-1: output stalls while fenced and resumes after', () => {
  const h = observeHarness();
  openChannel(h);
  const ch = h.trunkFrames.find((f) => f.t === 'term.open') as unknown as { ch: number } | undefined;
  assert.ok(ch, 'the open forwards while unfenced');
  h.receive({
    t: 'term.opened', ch: ch.ch, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    status: 'running', latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none',
    size: { cols: 80, rows: 24 },
  });
  // Terminal credit, so relayed output has somewhere to go.
  h.conn.receive({
    t: 'credit', ch: 2, receivedThroughSeq: 0, receivedThroughBytes: 0,
    sendLimitSeq: 8, sendLimitBytes: 131_072,
  });
  const out = (firstSeq: number, seg: string) => h.receive({
    t: 'term.out', ch: ch.ch, sid: 'sess-1', incarnation: 'inc-1',
    firstSeq, lastSeq: firstSeq, seg: 0, segLast: true, dataB64: Buffer.from(seg).toString('base64'),
  });
  out(1, 'a');
  assert.equal(h.frames.filter((f) => f.t === 'term.out').length, 1, 'output relays while unfenced');
  // A fence lands between admission and the next relay (authority loss the
  // trunk watchdog has not closed yet): the screen stops streaming at once.
  h.setBarrier(false);
  out(2, 'b');
  assert.equal(h.frames.filter((f) => f.t === 'term.out').length, 1, 'no output streams to a fenced screen');
  h.setBarrier(true);
  out(2, 'b');
  assert.equal(h.frames.filter((f) => f.t === 'term.out').length, 2, 'output resumes once authorized');
});

test('MAJOR-1: a fenced broker publishes no catalogue', () => {
  const h = observeHarness();
  h.setBarrier(false);
  const frames: BrowserFrame[] = [];
  const socket: BrokerSocket<BrowserFrame> = {
    write: (frame) => { frames.push(frame); return true; },
    flush: () => Promise.resolve(),
    close: () => {},
  };
  const session: BrowserSession = {
    siteSessionId: 'site-2', expiresAt: 8 * 3_600_000, meshId: 'remote-preprod', tenantId: 'sentropic', userId: 'owner-1',
  };
  h.broker.connectBrowser(session, socket)!;
  assert.ok(frames.some((f) => f.t === 'conn.state'), 'restricted connects still get conn.state');
  assert.equal(
    frames.filter((f) => f.t === 'cat.snapshot.part' || f.t === 'cat.snapshot.end').length,
    0,
    'no catalogue is published while fenced',
  );
});
