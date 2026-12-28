// Only on a disposable Linux runner. See scripts/README.md.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { PG_IMAGE } from '../../pages/tests/fixtures/db-runner.mjs';
import { readerServices } from '../../pages/tests/fixtures/v0/reader-stack.ts';
import { openPagesBrowser } from '../../pages/tests/fixtures/v0/browser.ts';
import { client, site } from '../../pages/tests/fixtures/v0/server-http.ts';
import { pagesFiles, pagesHeaders, sitePath } from '../scripts/pages.mjs';
import { CONTENT_TYPES } from '../scripts/publish.mjs';
import { checkCommits, checkPins, pagesInstance, verifyImage } from './pages-compat-instance.mjs';

const [, , digest, serverCommit, screen, repo] = process.argv;
checkPins(digest, serverCommit, screen);
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

function address(id, port) {
  const value = docker('port', id, port + '/tcp');
  assert.match(value, /^127\.0\.0\.1:\d+$/);
  return value;
}

test(`Pages screen ${screen} against ${digest} from ${serverCommit}`, async (t) => {
  const dir = mkdtempSync(resolve('.tmp/pages-pair-'));
  const containers = [];
  t.after(() => {
    try { if (containers.length) docker('rm', '-fv', ...containers); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  });
  await checkCommits(serverCommit, screen, sha => {
    assert.equal(execFileSync('git', ['-C', repo, 'cat-file', '-t', sha], { encoding: 'utf8' }).trim(), 'commit');
    const status = spawnSync('git', ['-C', repo, 'merge-base', '--is-ancestor', sha, 'refs/remotes/origin/main']).status;
    assert.ok(status === 0 || status === 1, 'Cannot check Sentropic history for ' + sha);
    return status === 0;
  });
  const extract = (sha, ...paths) => execFileSync('tar', ['-xC', dir], {
    input: execFileSync('git', ['-C', repo, 'archive', sha, ...paths], { maxBuffer: 64 * 1024 * 1024 }),
  });
  extract(serverCommit, 'apps/instance', 'scripts/ci/public-image.mjs');
  const load = path => import(pathToFileURL(join(dir, path)));
  const { publicImage } = await load('scripts/ci/public-image.mjs');
  const image = await verifyImage(digest, serverCommit, publicImage);
  const { parseConfig } = await load('apps/instance/config.ts');
  const { files: bindings } = await load('apps/instance/uses/pages.ts');
  const example = JSON.parse(readFileSync(join(dir, 'apps/instance/examples/preproduction.json'), 'utf8'));

  extract(screen, 'packages/pages', 'packages/site-header');
  const start = (memory, ...args) => {
    // A failed run can leave a created container without returning its ID.
    const name = basename(dir) + '-' + containers.length;
    containers.unshift(name);
    docker('run', '-d', '--name', name, '--memory', memory, '--memory-swap', memory, '--pids-limit', '512', ...args);
    return name;
  };
  // Rendering imports the tested host.ts, so keep it inside the build container too.
  const packages = join(dir, 'packages');
  assert.ok(lstatSync(packages).isDirectory());
  const build = start('2g', '--user', process.getuid() + ':' + process.getgid(), '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges', '-e', 'HOME=/tmp', '--workdir', '/packages',
    '--mount', `type=bind,src=${packages},dst=/packages`,
    '--mount', `type=bind,src=${resolve('apps/spa')},dst=/spa,readonly`,
    'node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00',
    'sh', '-ec', 'npm ci --prefix pages --no-audit --no-fund && npm --prefix pages run build && node /spa/scripts/pages-build.mjs pages screen');
  assert.equal(docker('wait', build), '0', 'Screen build failed');
  const output = join(packages, 'screen');
  assert.ok(lstatSync(output).isDirectory());
  for (const file of pagesFiles) assert.ok(lstatSync(join(output, file)).isFile());
  const pg = start('2g', '-p', '127.0.0.1::5432', '-e', 'POSTGRES_USER=pages', '-e', 'POSTGRES_PASSWORD=pages', PG_IMAGE);
  for (let i = 0; ; i++) {
    if (spawnSync('docker', ['exec', pg, 'pg_isready', '-h', '127.0.0.1', '-U', 'pages']).status === 0) break;
    assert.ok(i < 60, 'Fixture PostgreSQL did not become ready');
    await pause(500);
  }
  const { env, idp } = await readerServices(t, 'pages_pair', 'postgres://pages:pages@' + address(pg, 5432) + '/pages');
  const instance = pagesInstance(dir, image, example, parseConfig, bindings, env);
  const worker = start(...instance.worker);
  const server = start(...instance.serve);
  const publishedPort = internal => Number(address(server, internal).split(':')[1]);
  const port = publishedPort(instance.port);
  const call = client(port);
  const health = client(publishedPort(instance.health));
  // Host liveness and private /readyz can both succeed without a working relay.
  let state;
  for (let i = 0; i < 60; i++) {
    const response = await health('/functions').catch(() => undefined);
    if (response?.status === 200) {
      state = JSON.parse(response.body);
      if (state.functions.some(f => f.id === 'site' && f.ready && f.state === 'serving')) break;
    }
    await pause(500);
  }
  for (const [role, id] of Object.entries({ server, worker })) {
    const running = docker('inspect', '-f', '{{.State.Running}}', id);
    if (running !== 'true') execFileSync('docker', ['logs', '--tail', '20', id], { stdio: 'inherit' });
    assert.equal(running, 'true', 'Pages ' + role + ' stopped');
  }
  assert.deepEqual(state, { version: 1, hash: instance.hash,
    functions: [{ id: 'site', state: 'serving', ready: true, contract: 1 }] });
  const contract = await call('/assets/instance-contract.json');
  assert.equal(contract.status, 200);
  assert.deepEqual(JSON.parse(contract.body), { id: 'site', contract: 1 });
  assert.equal((await call('/readyz')).status, 200);
  // Playwright routes miss redirect targets, including / on return from OIDC.
  const screenFiles = new Map(pagesFiles.map(file => [sitePath(file), {
    bytes: readFileSync(join(output, file)), type: CONTENT_TYPES[extname(file)],
  }]));
  // All tabs share the proxy. Tag only the two checked pages, leaving screenshot tabs untracked.
  const screenHeader = 'x-pages-test-screen';
  const observations = new Map();
  const page = await openPagesBrowser(t, port, '', undefined, 'en', (path, res) => {
    const file = screenFiles.get(path);
    if (!file) return false;
    const tracked = observations.get(res.req.headers[screenHeader]);
    if (tracked) tracked.get(path).hits++;
    res.writeHead(200, { ...pagesHeaders(), 'content-type': file.type }).end(file.bytes);
    return true;
  });

  const pageErrors = [];
  async function trackScreen(page, name) {
    page.on('pageerror', error => pageErrors.push(name + ': ' + error.message));
    const files = new Map(Array.from(screenFiles, ([path, file]) => [path, { ...file, hits: 0, responses: [] }]));
    observations.set(name, files);
    await page.setExtraHTTPHeaders({ [screenHeader]: name });
    page.on('response', res => {
      const { origin, pathname } = new URL(res.url());
      if (origin === site) files.get(pathname)?.responses.push(res);
    });
    return async function checkScreen(url) {
      assert.equal(page.url(), url);
      const required = { '/shell.js': 'script', '/shell.css': 'stylesheet' };
      if (url === site + '/') required['/'] = 'document'; // /p/<id> itself belongs to the server.
      for (const [path, type] of Object.entries(required)) {
        const file = files.get(path);
        assert.equal(file?.hits, 1, `interceptions of ${path} on ${url}`);
        assert.equal(file.responses.length, 1, `browser responses for ${path}`);
        const request = file.responses[0].request();
        assert.equal(request.frame(), page.mainFrame());
        assert.equal(request.resourceType(), type);
      }
      for (const [path, file] of files) {
        for (const response of file.responses.splice(0)) {
          assert.equal(response.status(), 200, path);
          assert.ok(file.bytes.equals(await response.body()), `wrong screen bytes for ${path}`);
        }
        file.hits = 0;
      }
    };
  }
  const checkScreen = await trackScreen(page, 'desktop');
  const button = (name) => page.getByRole('button', { name, exact: true });
  const comments = page.getByRole('button', { name: /^Comments/ });
  const result = { server: digest, screen, plain: 'not run', selection: 'not run' };
  t.after(() => {
    if (result.plain === 'pass' && result.selection === 'pass') console.log(JSON.stringify(result));
    else t.diagnostic(`Plain comment ${result.plain}, selection comment ${result.selection}`);
  });
  await page.goto(site);
  await checkScreen(site + '/');
  await button('Sign in').click();
  await button('Account for Pages Tester').waitFor();
  await checkScreen(site + '/');
  assert.equal(idp.tokenRequests, 1);
  async function publishFixture() {
    const { url, artifactId } = await page.evaluate(async () => {
      const res = await fetch('/upload/publish?title=Fixture', { method: 'POST', headers: { 'Content-Type': 'text/html' },
        body: '<!doctype html><title>Fixture</title><h1 data-anchor-id="heading">Published page</h1>' });
      if (res.status !== 201) throw new Error('upload HTTP ' + res.status);
      return res.json();
    });
    assert.equal(url, site + '/p/' + artifactId);
    return { url, artifactId };
  }
  let plainUrl;
  for (const kind of ['plain', 'selection']) {
    result[kind] = 'failed';
    const { url, artifactId } = await publishFixture();
    if (kind === 'plain') {
      await page.goto(site);
      await checkScreen(site + '/');
      const link = page.locator(`a[href="/p/${artifactId}"]`).filter({ hasText: 'Fixture' });
      await link.click();
      await page.waitForURL(url, { waitUntil: 'load' });
    } else {
      await page.goto(url);
    }
    await checkScreen(url);
    const frame = page.frameLocator('iframe.published-page'), heading = frame.getByRole('heading');
    await heading.waitFor();
    await comments.click();
    await button('Block').waitFor();
    if (kind === 'plain') {
      if (await button('Block').getAttribute('aria-pressed') !== 'true') await button('Block').click();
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
    const posted = tail => page.waitForResponse(res => res.url() === `${site}/api/comments/${artifactId}/${tail}` &&
      res.request().method() === 'POST' && res.ok());
    const [comment, annotation] = await Promise.all([
      posted(''), kind === 'selection' && posted('annotations'), draft.press('Control+Enter'),
    ]);
    assert.equal(comment.request().postDataJSON().content.body.text, text);
    await page.reload();
    await checkScreen(url);
    if (kind === 'plain') await comments.click();
    else await page.locator('button.st-review-pin').click();
    await page.getByText(text, { exact: true }).first().waitFor();
    if (kind === 'selection') {
      const shapeId = annotation.request().postDataJSON()?.content?.visualAnchors?.[0]?.shapeId;
      assert.match(shapeId, /^pin:1:/);
      assert.equal(JSON.parse(shapeId.slice('pin:1:'.length)).kind, 'rect');
      await page.locator('.review-marks polygon').first().waitFor();
    }
    if (kind === 'plain') {
      plainUrl = url;
      const fixture = await publishFixture();
      const phone = await openPhone(page);
      try {
        const checkPhoneScreen = await trackScreen(phone, 'phone');
        await checkPhoneComment(phone, fixture, checkPhoneScreen);
      } finally {
        await phone.close();
      }
    }
    assert.deepEqual(pageErrors, []);
    result[kind] = 'pass';
  }

  // Only revisit the synthetic fixture once every compatibility assertion has passed.
  for (const width of [390, 1440]) {
    for (const theme of ['light', 'dark']) {
      try {
        const tab = width === 390 ? await openPhone(page) : await page.context().newPage();
        try {
          await captureViews(tab, plainUrl, width, theme);
        } finally {
          await tab.close();
        }
      } catch (error) {
        t.diagnostic(`Skipped remaining screenshots for ${width}-${theme}: ${error.message}`);
      }
    }
  }
});

async function openPhone(page) {
  const context = page.context();
  return context.browser().newPage({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    ignoreHTTPSErrors: true, storageState: await context.storageState(),
  });
}

async function tapBlock(page, heading, save) {
  await heading.tap();
  const dialog = page.getByRole('dialog', { name: 'New comment', exact: true });
  const comment = dialog.getByRole('button', { name: 'Comment', exact: true });
  await comment.waitFor();
  await save?.('block-confirmation', comment);
  await comment.tap();
  return dialog;
}

async function checkPhoneComment(page, { url, artifactId }, checkScreen) {
  const comments = page.getByRole('button', { name: /^Comments/ });
  await page.goto(url);
  await checkScreen(url);
  const heading = page.frameLocator('iframe.published-page').getByRole('heading');
  await heading.waitFor();
  await comments.tap();
  await page.getByRole('button', { name: 'Block', exact: true, pressed: true }).waitFor();
  const dialog = await tapBlock(page, heading);
  const text = 'Phone block comment';
  await dialog.getByRole('textbox').fill(text);
  const [response] = await Promise.all([
    page.waitForResponse(res => res.url() === `${site}/api/comments/${artifactId}/` && res.request().method() === 'POST'),
    dialog.getByRole('button', { name: 'Post', exact: true }).tap(),
  ]);
  assert.ok(response.ok(), `Phone comment HTTP ${response.status()}`);
  await page.reload();
  await checkScreen(url);
  await comments.tap();
  await page.getByText(text, { exact: true }).first().waitFor();
}

async function captureViews(page, url, width, theme) {
  page.setDefaultTimeout(5000);
  if (width !== 390) await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(mode => {
    if (window === window.top) localStorage.setItem('colorMode', mode);
  }, theme);
  const save = async (step, ready) => {
    const path = `.tmp/pages-screenshots/${step}-${width}-${theme}.png`;
    try {
      await ready.waitFor();
      await page.locator(`html[data-color-mode="${theme}"]`).waitFor();
      await page.screenshot({ path, animations: 'disabled' });
    } catch (error) {
      console.warn(`Skipped ${path}: ${error.message}`);
    }
  };

  await page.goto(site);
  await save('signed-in-list', page.locator(`a[href="${new URL(url).pathname}"]`).first());

  await page.goto(url);
  const heading = page.frameLocator('iframe.published-page').getByRole('heading');
  await heading.waitFor();
  await save('reader', page.locator('button.st-review-pin'));
  await page.getByRole('button', { name: /^Comments/ }).click();
  await save('comments-list', page.getByText('plain comment', { exact: true }).first());
  await page.getByRole('button', { name: 'Block', exact: true, pressed: true }).waitFor();
  await heading.hover();
  await save('selecting-block', page.locator('.review-marks text'));
  if (width === 390) await tapBlock(page, heading, theme === 'light' ? save : undefined);
  else await heading.click();
  await page.getByRole('dialog').getByRole('textbox').fill('Could we add an example here?');
  await save('writing-comment', page.getByRole('dialog'));
}
