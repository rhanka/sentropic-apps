// CP1b: host migration for the comments store, over canonical core + comment assets.
import { readFileSync } from 'node:fs';
import { applyPgMigrations, loadPgAssets } from '@sentropic/cluster-mesh/storage/postgres';
import type { InjectedPgDriver, PgHostHistory, PgLayout, PgMigrationReceipt, PgSession } from '@sentropic/cluster-mesh/storage/postgres';
import { appendReceipt, readReceipts, type HostSession } from '../v1/migrations/host-history.ts';
import { sha256Hex } from '../v1/migrations/runner.ts';

// CP0 D6: two schemas, no "v0" name so v1 reuses the same database.
export const COMMENTS_LAYOUT: PgLayout = Object.freeze({
  dataSchema: 'cluster_mesh',
  projectionSchemas: Object.freeze({ comments: 'cluster_mesh' }),
  outboxSchema: 'cluster_mesh_outbox',
});

export const COMMENTS_HOST_FILE = '0003_comments_layout.sql';

export function commentsHostIdentity(): { id: string; checksum: string } {
  const sql = readFileSync(new URL('../v1/migrations/0003_comments_layout.sql', import.meta.url), 'utf8');
  return { id: `pages_app/${COMMENTS_HOST_FILE}`, checksum: sha256Hex(sql) };
}

const asHost = (session: PgSession): HostSession => session as unknown as HostSession;

// The receipts table keys per-chain order, so (asset_order, id) interleaves the
// core and comment chains while comments/001 requires core/006. Present the
// chronological application order the module checks (guide: read in order).
const inApplicationOrder = <T extends { id: string; requires: readonly string[] }>(rows: readonly T[]): T[] => {
  const seen = new Set<string>();
  let rest = [...rows];
  const ordered: T[] = [];
  while (rest.length) {
    const ready = rest.filter((row) => row.requires.every((id) => seen.has(id))).sort((a, b) => (a.id < b.id ? -1 : 1));
    if (!ready.length) throw new Error('Pages comments receipts have an unorderable dependency');
    for (const row of ready) { seen.add(row.id); ordered.push(row); }
    const done = new Set(ready.map((row) => row.id));
    rest = rest.filter((row) => !done.has(row.id));
  }
  return ordered;
};

// CP1c: the same receipts history the open verifies the installation against.
export const commentsHostHistory = (): PgHostHistory => ({
  read: async (session) => inApplicationOrder((await readReceipts(asHost(session))).map((row) => ({ ...row, schemaRole: row.schemaRole ?? undefined }))) as unknown as readonly PgMigrationReceipt[],
  complete: (session, receipt) => appendReceipt(asHost(session), receipt),
});

export async function applyCommentsMigrations(driver: InjectedPgDriver, deadlineMs = 30000): Promise<void> {
  const assets = await loadPgAssets({ comments: true });
  const history: PgHostHistory = {
    read: async (session) => {
      const rows = await readReceipts(asHost(session));
      return inApplicationOrder(rows.map((row) => ({ ...row, schemaRole: row.schemaRole ?? undefined }))) as unknown as readonly PgMigrationReceipt[];
    },
    complete: (session, receipt) => appendReceipt(asHost(session), receipt),
  };
  const host = commentsHostIdentity();
  await driver.transaction({ isolation: 'serializable', readOnly: false, deadlineMs }, async (session) => {
    await session.execute({ text: `SELECT pg_advisory_xact_lock(hashtext('pages_app/pages_app'))`, values: [] });
    await applyPgMigrations(session, COMMENTS_LAYOUT, assets, history, host);
  });
}
