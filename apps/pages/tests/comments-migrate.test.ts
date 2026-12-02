import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createCommentsPgDriver } from '../server/comments/driver.ts';
import { COMMENTS_LAYOUT, applyCommentsMigrations, commentsHostIdentity } from '../server/comments/migrate.ts';
import { readReceipts, type HostSession } from '../server/v1/migrations/host-history.ts';
import { buildInstallScript } from '../server/v1/migrations/runner.ts';

const requireNested = createRequire(new URL('../server/comments/package.json', import.meta.url).href);
interface RawPool { query(text: string): Promise<unknown>; end(): Promise<void>; }

test('comments layout matches CP0 D6 and the host migration creates both schemas', () => {
  assert.equal(COMMENTS_LAYOUT.dataSchema, 'cluster_mesh');
  assert.equal(COMMENTS_LAYOUT.projectionSchemas.comments, 'cluster_mesh');
  assert.equal(COMMENTS_LAYOUT.outboxSchema, 'cluster_mesh_outbox');
  const sql = readFileSync(new URL('../server/v1/migrations/0003_comments_layout.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE SCHEMA IF NOT EXISTS cluster_mesh;/);
  assert.match(sql, /CREATE SCHEMA IF NOT EXISTS cluster_mesh_outbox;/);
  const host = commentsHostIdentity();
  assert.equal(host.id, 'pages_app/0003_comments_layout.sql');
  assert.match(host.checksum, /^[0-9a-f]{64}$/);
});

test('live PostgreSQL 17 writes one receipt per asset, a second run writes none', { skip: process.env.DATABASE_URL ? false : 'needs DATABASE_URL' }, async () => {
  const { Pool } = requireNested('pg') as { Pool: new (options: unknown) => RawPool };
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 2000 });
  try {
    const sqlOf = (filename: string): string => readFileSync(new URL(`../server/v1/migrations/${filename}`, import.meta.url), 'utf8');
    const entries = ['0001_ledger.sql', '0002_receipts.sql', '0003_comments_layout.sql'].map((filename) => ({ filename, sql: sqlOf(filename) }));
    await pool.query(sqlOf('0001_ledger.sql'));
    await pool.query(buildInstallScript('pages_app', entries));
    const { driver, close } = createCommentsPgDriver(process.env.DATABASE_URL);
    try {
      const count = (): Promise<number> => driver.transaction(
        { isolation: 'serializable', readOnly: true, deadlineMs: 10000 },
        (s) => readReceipts(s as unknown as HostSession).then((r) => r.length),
      );
      await applyCommentsMigrations(driver);
      assert.equal(await count(), 14);
      await applyCommentsMigrations(driver);
      assert.equal(await count(), 14);
    } finally { await close(); }
  } finally { await pool.end(); }
});
