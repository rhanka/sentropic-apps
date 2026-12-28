import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { digestPattern, loadInstance, requireRelease as need, target } from './verify.mjs';

const files = (folder, migrations) => migrations.length || existsSync(join(folder, 'migration.yaml')) ?
  ['migration.yaml', 'rollout.yaml'] : ['rollout.yaml'];

// The private folder is the only handoff between rendering and deployment.
// Decode the pinned renderer's YAML locally with the same kubectl as admission.
export async function readBundle(folder, kubectl, migrations) {
  const documents = [];
  for (const file of files(folder, migrations)) {
    const yaml = readFileSync(join(folder, file), 'utf8');
    for (const input of yaml.split(/^---[ \t]*\r?$/m).filter(doc => doc.trim())) {
      const json = await kubectl(['create', '--dry-run=client', '--validate=false', '-f', '-', '-o', 'json'], input);
      documents.push(JSON.parse(json));
    }
  }
  return documents;
}

// A data-only instance points at a rendered folder in the pinned checkout.
// A transitional renderer can supply that folder from live settings instead.
export async function stage(instance, tier, digest, source, work) {
  const config = target(instance, tier);
  need(config.folder || instance.render, 'The upstream instance renderer is not available.');
  const input = config.folder ?? await instance.render({
    tier, digest, source,
    values: JSON.parse(readFileSync(join(work, 'values.json'), 'utf8')),
    env: { HOME: process.env.HOME, PATH: work + ':' + process.env.PATH, TMPDIR: work },
  });
  const folder = join(work, 'config');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  for (const file of files(resolve(source, input), instance.migrations)) {
    const path = realpathSync(resolve(source, input, file));
    need(path.startsWith(realpathSync(source) + '/'), 'Configuration must come from the verified checkout.');
    copyFileSync(path, join(folder, file));
  }
}

async function main() {
  process.umask(0o077);
  const [, , name, tier, work] = process.argv;
  const digest = process.env.VERIFIED_DIGEST;
  need(digestPattern.test(digest) && !process.env.KUBE_CONFIG_DATA_APPS && !process.env.KUBECONFIG,
    'Expected a pinned digest and a credential-free renderer.');
  await stage(await loadInstance(name), tier, digest, resolve('.tmp/sentropic'), work);
}

if (process.argv[1]?.endsWith('/render.mjs')) {
  main().catch(() => {
    console.error('Pinned renderer failed. Serving deployments untouched.');
    process.exitCode = 1;
  });
}
