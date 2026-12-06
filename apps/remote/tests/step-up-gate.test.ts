import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrokerAudit } from '../src/audit/broker.ts';
import { RemoteBroker } from '../src/broker/broker.ts';
import type { BrowserFrame, BrowserSession, BrokerSocket, TrunkFrame } from '../src/broker/protocol.ts';
import type { StepUpConsumeRequest } from '../src/ports/remote.ts';
import {
  createStepUpGate,
  createUnavailableStepUpProofSource,
  PgStepUpJtiStore,
  stepUpJtiConsumeSql,
  stepUpJtiSchemaSql,
} from '../src/server/step-up.ts';
import type { StepUpPool, StepUpProof, StepUpProofSource } from '../src/server/step-up.ts';
import { Clock } from './fixtures/broker/scenario.ts';

const jtiA = '11111111-2222-4333-8444-555555555555';
const jtiB = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

/**
 * In-memory pool emulating `remote.step_up_jti` PK uniqueness and
 * `INSERT ... ON CONFLICT (jti) DO NOTHING RETURNING jti`.
 */
function createFakePgPool() {
  const table = new Map<string, { consumedAt: string; expiresAt: string }>();
  const queries: { sql: string; values: unknown[] }[] = [];
  let failWrites = false;
  const pool: StepUpPool = {
    query: (async (sql: string, values: unknown[] = []) => {
      queries.push({ sql, values });
      if (sql === 'select 1') {
        if (failWrites) throw new Error('db down');
        return { rows: [{ '?column?': 1 }], rowCount: 1 };
      }
      if (failWrites) throw new Error('db down');
      if (sql === stepUpJtiConsumeSql) {
        const jti = values[0] as string;
        const consumedAt = values[7] as string;
        const expiresAt = values[8] as string;
        if (table.has(jti)) return { rows: [], rowCount: 0 };
        table.set(jti, { consumedAt, expiresAt });
        return { rows: [{ jti }], rowCount: 1 };
      }
      if (sql.startsWith('delete from remote.step_up_jti')) {
        const [cutoff] = values as [string];
        let deleted = 0;
        for (const [jti, row] of table) {
          if (row.expiresAt <= cutoff) {
            table.delete(jti);
            deleted += 1;
          }
        }
        return { rows: [], rowCount: deleted };
      }
      throw new Error('Unexpected SQL: ' + sql);
    }) as StepUpPool['query'],
  };
  return { pool, table, queries, setFail: (v: boolean) => { failWrites = v; } };
}

class FakeProofSource implements StepUpProofSource {
  #proofs = new Map<string, StepUpProof>();

  put(siteSessionId: string, proof: StepUpProof): void {
    this.#proofs.set(siteSessionId, proof);
  }

  clear(siteSessionId: string): void {
    this.#proofs.delete(siteSessionId);
  }

  async readProof(request: StepUpConsumeRequest): Promise<StepUpProof | null> {
    return this.#proofs.get(request.siteSessionId) ?? null;
  }
}

test('should declare remote.step_up_jti schema and atomic INSERT ON CONFLICT DO NOTHING RETURNING', () => {
  assert.match(stepUpJtiSchemaSql, /create table if not exists remote\.step_up_jti/i);
  assert.match(stepUpJtiSchemaSql, /jti uuid primary key/i);
  assert.match(stepUpJtiSchemaSql, /consumed_at timestamptz/i);
  assert.match(stepUpJtiSchemaSql, /expires_at timestamptz/i);
  assert.match(stepUpJtiConsumeSql, /insert into remote\.step_up_jti/i);
  assert.match(stepUpJtiConsumeSql, /on conflict \(jti\) do nothing\s+returning jti/i);
});

test('should consume a valid step-up proof once and refuse replays, mismatches, expiry, and absence', async () => {
  const clock = new Clock();
  clock.advance(1_700_000_000_000);
  const pg = createFakePgPool();
  const store = new PgStepUpJtiStore({ pool: pg.pool, now: () => clock.now() });
  const proofSource = new FakeProofSource();
  const gate = createStepUpGate({ proofSource, jtiStore: store, clock });
  const req: StepUpConsumeRequest = {
    siteSessionId: 'site-1',
    userId: 'owner-1',
    purpose: 'operate-acquire',
    targetId: 'site-1',
  };

  // 1. Missing proof -> step-up-required
  assert.deepEqual(await gate.consumeStepUpProof(req), { ok: false, reason: 'step-up-required' });

  // 2. Mismatched targetId, purpose, or userId -> step-up-target-mismatch (does NOT consume jti)
  for (const bad of [
    { targetId: 'other-site' },
    { purpose: 'enrol-approve' },
    { userId: 'other-user' },
    { siteSessionId: 'other-site' },
  ]) {
    proofSource.put('site-1', {
      jti: jtiA,
      siteSessionId: 'site-1',
      userId: 'owner-1',
      purpose: 'operate-acquire',
      targetId: 'site-1',
      expiresAtMs: clock.now() + 60_000,
      ...bad,
    });
    assert.deepEqual(await gate.consumeStepUpProof(req), { ok: false, reason: 'step-up-target-mismatch' });
  }
  assert.equal(pg.table.size, 0);

  // 3. Expired proof -> step-up-expired (does NOT consume jti)
  proofSource.put('site-1', {
    jti: jtiA,
    siteSessionId: 'site-1',
    userId: 'owner-1',
    purpose: 'operate-acquire',
    targetId: 'site-1',
    expiresAtMs: clock.now(),
  });
  assert.deepEqual(await gate.consumeStepUpProof(req), { ok: false, reason: 'step-up-expired' });
  assert.equal(pg.table.size, 0);

  // 4. Valid proof -> ok on first consume, step-up-already-consumed on replay
  proofSource.put('site-1', {
    jti: jtiA,
    siteSessionId: 'site-1',
    userId: 'owner-1',
    purpose: 'operate-acquire',
    targetId: 'site-1',
    expiresAtMs: clock.now() + 120_000,
  });
  const resOk = await gate.consumeStepUpProof(req);
  assert.equal(resOk.ok, true);
  if (resOk.ok) assert.equal(resOk.jti, jtiA);
  assert.equal(pg.table.size, 1);
  assert.deepEqual(await gate.consumeStepUpProof(req), { ok: false, reason: 'step-up-already-consumed' });

  // 5. Concurrent consume of the same jti admits at most one caller
  proofSource.put('site-2', {
    jti: jtiB,
    siteSessionId: 'site-2',
    userId: 'owner-1',
    purpose: 'operate-acquire',
    targetId: 'site-2',
    expiresAtMs: clock.now() + 120_000,
  });
  const req2: StepUpConsumeRequest = { ...req, siteSessionId: 'site-2', targetId: 'site-2' };
  const [first, second] = await Promise.all([
    gate.consumeStepUpProof(req2),
    gate.consumeStepUpProof(req2),
  ]);
  assert.equal([first, second].filter((r) => r.ok).length, 1);
  assert.equal([first, second].filter((r) => !r.ok && r.reason === 'step-up-already-consumed').length, 1);

  // 6. Store outage fails closed and invalidates readiness
  assert.equal(await store.isReady(), true);
  pg.setFail(true);
  assert.deepEqual(await gate.consumeStepUpProof(req2), { ok: false, reason: 'step-up-store-unavailable' });
  assert.equal(await store.isReady(), false);
  pg.setFail(false);
  assert.equal(await store.isReady(), true);

  // 7. Prune removes expired rows only
  clock.advance(120_001);
  assert.equal(await store.pruneExpired(), 2);
  assert.equal(pg.table.size, 0);

  // 8. Default unavailable proof source fails closed
  const unavailable = createStepUpGate({
    proofSource: createUnavailableStepUpProofSource(),
    jtiStore: store,
    clock,
  });
  assert.deepEqual(await unavailable.consumeStepUpProof(req), { ok: false, reason: 'step-up-required' });
});

test('should require step-up once before the first term.ctl acquire of each browser session', async () => {
  const clock = new Clock();
  clock.advance(1_700_000_000_000);
  const pg = createFakePgPool();
  const store = new PgStepUpJtiStore({ pool: pg.pool, now: () => clock.now() });
  const proofSource = new FakeProofSource();
  const gate = createStepUpGate({ proofSource, jtiStore: store, clock });

  const audit = new BrokerAudit({
    log: () => {},
    metric: () => {},
    audit: { isReady: () => true, append: () => Promise.resolve() },
  });
  const broker = new RemoteBroker(clock, audit, { stepUpGate: gate });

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

  const browserFrames: BrowserFrame[] = [];
  const browserSocket: BrokerSocket<BrowserFrame> = {
    write: (frame) => { browserFrames.push(frame); return true; },
    flush: () => Promise.resolve(),
    close: () => {},
  };
  const session: BrowserSession = {
    siteSessionId: 'site-1',
    expiresAt: clock.now() + 3_600_000,
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    userId: 'owner-1',
  };
  const browser = broker.connectBrowser(session, browserSocket)!;

  // Publish one operable session and open a terminal channel.
  const catPart = {
    v: 1 as const, s: 1, t: 'cat.snapshot.part' as const, ch: 1 as const, catSeq: 1, nodeId: 'ws-1', snapId: 's1', part: 0,
    rows: [{
      sid: 'sess-1', name: 'main', workspaceLabel: 'repo', cliHost: 'claude',
      workStatus: 'idle', terminalHost: 'h2a', updatedAt: '2026-12-05T19:00:00.000Z', operable: true,
    }],
  };
  const catEnd = {
    v: 1 as const, s: 2, t: 'cat.snapshot.end' as const, ch: 1 as const, catSeq: 2, nodeId: 'ws-1', snapId: 's1',
    partCount: 1, totalRows: 1, truncatedRows: 0,
  };
  trunk.receive(catPart, 260);
  trunk.receive(catEnd, 140);
  browser.receive({
    t: 'term.open', ch: 2, sid: 'sess-1', nodeId: 'ws-1', mode: 'observe',
    afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24,
  });
  const trunkCh = trunkFrames.findLast((f) => f.t === 'term.open')!.ch;
  trunk.receive({
    t: 'term.opened', ch: trunkCh, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    status: 'running', latestSeq: 0, gap: false, modePrefix: '',
    controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
  });

  const acquire = () => browser.receive({
    t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'acquire',
  });
  const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 10));

  // Without proof: refused with step-up-required; nothing forwarded to trunk.
  acquire();
  await flushAsync();
  const refusal1 = browserFrames.findLast((f) => f.t === 'term.ctl.state');
  assert.equal(refusal1?.t, 'term.ctl.state');
  assert.equal(refusal1.state, 'refused-step-up-required');
  assert.equal(refusal1.reason, 'step-up-required');
  assert.equal(trunkFrames.filter((f) => f.t === 'term.ctl').length, 0);

  // Wrong target: refused with step-up-target-mismatch.
  proofSource.put('site-1', {
    jti: jtiA, siteSessionId: 'site-1', userId: 'owner-1',
    purpose: 'operate-acquire', targetId: 'wrong-session', expiresAtMs: clock.now() + 60_000,
  });
  acquire();
  await flushAsync();
  const refusal2 = browserFrames.findLast((f) => f.t === 'term.ctl.state');
  assert.equal(refusal2?.t, 'term.ctl.state');
  assert.equal(refusal2.reason, 'step-up-target-mismatch');

  // Expired proof: refused with step-up-expired.
  proofSource.put('site-1', {
    jti: jtiA, siteSessionId: 'site-1', userId: 'owner-1',
    purpose: 'operate-acquire', targetId: 'site-1', expiresAtMs: clock.now() - 1,
  });
  acquire();
  await flushAsync();
  const refusal3 = browserFrames.findLast((f) => f.t === 'term.ctl.state');
  assert.equal(refusal3?.t, 'term.ctl.state');
  assert.equal(refusal3.reason, 'step-up-expired');

  // Valid proof: first acquire consumes jtiA and forwards term.ctl to trunk!
  proofSource.put('site-1', {
    jti: jtiA, siteSessionId: 'site-1', userId: 'owner-1',
    purpose: 'operate-acquire', targetId: 'site-1', expiresAtMs: clock.now() + 60_000,
  });
  acquire();
  await flushAsync();
  assert.equal(trunkFrames.filter((f) => f.t === 'term.ctl' && f.action === 'acquire').length, 1);
  trunk.receive({
    t: 'term.ctl.state', ch: trunkCh, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    state: 'granted', epoch: 1,
  });

  // Release and acquire a second time in the SAME browser session: NO second step-up needed!
  proofSource.clear('site-1');
  browser.receive({
    t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'release', epoch: 1,
  });
  acquire();
  await flushAsync();
  assert.equal(trunkFrames.filter((f) => f.t === 'term.ctl' && f.action === 'acquire').length, 2);

  // Logout clears session step-up state; a re-authenticated session reusing jtiA gets step-up-already-consumed!
  broker.logout('site-1');
  const browser2 = broker.connectBrowser({ ...session }, browserSocket)!;
  browser2.receive({
    t: 'term.open', ch: 2, sid: 'sess-1', nodeId: 'ws-1', mode: 'observe',
    afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24,
  });
  const trunkCh2 = trunkFrames.findLast((f) => f.t === 'term.open')!.ch;
  trunk.receive({
    t: 'term.opened', ch: trunkCh2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    status: 'running', latestSeq: 0, gap: false, modePrefix: '',
    controllerEpoch: 1, holderKind: 'none', size: { cols: 80, rows: 24 },
  });
  proofSource.put('site-1', {
    jti: jtiA, siteSessionId: 'site-1', userId: 'owner-1',
    purpose: 'operate-acquire', targetId: 'site-1', expiresAtMs: clock.now() + 60_000,
  });
  browser2.receive({
    t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'acquire',
  });
  await flushAsync();
  const refusal4 = browserFrames.findLast((f) => f.t === 'term.ctl.state');
  assert.equal(refusal4?.t, 'term.ctl.state');
  assert.equal(refusal4.reason, 'step-up-already-consumed');

  await broker.drain();
});
