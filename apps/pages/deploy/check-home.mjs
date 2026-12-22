// Runs inside a Pages pod, with that pod's own settings (commands in MOVE.md):
//   kubectl exec -i deploy/pages -- node --input-type=module - on remote < check-home.mjs
// Arguments: the expected PAGES_ARTIFACTS mode and the expected database name.
// Prints one yes or no per check, never a value. Every query runs read-only.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** A refusal whose text is written here, so it is safe to print. */
class No extends Error {}
const refuse = (reason) => { throw new No(reason); };

const publishedFile = `SELECT b.digest FROM artifacts.artifacts a
  JOIN artifacts.artifact_current c ON c.artifact_id = a.id
  JOIN artifacts.blob_ref_holders h ON h.holder = c.release_id::text
  JOIN artifacts.blobs b ON b.digest = h.digest AND b.storage_scope_id = a.storage_scope_id
  WHERE a.storage_scope_id = $1 AND a.terminal_deleted_at IS NULL AND b.placement = 'object'
  ORDER BY b.size, b.digest LIMIT 1`;

export async function checkHome({ env, root, mode, database, print = console.log, Client }) {
  const load = (path) => import(pathToFileURL(join(root, path)).href);
  const require = createRequire(join(root, 'package.json'));
  const { artifactStorageEnv: storage, policyRevision } = await load('server/v1/artifacts.ts');
  const { approvedImportQuery, approvedV0Import } = await load('server/v1/cutover.ts');
  const scope = env.PUBLIC_URL === 'https://pages.sent-tech.ca' ? 'pages-prod' : 'pages-preprod';
  let failed = false;
  let client;
  let digest;

  async function check(name, run) {
    try {
      await run();
      print(`${name}: yes`);
    } catch (error) {
      failed = true;
      print(`${name}: no (${error instanceof No ? error.message : 'refused or not reachable'})`);
    }
  }
  const connected = () => client ?? refuse('no database');

  await check('settings', () => {
    const required = ['PUBLIC_URL', 'OIDC_ISSUER', 'SESSION_ENCRYPTION_KEY', 'READER_TICKET_HMAC_KEY', 'ADMIN_EMAILS',
      'DATABASE_URL', 'PAGES_SESSION_DATABASE_URL', 'COMMENTS_CURSOR_KEY', 'PAGES_V0_IMPORT_DIGEST',
      'PAGES_V0_IMPORT_COMPLETION_ID', ...Object.values(storage)];
    const missing = required.filter((name) => !env[name]);
    if (missing.length) refuse('missing ' + missing.join(', '));
    if (env.PAGES_ARTIFACTS !== mode) refuse('PAGES_ARTIFACTS is not in the expected mode');
    if (env.PAGES_COMMENTS !== 'on') refuse('PAGES_COMMENTS is not on');
    if (env.PAGES_SESSION_DATABASE_URL !== env.DATABASE_URL) refuse('the two database settings differ');
    if (!approvedV0Import(env)) refuse('the import settings are malformed');
  });

  await check('database', async () => {
    if (!env.DATABASE_URL) refuse('missing DATABASE_URL');
    const opening = new (Client ?? require('pg').Client)({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: 5000, query_timeout: 15_000 });
    opening.on('error', () => {});
    try {
      await opening.connect();
      await opening.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const { rows } = await opening.query('SELECT current_database() AS name');
      if (rows[0].name !== database) refuse('not the expected database');
      client = opening;
    } finally {
      if (!client) await opening.end().catch(() => {});
    }
  });

  // A failed statement would abort the shared transaction, so each check gets a savepoint.
  const reading = (run) => async () => {
    await connected().query('SAVEPOINT home');
    try { await run(); } finally { await client.query('ROLLBACK TO SAVEPOINT home').catch(() => {}); }
  };

  await check('import record', reading(async () => {
    const approval = approvedV0Import(env) ?? refuse('the import settings are malformed');
    const { rowCount } = await client.query(approvedImportQuery,
      [scope, policyRevision, approval.digest, approval.completionId]);
    if (!rowCount) refuse('no matching record');
  }));

  // Pages starts and says ready even when it refuses this structure, so ask here.
  await check('comments tables', reading(async () => {
    const { COMMENTS_LAYOUT, commentsHostHistory } = await load('server/comments/migrate.ts');
    const { loadPgAssets, verifyPgInstallation } = await load('node_modules/@sentropic/cluster-mesh/dist/storage/postgres/index.js');
    const session = { execute: ({ text, values }) => client.query(text, values) };
    await verifyPgInstallation(session, COMMENTS_LAYOUT, await loadPgAssets({ comments: true }), commentsHostHistory());
  }));

  await check('published file', reading(async () => {
    digest = (await client.query(publishedFile, [scope])).rows[0]?.digest;
    if (!/^sha256:[0-9a-f]{64}$/.test(digest ?? '')) refuse('none found in the database');
  }));

  for (const key of ['writer', 'reader']) {
    await check(`storage, ${key} key`, async () => {
      if (!digest) refuse('no published file to read');
      if (Object.values(storage).some((name) => !env[name])) refuse('missing settings');
      const { GetObjectCommand, S3Client } = require('@aws-sdk/client-s3');
      const s3 = new S3Client({
        endpoint: env[storage.endpoint], region: env[storage.region], forcePathStyle: true, maxAttempts: 2,
        requestHandler: { connectionTimeout: 3000, requestTimeout: 15_000, throwOnRequestTimeout: true },
        credentials: { accessKeyId: env[storage[key + 'Key']], secretAccessKey: env[storage[key + 'Secret']] },
      });
      try {
        const { Body } = await s3.send(new GetObjectCommand({ Bucket: env[storage.bucket],
          Key: `artifacts/${scope}/blobs/sha256/${digest.slice('sha256:'.length)}` }));
        const hash = createHash('sha256').update(await Body.transformToByteArray()).digest('hex');
        if ('sha256:' + hash !== digest) refuse('the bytes do not match their fingerprint');
      } finally { s3.destroy(); }
    });
  }

  await check('login service', async () => {
    const issuer = (env.OIDC_ISSUER ?? '').replace(/\/$/, '');
    const response = await fetch(issuer + '/.well-known/openid-configuration', {
      redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (!response.ok || (await response.json()).issuer !== issuer) refuse('unexpected answer');
  });

  await client?.query('ROLLBACK').catch(() => {});
  await client?.end().catch(() => {});
  print(`home: ${failed ? 'no' : 'yes'}`);
  return !failed;
}

if (process.argv[1] === '-') {
  const [mode, database] = process.argv.slice(2);
  if (!['on', 'readonly'].includes(mode) || !database) {
    console.log('home: no (usage: - <on|readonly> <database>)');
    process.exitCode = 2;
  } else {
    // The joint image keeps Pages in /srv/pages; today's image starts in the Pages folder.
    const root = existsSync('/srv/pages/package.json') ? '/srv/pages' : process.cwd();
    const ok = await checkHome({ env: process.env, root, mode, database }).catch(() => {
      console.log('home: no (this pod does not hold the Pages program)');
      return false;
    });
    process.exitCode = ok ? 0 : 1;
  }
}
