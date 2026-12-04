import type { Pool } from 'pg';
import { importV0Pages, prepareV0Import } from '../../../server/v1/import-v0/import.ts';
import { inventoryV0Pages, sha256 } from '../../../server/v1/import-v0/inventory.ts';
import { FakeS3Store } from './s3.ts';

export async function importEmptyPreprod(pool: Pool) {
  const source = new FakeS3Store();
  const prefix = 'preprod';
  await prepareV0Import(pool);
  const manifest = await inventoryV0Pages(source, prefix);
  await importV0Pages({
    pool, scope: 'pages-preprod', source, prefix, manifest, dryRun: false,
    blobs: { getBlob: async () => undefined, putBlob: async () => { throw new Error('Unexpected blob in empty import'); } },
  });
  return sha256(JSON.stringify([manifest, []]));
}
