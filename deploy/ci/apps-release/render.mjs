import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { digestPattern, loadInstance, requireRelease as need, target } from './verify.mjs';

const files = migrations => migrations.length ? ['migration.yaml', 'rollout.yaml'] : ['rollout.yaml'];

// Preserve the exact config.json string. Older SQL manifests can also be YAML.
export async function readBundle(folder, kubectl, migrations) {
  const documents = [];
  for (const file of files(migrations)) {
    const yaml = readFileSync(join(folder, file), 'utf8');
    for (const input of yaml.split(/^---[ \t]*\r?$/m).filter(doc => doc.trim())) {
      const json = input.trimStart().startsWith('{') ? input :
        await kubectl(['create', '--dry-run=client', '--validate=false', '-f', '-', '-o', 'json'], input);
      documents.push(JSON.parse(json));
    }
  }
  return documents;
}

export function stage(instance, tier, digest, source, work, run = execFileSync) {
  const values = resolve(work, 'values.json');
  const folder = resolve(work, 'config');
  try {
    target(instance, tier);
    need(digestPattern.test(digest), 'Expected a pinned digest.');
    const info = lstatSync(values);
    need(info.isFile() && !(info.mode & 0o077), 'Expected private renderer settings.');
    mkdirSync(folder, { mode: 0o700 });
    run(process.execPath, ['apps/instance/deploy/render.mjs', '--tier', tier, '--digest', digest,
      '--values', values, '--out', folder], { cwd: source, stdio: 'ignore', env: {} });
    for (const file of files(instance.migrations)) {
      const output = lstatSync(join(folder, file));
      need(output.isFile() && output.size && !(output.mode & 0o077), 'Expected private render files.');
    }
  } finally {
    rmSync(values, { force: true });
  }
}

async function main() {
  process.umask(0o077);
  const [, , name, tier, work] = process.argv;
  need(!process.env.KUBE_CONFIG_DATA_APPS && !process.env.KUBECONFIG, 'Expected a credential-free renderer.');
  stage(await loadInstance(name), tier, process.env.VERIFIED_DIGEST, resolve('.tmp/sentropic'), work);
}

if (process.argv[1]?.endsWith('/render.mjs')) {
  main().catch(() => {
    console.error('Pinned renderer failed. Serving deployments untouched.');
    process.exitCode = 1;
  });
}
