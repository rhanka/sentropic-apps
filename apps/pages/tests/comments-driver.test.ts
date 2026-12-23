import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { noteFailure, retryRead } from '../server/comments/read-retry.ts';
import { createCommentsPgDriver, createDriverWithPool } from '../server/comments/driver.ts';
import type { CommentsPgPool, CommentsPgClient } from '../server/comments/driver.ts';

const fakePool = (client: CommentsPgClient, onControl?: (q: string[]) => void): CommentsPgPool => ({
  connect: async () => client,
  query: async (text: string) => { onControl?.([text]); return { rows: [] }; },
  end: async () => {},
});

const fakeClient = (query: CommentsPgClient['query']): CommentsPgClient & { queries: string[]; released: unknown } => {
  const c = { processID: 7, queries: [] as string[], released: undefined as unknown,
    query: async (text: string, values?: readonly unknown[]) => { c.queries.push(text); return query(text, values); },
    release: (destroy?: boolean) => { c.released = destroy ?? false; } };
  return c;
};

test('an expired deadline rolls back and releases the session', async () => {
  const cancels: string[] = [];
  const client = fakeClient(async () => { await new Promise((r) => setTimeout(r, 60)); return { rows: [] }; });
  const driver = createDriverWithPool(fakePool(client), () => fakePool(client, (q) => cancels.push(...q)));
  await assert.rejects(driver.transaction({ isolation: 'serializable', readOnly: false, deadlineMs: 10 }, (s) => s.execute({ text: 'SELECT 1', values: [] })), /deadline expired/);
  assert.ok(client.queries.includes('ROLLBACK'));
  assert.equal(client.released, true);
  assert.ok(cancels.some((q) => q.includes('pg_cancel_backend')));
});

test('a failed commit reports an unknown outcome', async () => {
  const client = fakeClient(async (text: string) => { if (text === 'COMMIT') throw new Error('connection lost'); return { rows: [] }; });
  const driver = createDriverWithPool(fakePool(client), () => fakePool(client));
  const error = await driver.transaction({ isolation: 'serializable', readOnly: false, deadlineMs: 5000 }, async () => 'ok').catch((e: unknown) => e);
  assert.equal((error as { phase?: string }).phase, 'commit');
  assert.equal((error as { outcome?: string }).outcome, 'unknown');
  assert.ok(client.queries.includes('ROLLBACK'));
  assert.equal(client.released, false);
});

test('live PostgreSQL 17 round-trip over DATABASE_URL', { skip: process.env.DATABASE_URL ? false : 'needs DATABASE_URL' }, async () => {
  const { driver, close } = createCommentsPgDriver(process.env.DATABASE_URL);
  try {
    const out = await driver.transaction({ isolation: 'serializable', readOnly: true, deadlineMs: 5000 }, (s) => s.execute({ text: 'SELECT 1 AS one', values: [] }));
    assert.equal(out.rows[0]?.['one'], 1);
  } finally { await close(); }
});

test('a read that ran out of time in PostgreSQL is made again, wherever the deadline fell',
  { skip: process.env.DATABASE_URL ? false : 'needs DATABASE_URL', timeout: 60_000 }, async (t) => {
    const { driver, close } = createCommentsPgDriver(process.env.DATABASE_URL);
    const log = t.mock.method(console, 'error', () => undefined);
    type Session = Parameters<Parameters<typeof driver.transaction>[1]>[0];
    const moments: Record<string, (session: Session) => Promise<unknown>> = {
      'during a query': (session) => session.execute({ text: 'SELECT pg_sleep(2)', values: [] }),
      'between two queries': async (session) => { await delay(200); return session.execute({ text: 'SELECT 1', values: [] }); },
      'after the last query': async (session) => { await session.execute({ text: 'SELECT 1', values: [] }); await delay(200); },
    };
    const readOf = (operation: (session: Session) => Promise<unknown>, slow: number) => {
      let runs = 0;
      const read = async () => {
        runs += 1;
        try {
          await noteFailure(() => driver.transaction({ isolation: 'serializable', readOnly: false, deadlineMs: 100 },
            runs <= slow ? operation : async () => undefined));
          return new Response();
        } catch (error) {
          const { constructor, message, code, condition } = error as Error & { code?: string; condition?: string };
          t.diagnostic(`${constructor.name} code=${code} condition=${condition} ${message}`);
          return new Response(null, { status: 503 });
        }
      };
      return { read, runs: () => runs };
    };
    try {
      for (const [moment, operation] of Object.entries(moments)) {
        const once = readOf(operation, 1);
        assert.equal((await retryRead(once.read)).status, 200, moment);
        assert.equal(once.runs(), 2, moment);
        const always = readOf(operation, 9);
        assert.equal((await retryRead(always.read)).status, 503, moment);
        assert.equal(always.runs(), 3, moment);
        const { sqlState, condition } = JSON.parse(String(log.mock.calls.at(-1)?.arguments[0]));
        assert.ok(sqlState === '57014' || condition === 'timeout', `the log says why: ${moment}`);
      }
    } finally { await close(); }
  });

test('a COMMIT that ends after the deadline keeps its unknown outcome', async () => {
  const client = fakeClient(async (text: string) => { if (text === 'COMMIT') await delay(60); return { rows: [] }; });
  const driver = createDriverWithPool(fakePool(client), () => fakePool(client));
  const error = await driver.transaction({ isolation: 'serializable', readOnly: false, deadlineMs: 20 }, async () => 'ok').catch((e: unknown) => e);
  assert.deepEqual([(error as { phase?: string }).phase, (error as { outcome?: string }).outcome], ['commit', 'unknown']);
});
