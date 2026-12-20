import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright-core';
import { openPagesBrowser } from './fixtures/v0/browser.ts';
import { startReaderStack, watchReader } from './fixtures/v0/reader-stack.ts';
import { publishAndRead, site } from './fixtures/v0/server-http.ts';

const databaseUrl = process.env.DATABASE_URL;
const pageHtml = '<!doctype html><title>Renewal</title><h1 data-anchor-id="heading">Published page</h1>';
const agentTag = '<script defer src="/_reader/agent.js"></script>';

// A phone-sized viewport, as on the reported Android custom tab.
async function openReader(t: TestContext, database: string, html = pageHtml) {
  const { call, port, sign } = await startReaderStack(t, database);
  const owner = await sign('owner');
  const { artifactId } = await publishAndRead(call, owner, html, html.replace('<!doctype html>', '<!doctype html>' + agentTag));
  const page = await openPagesBrowser(t, port, owner, { width: 390, height: 800 }, 'fr');
  return { page, artifactId, log: watchReader(page) };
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

for (const [status, body, message] of [
  [401, { code: 'unauthorized' }, 'Votre session a expiré. Reconnectez-vous.'],
  [403, { code: 'forbidden' }, 'Impossible de renouveler l’accès à la page.'],
  [404, { code: 'page_not_found' }, 'Cette page est introuvable ou n’est plus partagée.'],
] as const) {
  test(`a renewal refused with ${status} ends the reading`,
    { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
      const { page, artifactId } = await openReader(t, `pages_reader_renewal_refused_${status}`);
      await page.clock.install();
      await page.goto(`${site}/p/${artifactId}`);
      await heading(page).waitFor({ timeout: 30_000 });
      let refusedCalls = 0;
      await page.route('**/reader-gate?*', (route) => {
        refusedCalls += 1;
        return route.fulfill({ status, json: body });
      });
      await page.clock.fastForward(40_000);
      await page.getByText(message).waitFor({ timeout: 30_000 });
      assert.equal(await page.locator('iframe.published-page').count(), 0);
      assert.equal(refusedCalls, 1);
      await page.clock.fastForward(120_000);
      await delay(200);
      assert.equal(await page.locator('iframe.published-page').count(), 0);
      assert.equal(refusedCalls, 1);
    });
}

test('renewal error stays silent for two failures, shows on the third, and clears on recovery',
  { skip: !databaseUrl && 'Run test-pages-db', timeout: 240_000 }, async (t) => {
    const { page, artifactId, log } = await openReader(t, 'pages_reader_renewal_threshold');
    await page.clock.install();
    await page.goto(`${site}/p/${artifactId}`);
    await heading(page).waitFor({ timeout: 30_000 });
    assert.equal(await readerState(page), 'reading-1');
    let failures = 3;
    let attempts = 0;
    await page.route('**/reader-gate?*', (route) => {
      attempts += 1;
      return failures-- > 0 ? route.fulfill({ status: 503, json: { code: 'unavailable' } }) : route.continue();
    });
    const waitAttempts = async (expected: number) => {
      for (let step = 0; step < 60 && attempts < expected; step += 1) await delay(100);
      assert.equal(attempts, expected, log.join('\n'));
    };

    // Failure 1 (at 40 s): silent, frame stays mounted.
    await page.clock.fastForward(40_000);
    await waitAttempts(1);
    await delay(200);
    assert.equal(await readerError(page).count(), 0, log.join('\n'));
    assert.equal(await heading(page).count(), 1);

    // Failure 2 (backoff 2 s): still silent, frame stays mounted.
    await page.clock.fastForward(2_000);
    await waitAttempts(2);
    await delay(200);
    assert.equal(await readerError(page).count(), 0, log.join('\n'));
    assert.equal(await heading(page).count(), 1);

    // Failure 3 (backoff 5 s): error surfaces while frame stays mounted.
    await page.clock.fastForward(5_000);
    await waitAttempts(3);
    await page.getByText('Impossible de renouveler l’accès à la page.').waitFor({ timeout: 30_000 });
    assert.equal(await heading(page).count(), 1);

    // Attempt 4 (backoff 10 s): succeeds, clears the error, completes renewal.
    await page.clock.fastForward(10_000);
    await waitState(page, 'reading-2', log);
    assert.equal(await readerError(page).count(), 0, log.join('\n'));
    assert.equal(await heading(page).count(), 1);
  });
