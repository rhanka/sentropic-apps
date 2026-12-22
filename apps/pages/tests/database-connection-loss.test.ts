// PostgreSQL can end a connection at any time: a restart, or a transaction that stays
// idle too long (25P03). An 'error' event without a listener is an uncaught exception:
// it stops Pages, and it fails these tests.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { createPagesServer } from '../server/app.ts';
import { createCommentsPgDriver } from '../server/comments/driver.ts';
import { transaction } from '../server/v1/sharing.ts';
import { importEmptyPreprod } from './fixtures/v0/empty-import.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { client, cookie, rawBase, signIn, site } from './fixtures/v0/server-http.ts';

const databaseUrl = process.env.DATABASE_URL;
const live = { skip: databaseUrl ? false : 'needs DATABASE_URL', timeout: 60_000 };

// Every pool that the program opens, whichever file opens it.
function recordPools(t: TestContext) {
  const { Pool } = pg;
  const pools: pg.Pool[] = [];
  pg.Pool = class extends Pool {
    constructor(options?: pg.PoolConfig) { super(options); pools.push(this); }
  } as typeof pg.Pool;
  t.after(() => { pg.Pool = Pool; });
  return pools;
}

// PostgreSQL ends the transaction of this client, which nobody has given back to its pool.
async function lose(borrowed: pg.PoolClient, query = borrowed.query.bind(borrowed)) {
  // Not events.once(): it would add the missing 'error' listener.
  const ended = new Promise<void>((resolve) => { borrowed.once('end', () => resolve()); });
  await query("SET LOCAL idle_in_transaction_session_timeout = '50ms'");
  // Without a listener, pg throws before it announces the end.
  await Promise.race([ended, delay(2000, undefined, { ref: false })]);
}

async function survivesLoss(pool: pg.Pool) {
  await assert.rejects(transaction(pool, async (borrowed) => {
    await lose(borrowed);
    return borrowed.query('SELECT 1');
  }), /not queryable/);
  assert.equal((await transaction(pool, (borrowed) => borrowed.query('SELECT 1 AS one'))).rows[0].one, 1);
}

test('no pool of the server stops the process when a borrowed connection is lost', live, async (t) => {
  // Last opened, first closed. A hook of its own for each would run in the other order.
  const stops: (() => Promise<unknown>)[] = [];
  t.after(async () => { for (const stop of stops.reverse()) await stop(); });
  const url = new URL(databaseUrl!);
  const admin = new pg.Pool({ connectionString: url.href });
  stops.push(() => admin.end());
  const name = 'loss_' + randomUUID().replaceAll('-', '');
  await admin.query(`CREATE DATABASE ${name}`);
  stops.push(() => admin.query(`DROP DATABASE ${name} WITH (FORCE)`));
  url.pathname = '/' + name;
  const setup = new pg.Pool({ connectionString: url.href });
  const importEnv = await importEmptyPreprod(setup).finally(() => setup.end());
  const idp = await startFakeIdp(t, site);
  const session = new URL(url);
  session.searchParams.set('application_name', 'sessions');

  const pools = recordPools(t);
  const server = createPagesServer({ log: () => undefined, env: {
    PAGES_ARTIFACTS: 'on', DATABASE_URL: url.href, PAGES_SESSION_DATABASE_URL: session.href, ...importEnv,
    PAGES_COMMENTS: 'on', COMMENTS_CURSOR_KEY: '03'.repeat(32), PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: idp.issuer,
    PAGES_V1_S3_ENDPOINT: 'http://127.0.0.1:1', PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
    PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_READER_ACCESS_KEY: 'reader',
    PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-signing-test-value', PAGES_V1_S3_READER_SECRET_KEY: 'reader-signing-test-value',
    SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
  } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  stops.push(async () => { const closed = once(server, 'close'); server.close(); server.closeAllConnections(); await closed; });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const call = client(address.port);
  assert.equal((await call('/readyz')).status, 200);

  assert.equal(pools.length, 3, 'content, sessions and comments');
  for (const pool of pools) await survivesLoss(pool);

  // The same loss inside a request: the sign-in records the visitor in a transaction.
  const authorize = (to: URL) => idp.authorize(to, { claims: { sub: 'visitor', email: 'visitor@example.test', name: 'Visitor' } });
  const content = pools.find((pool) => pool.options.connectionString === url.href && pool.options.max === 8)!;
  const connect = content.connect;
  content.connect = async function (this: pg.Pool, callback?: unknown) {
    if (callback) return Reflect.apply(connect, this, [callback]);
    content.connect = connect;
    const borrowed = await (connect as () => Promise<pg.PoolClient>).call(this);
    const query = borrowed.query;
    borrowed.query = (async (...args: unknown[]) => {
      borrowed.query = query;
      const result = await Reflect.apply(query, borrowed, args);
      await lose(borrowed);
      return result;
    }) as typeof query;
    return borrowed;
  } as typeof connect;
  const login = await call('/auth/login');
  const callback = await authorize(new URL(login.headers.location!));
  const refused = await call(callback.pathname + callback.search, { headers: { Cookie: cookie(login.headers, '__Host-pages_preauth') } });
  assert.equal(content.connect, connect, 'the sign-in borrowed the connection that was lost');
  assert.ok(refused.status >= 500, String(refused.status));
  assert.doesNotMatch(refused.body, /idle|terminat|queryable|postgres/i);
  assert.ok(await signIn(call, authorize));
  assert.equal((await call('/readyz')).status, 200);
});

test('the comments driver survives a transaction that a blocked event loop leaves idle', live, async (t) => {
  const pools = recordPools(t);
  const { driver, close } = createCommentsPgDriver(databaseUrl);
  t.after(close);
  const options = { isolation: 'serializable', readOnly: true, deadlineMs: 5000 } as const;
  await assert.rejects(driver.transaction(options, async (session) => {
    await session.execute({ text: "SELECT set_config('idle_in_transaction_session_timeout', '100ms', true)", values: [] });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    return session.execute({ text: 'SELECT 1', values: [] });
  }), { code: '25P03' });
  const one = await driver.transaction(options, (session) => session.execute({ text: 'SELECT 1 AS one', values: [] }));
  assert.equal(one.rows[0]?.['one'], 1);

  // An expired deadline opens the second pool, which cancels the query.
  await assert.rejects(driver.transaction({ ...options, deadlineMs: 100 },
    (session) => session.execute({ text: 'SELECT pg_sleep(30)', values: [] })));
  assert.equal(pools.length, 2, 'main and control');
  for (const pool of pools) await survivesLoss(pool);
});

test('the comments driver replaces idle connections that the server ends', live, async (t) => {
  const url = new URL(databaseUrl!);
  const name = 'pages-comments-' + randomUUID();
  url.searchParams.set('application_name', name);
  const errors = t.mock.method(console, 'error', () => undefined);
  const logs = () => errors.mock.calls.map((call) => call.arguments as unknown[]);
  const { driver, close } = createCommentsPgDriver(url.href);
  t.after(close);
  const admin = new pg.Pool({ connectionString: databaseUrl });
  t.after(() => admin.end());
  const options = { isolation: 'serializable', readOnly: true, deadlineMs: 5000 } as const;
  await assert.rejects(driver.transaction({ ...options, deadlineMs: 100 },
    (session) => session.execute({ text: 'SELECT pg_sleep(30)', values: [] })));
  const readOne = async () => (await driver.transaction(options, (session) =>
    session.execute({ text: 'SELECT 1 AS one', values: [] }))).rows[0]?.['one'];
  assert.equal(await readOne(), 1);
  const { rowCount } = await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1', [name]);
  assert.equal(rowCount, 2, 'main and control');
  for (let i = 0; i < 100 && logs().length < 2; i += 1) await delay(20);
  // One line per connection: no address, credential or content.
  assert.deepEqual(logs(), Array(2).fill(['Pages comments database connection failed']));
  assert.equal(await readOne(), 1);
});
