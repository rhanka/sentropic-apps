import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { expiryValues } from './instances/pages-remote.mjs';
import { validateBundle } from './release.mjs';
import { readBundle, stage } from './render.mjs';
import { loadInstance, ReleaseError, requireRelease as need } from './verify.mjs';

// Verify the pinned renderer before either environment is opened. The two
// migration YAML documents use the same parser as the workflow contract tests.
export async function checkProduction(instance, digest, source, root, run) {
  const work = mkdtempSync(join(root, 'production-render-'));
  try {
    const owner = randomUUID();
    const values = { REMOTE_OWNER_USER_ID: owner, REMOTE_AUTH_ALLOWED_USER_IDS: owner,
      REMOTE_PINNED_NODE_ID: randomUUID(), REMOTE_UTC_ERROR_BOUND_MS: '200',
      ...expiryValues(instance.prod.writeExpiry, Date.now()) };
    writeFileSync(join(work, 'values.json'), JSON.stringify(values), { mode: 0o600 });
    stage(instance, 'prod', digest, source, work, run);
    const require = createRequire(resolve('.tmp/repo-lint/package.json'));
    const decode = (_, yaml) => JSON.stringify(require('yaml').parse(yaml));
    const objects = await readBundle(join(work, 'config'), decode, instance.migrations);
    validateBundle(objects, instance, 'prod', instance.image.repository + '@' + digest, values, Date.now());
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (process.argv[1]?.endsWith('/check-production.mjs')) {
  try {
    const { INSTANCE, VERIFIED_DIGEST, KUBE_CONFIG_DATA_APPS, KUBECONFIG } = process.env;
    need(!KUBE_CONFIG_DATA_APPS && !KUBECONFIG, 'Expected a credential-free renderer.');
    await checkProduction(await loadInstance(INSTANCE), VERIFIED_DIGEST, resolve('.tmp/sentropic'), resolve('.tmp'));
    console.log('Production render and bundle validation passed with synthetic settings.');
  } catch (error) {
    console.error(error instanceof ReleaseError ? error.message : 'Offline production render or bundle validation failed.');
    process.exitCode = 1;
  }
}
