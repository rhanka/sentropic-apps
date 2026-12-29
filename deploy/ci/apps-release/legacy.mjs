// Command line of the release of api and auth-idp: verify, release <tier> or rbac <tier>.
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkInputs, parseServices, permissions, published } from './legacy-inputs.mjs';
import { release } from './legacy-release.mjs';
import { ReleaseError, requireRelease as need } from './verify.mjs';

async function main() {
  const [, , phase, name] = process.argv;
  const { env } = process;
  if (phase === 'rbac') return console.log(JSON.stringify(permissions(name), null, 2));
  if (phase === 'verify') {
    need(env.GITHUB_REPOSITORY === 'rhanka/sentropic-apps' && env.GITHUB_REF === 'refs/heads/main' &&
      env.GITHUB_EVENT_NAME === 'workflow_dispatch', 'The release requires a dispatch from main.');
    const { services, digest } = checkInputs(JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).inputs);
    await published(digest);
    appendFileSync(env.GITHUB_OUTPUT, 'services=' + services.join(',') + '\ndigest=' + digest + '\n');
    return console.log('Verified ' + digest + ' for ' + services.join(' and ') + '.');
  }
  need(phase === 'release', 'Select verify, release or rbac.');
  const controller = new AbortController();
  for (const event of ['SIGTERM', 'SIGINT']) process.on(event, () => controller.abort());
  process.umask(0o077);
  const scratch = mkdtempSync(join(tmpdir(), 'legacy-release-'));
  try {
    const encoded = env.KUBE_CONFIG_DATA_APPS?.replace(/\s/g, '');
    delete env.KUBE_CONFIG_DATA_APPS;
    need(/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded ?? '') && [env.DRY_RUN, env.REHEARSE_RESTORE].every(v => ['true', 'false'].includes(v)),
      'Missing kubeconfig or release mode.');
    const kubeconfig = join(scratch, 'kubeconfig');
    writeFileSync(kubeconfig, Buffer.from(encoded, 'base64'), { mode: 0o600 });
    const checked = await release({ tier: name, services: parseServices(env.SERVICES), digest: env.VERIFIED_DIGEST,
      runId: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, preprodProof: env.PREPROD_PROOF,
      dryRun: env.DRY_RUN === 'true', rehearse: env.REHEARSE_RESTORE === 'true', kubeconfig, signal: controller.signal,
      record: text => {
        console.log(text);
        appendFileSync('/release/summary.md', '- ' + name + ': ' + text + '\n');
      } });
    if (checked) writeFileSync('/release/proof', 'proof=' + checked + '\n');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1]?.endsWith('/legacy.mjs')) {
  main().catch(error => {
    console.error(error instanceof ReleaseError ? error.message : 'Release of api and auth-idp failed.');
    process.exitCode = 1;
  });
}
