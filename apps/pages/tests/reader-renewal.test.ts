import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import type { Page } from 'playwright-core';
import { createPagesServer } from '../server/app.ts';
import { createCommentsPgDriver } from '../server/comments/driver.ts';
import { applyCommentsMigrations } from '../server/comments/migrate.ts';
import { buildInstallScript } from '../server/v1/migrations/runner.ts';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { importEmptyPreprod } from './fixtures/v0/empty-import.ts';
import { startFakeIdp } from './fixtures/v0/oidc.ts';
import { startStorage } from './fixtures/v0/storage-http.ts';
import { client, publishAndRead, signIn, site } from './fixtures/v0/server-http.ts';

const databaseUrl = process.env.DATABASE_URL;
const pageHtml = '<!doctype html><title>Renewal</title><h1 data-anchor-id="heading">Published page</h1>';
const agentTag = '<script defer src="/_reader/agent.js"></script>';

// Full v1 stack (real server, PostgreSQL, storage, OIDC) behind the HTTPS proxy
// Chromium resolves the site and every artifact origin to.
async function openReader(t: TestContext, database: string, html = pageHtml) {
  const { Pool } = createRequire(new URL('../server/comments/package.json', import.meta.url).href)('pg') as typeof pg;
  const admin = new Pool({ connectionString: databaseUrl });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${database}`);
    await admin.query(`CREATE DATABASE ${database}`);
  } finally {
    await admin.end();
  }
  const dbUrl = new URL('/' + database, databaseUrl).href;
  const db = new Pool({ connectionString: dbUrl });
  t.after(() => db.end());
  const entries = ['0001_ledger.sql', '0002_receipts.sql', '0003_comments_layout.sql'].map((filename) =>
    ({ filename, sql: readFileSync(new URL(`../server/v1/migrations/${filename}`, import.meta.url), 'utf8') }));
  await db.query(entries[0].sql);
  await db.query(buildInstallScript('pages_app', entries));
  const { driver, close } = createCommentsPgDriver(dbUrl);
  try { await applyCommentsMigrations(driver); } finally { await close(); }
  const importEnv = await importEmptyPreprod(db);
  const idp = await startFakeIdp(t, site);
  const storage = await startStorage(t);
  const server = createPagesServer({ env: {
    PUBLIC_URL: site, PAGES_RAW_BASE: new URL(site).host, OIDC_ISSUER: idp.issuer,
    S3_ENDPOINT: storage.endpoint, S3_REGION: 'test', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
    S3_WRITER_ACCESS_KEY: 'writer', S3_READER_ACCESS_KEY: 'reader', S3_WRITER_SECRET_KEY: 'writer-signing-test-value',
    S3_READER_SECRET_KEY: 'reader-signing-test-value',
    PAGES_V1_S3_ENDPOINT: storage.endpoint, PAGES_V1_S3_REGION: 'test', PAGES_V1_S3_BUCKET: 'pages',
    PAGES_V1_S3_WRITER_ACCESS_KEY: 'writer', PAGES_V1_S3_WRITER_SECRET_KEY: 'writer-secret',
    PAGES_V1_S3_READER_ACCESS_KEY: 'reader', PAGES_V1_S3_READER_SECRET_KEY: 'reader-secret',
    SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
    ADMIN_EMAILS: 'admin@example.test', PAGES_ARTIFACTS: 'on', PAGES_COMMENTS: 'on',
    DATABASE_URL: dbUrl, ...importEnv, COMMENTS_CURSOR_KEY: '03'.repeat(32),
  } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const call = client(address.port);
  const owner = await signIn(call, (u) => idp.authorize(u, { claims: { sub: 'owner', name: 'owner', email: 'owner@example.test' } }));
  const { artifactId } = await publishAndRead(call, owner, html, html.replace('<!doctype html>', '<!doctype html>' + agentTag));
  // A phone-sized viewport, as on the reported Android custom tab.
  const page = await openPagesBrowser(t, address.port, owner, { width: 390, height: 800 }, 'fr');
  const log: string[] = [];
  page.context().on('response', (response) => {
    const { host, pathname } = new URL(response.url());
    if (/reader|index\.html/.test(pathname)) log.push(`${response.status()} ${host.split('.')[0].slice(0, 8)}${pathname}`);
  });
  page.on('console', (message) => log.push(`console ${message.type()}: ${message.text()}`));
  return { page, artifactId, log };
}

const heading = (page: Page) => page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
const readerState = (page: Page) => page.locator('main.reader').getAttribute('data-reader-state');
const readerError = (page: Page) => page.locator('.reader-error');
// What the published page itself can still load: its own origin answers only
// while the reader grant cookie is valid.
const ownFetch = (page: Page) => page.frame({ url: /\/index\.html/ })!.evaluate(() => fetch('/index.html').then((r) => r.status));
// Stops the page clock (timers included) where it stands, as a sleeping tab.
const freeze = async (page: Page) => {
  const now = await page.evaluate(() => Date.now()) + 1_000;
  await page.clock.pauseAt(now);
  return now;
};
const waitState = async (page: Page, state: string, log: string[]) => {
  await page.locator(`main.reader[data-reader-state="${state}"]`).waitFor({ timeout: 30_000 })
    .catch(async (cause) => { throw new Error(`${cause}\nstate=${await readerState(page)}\n${log.join('\n')}`); });
};

test('renewal after a frozen tab mints a new grant for a page past the 1 MiB head window',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    // The body pushes the document past the injector's 1 MiB decode window.
    const large = pageHtml + '<p hidden>' + 'x'.repeat(1536 * 1024) + '</p>';
    const { page, artifactId, log } = await openReader(t, 'pages_reader_renewal_frozen', large);
    await page.clock.install();
    await page.goto(`${site}/p/${artifactId}`);
    await heading(page).waitFor({ timeout: 30_000 });
    assert.equal(await readerState(page), 'reading-1');
    assert.equal(await ownFetch(page), 200);
    // A backgrounded phone tab runs no timer: the page clock stands still while
    // real time runs past the 55 s grant.
    await freeze(page);
    await delay(60_000);
    assert.equal(await ownFetch(page), 404, 'the first grant should have expired');
    await page.clock.fastForward(40_000);
    await waitState(page, 'reading-2', log);
    assert.equal(await readerError(page).count(), 0, log.join('\n'));
    assert.equal(await heading(page).count(), 1);
    assert.equal(await ownFetch(page), 200, 'the renewal should have minted a new grant');
  });

test('a wake-up renews at once when the wall clock shows the grant is due',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { page, artifactId, log } = await openReader(t, 'pages_reader_renewal_wake');
    await page.clock.install();
    await page.goto(`${site}/p/${artifactId}`);
    await heading(page).waitFor({ timeout: 30_000 });
    // The phone slept two minutes: the wall clock moved, no timer ran.
    const asleep = await freeze(page);
    await page.clock.setSystemTime(asleep + 120_000);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await waitState(page, 'reading-2', log);
    assert.equal(await readerError(page).count(), 0, log.join('\n'));
    assert.equal(await heading(page).count(), 1);
  });

test('a failed renewal recovers by itself instead of leaving a dead error screen',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { page, artifactId, log } = await openReader(t, 'pages_reader_renewal_retry');
    await page.clock.install();
    await page.goto(`${site}/p/${artifactId}`);
    await heading(page).waitFor({ timeout: 30_000 });
    // The tab wakes up before the network does: the first renewal request fails,
    // as Chrome on Android fails requests made while the device resumes.
    let failures = 1;
    await page.route('**/reader-gate?*', (route) => failures-- > 0 ? route.abort('internetdisconnected') : route.continue());
    await page.clock.fastForward(40_000);
    await delay(1_000);
    for (let attempt = 0; attempt < 20 && (await readerState(page)) !== 'reading-2'; attempt += 1) {
      // The page stays displayed, with no error, while the renewal is retried.
      const shown = await readerError(page).allTextContents();
      assert.equal(await heading(page).count(), 1, `page gone, error: ${shown.join(' | ')}\n${log.join('\n')}`);
      assert.deepEqual(shown, [], log.join('\n'));
      await page.clock.fastForward(5_000);
      await delay(500);
    }
    assert.equal(await readerState(page), 'reading-2', log.join('\n'));
    assert.equal(await readerError(page).count(), 0, log.join('\n'));
    assert.equal(await heading(page).count(), 1);
  });

test('a renewal refused by the gate still ends the reading',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { page, artifactId } = await openReader(t, 'pages_reader_renewal_refused');
    await page.clock.install();
    await page.goto(`${site}/p/${artifactId}`);
    await heading(page).waitFor({ timeout: 30_000 });
    // Access withdrawn: the gate answers page_not_found, which is final.
    await page.route('**/reader-gate?*', (route) => route.fulfill({ status: 404, json: { code: 'page_not_found' } }));
    await page.clock.fastForward(40_000);
    await page.getByText('Cette page est introuvable ou n’est plus partagée.').waitFor({ timeout: 30_000 });
    assert.equal(await page.locator('iframe.published-page').count(), 0);
    await page.clock.fastForward(120_000);
    assert.equal(await page.locator('iframe.published-page').count(), 0);
  });
