import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { digestPattern, serverImage } from '../../../deploy/ci/apps-release/verify.mjs';

export function checkPins(digest, serverCommit, screen) {
  assert.match(digest, digestPattern);
  for (const sha of [serverCommit, screen]) assert.match(sha, /^(?!0{40}$)[a-f0-9]{40}$/);
}

// Use the same public commit alias as the instance release, then run only by digest.
export async function verifyImage(digest, serverCommit, publicImage) {
  const ref = serverImage.repository + ':' + serverImage.tag + serverCommit;
  assert.equal((await publicImage(ref)).digest, digest, 'Server digest does not match ' + ref);
  return serverImage.repository + '@' + digest;
}

export async function checkCommits(serverCommit, screen, onMain, get = fetch, wait = pause) {
  assert.ok(onMain(serverCommit), 'Server commit must be on Sentropic main');
  if (onMain(screen)) return;
  const url = 'https://api.github.com/repos/rhanka/sentropic/commits/' + screen + '/pulls?per_page=100';
  let response;
  for (let attempt = 0; ; attempt++) {
    response = await get(url, { signal: AbortSignal.timeout(10000) });
    if (response.status === 200) break;
    const limited = response.status === 429 || (response.status === 403 &&
      (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after') ||
       /rate limit/i.test(await response.text())));
    if (!limited) throw new Error('Cannot check the screen pull request, GitHub HTTP ' + response.status);
    const seconds = Number(response.headers.get('retry-after') ?? 2);
    if (attempt || !(seconds >= 0 && seconds <= 5)) throw new Error('GitHub API rate limit, retry the screen check later');
    await wait(seconds * 1000);
  }
  const pulls = await response.json();
  const open = pulls.some(pr => pr.state === 'open' && pr.head.sha === screen &&
    pr.base.repo.full_name === 'rhanka/sentropic' && pr.base.ref === 'main');
  assert.ok(open, 'Screen must be on Sentropic main or the head of an open PR to main');
}

// The preproduction example, decoder and binding list all come from the server commit.
export function pagesInstance(dir, image, example, parseConfig, files, fixtures) {
  const site = example.modules.find(m => m.id === 'site');
  assert.equal(site?.use, 'pages');
  assert.equal(site.mode, 'worker');
  const text = JSON.stringify({ ...example, migrations: [], modules: [
    { ...site, options: { ...site.options, OIDC_ISSUER: fixtures.OIDC_ISSUER } },
  ] });
  const { hash, host, modules: [slot] } = parseConfig(text);
  const config = join(dir, 'config.json'), socket = join(dir, 'site'), secrets = join(dir, 'secrets');
  writeFileSync(config, text, { flag: 'wx', mode: 0o440 });
  mkdirSync(socket, { mode: 0o700 });
  mkdirSync(secrets, { mode: 0o700 });
  for (const [binding, keys] of Object.entries(files)) {
    const path = join(secrets, slot.bindings[binding]);
    mkdirSync(path, { mode: 0o700 });
    for (const key of keys) {
      assert.ok(Object.hasOwn(fixtures, key) && fixtures[key], 'Missing synthetic ' + key);
      writeFileSync(join(path, key), fixtures[key], { flag: 'wx', mode: 0o440 });
    }
  }

  const entry = '/workspace/host/main.mjs', file = '/run/instance/config.json';
  // Match the unprivileged runner UID so both roles can use the private socket directory.
  const command = (role, oldMi, ...args) => [
    '--user', process.getuid() + ':' + process.getgid(), '--read-only', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges', '--entrypoint', 'node',
    '-e', 'INSTANCE_ROLE=core', '-e', `NODE_OPTIONS=--import=${entry} --max-old-space-size=${oldMi}`,
    '--mount', `type=bind,src=${config},dst=${file},readonly`,
    '--mount', `type=bind,src=${socket},dst=/run/instance/slots/site`,
    ...args, image, entry, role, '--config', file,
  ];
  // Only the worker needs loopback access to the fixture services.
  return {
    hash, port: slot.port, health: host.health,
    serve: [host.memoryMi + 'm', ...command('serve', 256,
      '-p', '127.0.0.1::' + slot.port, '-p', '127.0.0.1::' + host.health)],
    worker: [slot.limits.memoryMi + 'm', ...command('worker', slot.limits.oldMi, '--network', 'host',
      '--mount', `type=bind,src=${secrets},dst=/run/instance/secrets,readonly`), '--slot', 'site'],
  };
}
