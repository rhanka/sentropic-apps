import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const digestPattern = /^sha256:(?!0{64}$)[a-f0-9]{64}$/;
export const serverImage = { source: 'api', repository: 'ghcr.io/rhanka/sentropic-api' };
export const eligible = instance => instance.image.production === true && instance.host?.logFormatConfirmed === true;
const commitPattern = /^(?!0{40}$)[a-f0-9]{40}$/;
const slug = /^[a-z][a-z0-9-]{0,62}$/;

export class ReleaseError extends Error {}
export function requireRelease(condition, message) {
  if (!condition) throw new ReleaseError(message);
}

export async function loadInstance(name) {
  requireRelease(typeof name === 'string' && slug.test(name), 'Supply a valid instance name.');
  try {
    const { default: instance } = await import('./instances/' + name + '.mjs');
    return instance;
  } catch {
    throw new ReleaseError('Unknown or invalid versioned instance.');
  }
}

// Check at source verification, rendering and release, including dry runs and recovery.
export function target(instance, tier) {
  requireRelease(tier === 'preprod' || tier === 'prod', 'Invalid tier.');
  requireRelease(!instance.host || instance.image.repository === serverImage.repository,
    'Instances must use the shared server image.');
  requireRelease(tier !== 'prod' || !instance.host || instance.host.logFormatConfirmed === true,
    'Production is refused until the host module log format and configuration hash are confirmed.');
  requireRelease(tier !== 'prod' || eligible(instance),
    'Production is refused for this image. It is preprod only.');
  const config = instance[tier];
  requireRelease(config && [config.namespace, config.environment].every(s => typeof s === 'string' && slug.test(s)) &&
    config.health !== config.readiness && [config.health, config.readiness].every(s => /^https:\/\/[\w.-]+\/\S+$/.test(s)) &&
    (tier !== 'prod' || (config.environment !== instance.preprod.environment && config.namespace !== instance.preprod.namespace)),
  'Invalid instance environment, namespace or backend addresses.');
  return config;
}

function runtimePaths(git, commit, source) {
  const dockerfile = source + '/Dockerfile';
  const ignore = git('show', commit + ':' + dockerfile + '.dockerignore');
  const lines = ignore.split(/\r?\n/).map(s => s.trim()).filter(s => s && !s.startsWith('#'));
  requireRelease(lines.shift() === '*' && lines.pop() === '**/node_modules' && lines.length &&
    lines.every(line => /^![a-zA-Z0-9_][\w./-]*$/.test(line) && !line.includes('..')),
  'Review the changed Docker build context rules.');
  return [dockerfile, dockerfile + '.dockerignore', ...lines.map(line => line.slice(1))];
}

export async function verify(inputs, git, resolveTag, load = loadInstance) {
  const { instance: name, digest, image_commit: image, sentropic_commit: manifests, production } = inputs;
  const instance = await load(name);
  const preprod = target(instance, 'preprod');
  const prod = production === 'true' || production === true ? target(instance, 'prod') : undefined;
  requireRelease(!prod || ![true, 'true'].includes(inputs.dry_run), 'Dry runs are preprod only. No promotion proof is issued.');
  requireRelease(digestPattern.test(digest) && commitPattern.test(image) && commitPattern.test(manifests),
    'Supply a nonzero digest and two full lowercase Sentropic commits.');
  const fields = ['app', 'instance', 'env', 'digest', 'image_commit', 'sentropic_commit', 'production', 'dry_run'];
  const keep = ['api_digest', 'ui_digest', 'identity_export_digest', 'artifact_content_digest'];
  requireRelease(inputs.app === 'instance' && inputs.env === 'preprod' && Object.entries(inputs).every(([key, value]) =>
    fields.includes(key) || !value || (keep.includes(key) && value === 'keep')),
  'Leave standalone dry-run fields at their defaults.');
  try {
    git('merge-base', '--is-ancestor', manifests, 'origin/main');
    git('merge-base', '--is-ancestor', image, manifests);
  } catch {
    throw new ReleaseError('Both commits must be on Sentropic main, with the image at or before the manifests.');
  }
  const { repository, tag, source } = instance.image;
  requireRelease(typeof tag === 'string', 'The upstream image publication contract is not available.');
  const paths = runtimePaths(git, image, source);
  requireRelease(!git('diff', '--name-only', '--no-renames', image, manifests, '--', ...paths),
    'Image build inputs changed between the two commits.');
  const result = await resolveTag(repository + ':' + tag + image);
  requireRelease(result.digest === digest, 'The public image tag resolves to a different digest.');
  return 'instance=' + name + '\ndigest=' + digest + '\nmanifest_commit=' + manifests +
    '\npreprod_environment=' + preprod.environment + '\nproduction_environment=' + (prod?.environment ?? '') + '\n';
}

async function main() {
  const env = process.env;
  requireRelease(env.GITHUB_REPOSITORY === 'rhanka/sentropic-apps' && env.GITHUB_REF === 'refs/heads/main' &&
    env.GITHUB_EVENT_NAME === 'workflow_dispatch', 'Instance release requires a dispatch from main.');
  const { inputs } = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  const git = (...args) => execFileSync('git', ['-C', '.tmp/sentropic', ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const { publicImage } = await import(pathToFileURL(resolve('.tmp/sentropic/scripts/ci/public-image.mjs')));
  appendFileSync(env.GITHUB_OUTPUT, await verify(inputs, git, publicImage));
  console.log('Verified ' + inputs.digest + ' from ' + inputs.image_commit + ' with manifests at ' + inputs.sentropic_commit);
}

if (process.argv[1]?.endsWith('/verify.mjs')) {
  main().catch(error => {
    console.error(error instanceof ReleaseError ? error.message : 'Source or registry verification failed.');
    process.exitCode = 1;
  });
}
