import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { nameOf, podSpec } from './kube.mjs';
import { digestPattern, loadInstance, ReleaseError, requireRelease as need, target } from './verify.mjs';

const files = migrations => migrations.length ? ['migration.yaml', 'rollout.yaml'] : ['rollout.yaml'];
const documentsIn = text => text.split(/^---[ \t]*\r?$/m).filter(doc => doc.trim());
const renderer = 'apps/instance/deploy/render.mjs';
const publicReadsFile = 'apps/instance/deploy/public-reads/pages-public-content.v1.json';

function siteExample(source, tier) {
  const name = tier === 'preprod' ? 'preproduction' : 'production';
  const example = `apps/instance/examples/${name}.json`;
  try {
    const path = join(source, example);
    const text = readFileSync(path, 'utf8');
    const config = JSON.parse(text);
    const site = config.modules.find(module => module.id === 'site');
    if (Array.isArray(site?.hosts)) return { path, text, config, site };
  } catch {
    // Report the example path without exposing file contents.
  }
  throw new ReleaseError(`Cannot read site hosts from the pinned renderer example ${example}.`);
}

function checkPublicReads(folder, instance) {
  let options;
  try {
    // The pinned renderer writes the rollout as JSON documents separated by YAML markers.
    const objects = documentsIn(readFileSync(join(folder, 'rollout.yaml'), 'utf8')).map(doc => JSON.parse(doc));
    const deployment = objects.find(o => o.kind === 'Deployment' && nameOf(o) === instance.deployment);
    const name = podSpec(deployment).volumes.find(v => v.name === 'instance').configMap.name;
    const map = objects.find(o => o.kind === 'ConfigMap' && nameOf(o) === name);
    const config = JSON.parse(map.data['config.json']);
    options = config.modules.find(m => m.id === 'site')?.options;
  } catch {
    throw new ReleaseError('Cannot read the rendered site options to check PAGES_PUBLIC_READS_JSON.');
  }
  need(options && Object.hasOwn(options, 'PAGES_PUBLIC_READS_JSON'),
    'PAGES_PUBLIC_READS_JSON is required on the site module when the pinned source contains the public reads policy.');
}

// Preserve the exact config.json string. Older SQL manifests can also be YAML.
export async function readBundle(folder, kubectl, migrations) {
  const documents = [];
  for (const file of files(migrations)) {
    const yaml = readFileSync(join(folder, file), 'utf8');
    for (const input of documentsIn(yaml)) {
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
    const { publicPages, ownDomains } = target(instance, tier);
    need(digestPattern.test(digest), 'Expected a pinned digest.');
    const info = lstatSync(values);
    need(info.isFile() && !(info.mode & 0o077), 'Expected private renderer settings.');
    const example = publicPages && siteExample(source, tier);
    if (example && equal(example.site.hosts, publicPages.hosts)) {
      const input = JSON.parse(readFileSync(values, 'utf8'));
      input.PAGES_REPORT_CONTACT = publicPages.options.PAGES_REPORT_CONTACT;
      const path = join(source, renderer);
      // Older renderers reject settings outside their list of accepted keys.
      if (tier === 'preprod' && ownDomains && lstatSync(path, { throwIfNoEntry: false }) &&
          /['"]PAGES_OWN_DOMAINS['"]/.test(readFileSync(path, 'utf8'))) {
        input.PAGES_OWN_DOMAINS = ownDomains;
      }
      writeFileSync(values, JSON.stringify(input));
    }
    const requiresPublicReads = lstatSync(join(source, publicReadsFile), { throwIfNoEntry: false });
    mkdirSync(folder, { mode: 0o700 });
    const production = tier === 'prod' ? example : undefined;
    try {
      if (production) {
        // Both pinned renderers read the limit from the example and reject it in values.json.
        production.site.options.PAGES_MAX_PAGES_PER_USER = '1000';
        writeFileSync(production.path, JSON.stringify(production.config));
      }
      run(process.execPath, [renderer, '--tier', tier, '--digest', digest,
        '--values', values, '--out', folder], { cwd: source, stdio: 'ignore', env: {} });
    } finally {
      if (production) writeFileSync(production.path, production.text);
    }
    for (const file of files(instance.migrations)) {
      const output = lstatSync(join(folder, file));
      need(output.isFile() && output.size && !(output.mode & 0o077), 'Expected private render files.');
    }
    if (requiresPublicReads) checkPublicReads(folder, instance);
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
