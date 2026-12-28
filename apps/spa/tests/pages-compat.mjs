// Opt-in only, on a disposable Linux runner. See scripts/README.md.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { extname, join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { PG_IMAGE } from '../../pages/tests/fixtures/db-runner.mjs';
import { readerServices } from '../../pages/tests/fixtures/v0/reader-stack.ts';
import { openPagesBrowser } from '../../pages/tests/fixtures/v0/browser.ts';
import { client, site } from '../../pages/tests/fixtures/v0/server-http.ts';
import { pagesFiles, pagesHeaders, sitePath } from '../scripts/pages.mjs';
import { CONTENT_TYPES } from '../scripts/publish.mjs';

const [, , image, repo, screen] = process.argv;
assert.match(image, /^[a-z0-9][\w./:-]+@sha256:(?!0{64}$)[a-f0-9]{64}$/);
assert.match(screen, /^[a-f0-9]{40}$/);
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

const containers = [];
after(() => { if (containers.length) docker('rm', '-f', ...containers); });

test('Pages screen against ' + image, async (t) => {
  const dir = mkdtempSync('.tmp/pages-pair-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (name, args) => execFileSync(name, args, { cwd: dir, stdio: 'inherit' });
  execFileSync('tar', ['-xC', dir], { input: execFileSync('git', ['-C', repo, 'archive', screen,
    'packages/pages', 'packages/site-header'], { maxBuffer: 64 * 1024 * 1024 }) });
  run('npm', ['ci', '--prefix', 'packages/pages', '--no-audit', '--no-fund']);
  run('npm', ['--prefix', 'packages/pages', 'run', 'build']);
  run(process.execPath, ['../../apps/spa/scripts/pages-build.mjs', 'packages/pages', 'screen']);
  const start = (...args) => {
    const id = docker('run', '-d', '--memory', '2g', '--memory-swap', '2g', '--pids-limit', '512', ...args);
    containers.unshift(id);
    return id;
  };
  const pg = start('-p', '127.0.0.1::5432', '-e', 'POSTGRES_USER=pages', '-e', 'POSTGRES_PASSWORD=pages', PG_IMAGE);
  const address = docker('port', pg, '5432/tcp');
  assert.match(address, /^127\.0\.0\.1:\d+$/);
  for (let i = 0; i < 60 && spawnSync('docker', ['exec', pg, 'pg_isready', '-h', '127.0.0.1', '-U', 'pages']).status; i++) await pause(500);
  const { env, idp } = await readerServices(t, 'pages_pair', 'postgres://pages:pages@' + address + '/pages');
  const app = start('--network', 'host', '--read-only', '--cap-drop', 'ALL', '-e', 'JOINT_FUNCTIONS=pages',
    '-e', 'JOINT_PAGES_PORT=8080', ...Object.entries(env).flatMap(([k, v]) => ['-e', k + '=' + v]), image);
  const call = client(8080);
  for (let i = 0; i < 60 && !await call('/readyz').then(r => r.status === 200, () => false); i++) await pause(500);
  assert.equal(docker('inspect', '-f', '{{.State.Running}}', app), 'true');
  assert.equal((await call('/readyz')).status, 200);
  const page = await openPagesBrowser(t, 8080, '');
  for (const file of pagesFiles) await page.route(url => url.origin === site && url.pathname === sitePath(file),
    route => route.fulfill({ path: join(dir, 'screen', file), headers: pagesHeaders(), contentType: CONTENT_TYPES[extname(file)] }));
  const button = (name) => page.getByRole('button', { name, exact: true });
  const result = { server: image.split('@')[1], screen, plain: 'not run', selection: 'not run' };
  t.after(() => t.diagnostic(JSON.stringify(result)));
  await t.test('sign-in through the screen and OIDC callback', async () => {
    await page.goto(site);
    await button('Sign in').click();
    await button('Account for Pages Tester').waitFor();
    assert.equal(idp.tokenRequests, 1);
    result.plain = result.selection = 'failed';
  });
  if (result.plain === 'not run') return;
  let shapeId;
  page.on('response', res => {
    const req = res.request(), path = new URL(res.url()).pathname;
    if (path === '/_reader/selection.js' || (path.startsWith('/api/comments/') && req.method() === 'POST'))
      t.diagnostic(`${path} HTTP ${res.status()}`);
    if (path.endsWith('/annotations') && req.method() === 'POST' && res.ok())
      shapeId = req.postDataJSON().content.visualAnchors[0].shapeId;
  });
  for (const kind of ['plain', 'selection']) await t.test(kind + ' comment', async () => {
    shapeId = undefined;
    const url = await page.evaluate(async () => {
      const res = await fetch('/upload/publish?title=Fixture', { method: 'POST', headers: { 'Content-Type': 'text/html' },
        body: '<!doctype html><title>Fixture</title><h1 data-anchor-id="heading">Published page</h1>' });
      if (res.status !== 201) throw new Error('upload HTTP ' + res.status);
      return (await res.json()).url;
    });
    await page.goto(url);
    const frame = page.frameLocator('iframe.published-page'), heading = frame.getByRole('heading');
    await heading.waitFor();
    await page.getByRole('button', { name: /^Comments/ }).click();
    await button('Block').waitFor();
    if (kind === 'plain') {
      if (await button('Block').getAttribute('aria-pressed') === null) await button('Block').click();
      await heading.click();
    } else {
      if (!await button('Rectangle').waitFor({ timeout: 5000 }).then(() => true, () => false)) {
        result.selection = 'not supported';
        assert.fail('Selection not supported by this pair');
      }
      await button('Rectangle').click();
      await frame.locator('html > canvas').waitFor();
      const { x, y, width, height } = await heading.boundingBox();
      await page.mouse.move(x + 2, y + 1);
      await page.mouse.down();
      await page.mouse.move(x + width - 2, y + height - 1, { steps: 6 });
      await page.mouse.up();
    }
    const draft = page.getByRole('dialog').getByRole('textbox');
    const text = kind + ' comment';
    await draft.fill(text);
    await draft.press('Control+Enter');
    const pin = page.locator('button.st-review-pin');
    await pin.waitFor();
    await page.reload();
    await pin.click();
    await page.getByText(text, { exact: true }).first().waitFor();
    if (kind === 'selection') {
      assert.match(shapeId, /^pin:1:/);
      assert.equal(JSON.parse(shapeId.slice('pin:1:'.length)).kind, 'rect');
      await page.locator('.review-marks polygon').first().waitFor();
    }
    result[kind] = 'pass';
  });
});
