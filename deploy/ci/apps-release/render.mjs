import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { digestPattern, loadInstance, ReleaseError, requireRelease as need, target } from './verify.mjs';

const files = migrations => migrations.length ? ['migration.yaml', 'rollout.yaml'] : ['rollout.yaml'];

function siteHosts(source, tier) {
  const name = tier === 'preprod' ? 'preproduction' : 'production';
  const example = `apps/instance/examples/${name}.json`;
  try {
    const { modules } = JSON.parse(readFileSync(join(source, example), 'utf8'));
    const hosts = modules.find(module => module.id === 'site')?.hosts;
    if (Array.isArray(hosts)) return hosts;
  } catch {
    // Report the example path without exposing file contents.
  }
  throw new ReleaseError(`Cannot read site hosts from the pinned renderer example ${example}.`);
}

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
    const { publicPages } = target(instance, tier);
    need(digestPattern.test(digest), 'Expected a pinned digest.');
    const info = lstatSync(values);
    need(info.isFile() && !(info.mode & 0o077), 'Expected private renderer settings.');
    if (publicPages && equal(siteHosts(source, tier), publicPages.hosts)) {
      const input = JSON.parse(readFileSync(values, 'utf8'));
      input.PAGES_REPORT_CONTACT = publicPages.options.PAGES_REPORT_CONTACT;
      writeFileSync(values, JSON.stringify(input));
    }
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
  main().catch(error => {
    if (error instanceof ReleaseError) console.error(error.message);
    console.error('Pinned renderer failed. Serving deployments untouched.');
    process.exitCode = 1;
  });
}
