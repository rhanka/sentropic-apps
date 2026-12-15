import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { chromium, type Page } from 'playwright-core';
import { createShell } from '../shell/svelte/host.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { rawBase, site } from './fixtures/v0/server-http.ts';

// The published frame carries the shell fragment: read when the frame is first
// mounted (after consent), followed on every hashchange (Back included), and
// preserved through reopening, explicit frame reloads and grant renewals — the
// renewal of the same release must leave the frame node and its source alone.

const id = 'b0000000-0000-4000-8000-000000000001';
const raw = `https://${id}.${rawBase}`;
const bare = `${raw}/index.html`;
const sandbox = 'allow-scripts allow-same-origin';

type Gate = { releaseId: string; targetOrigin: string; consentRequired: boolean; commentsEnabled: boolean };
const gateOf = (overrides: Partial<Gate> = {}): Gate =>
  ({ releaseId: id, targetOrigin: raw, consentRequired: false, commentsEnabled: false, ...overrides });

async function openReader(t: TestContext, hash: string, gate: (visit: number) => Gate, clock = false) {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(20_000);
  const shell = createShell(site, rawBase, 'v0');
  const beats = { gate: 0, frames: 0, bridges: 0 };
  const release = () => gate(beats.gate);
  await page.route('**/*', async (route) => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    if (pathname === '/auth/me') return route.fulfill({ json: { displayName: 'Camille', approved: true } });
    if (pathname === '/reader-gate') {
      beats.gate += 1;
      return route.fulfill({ json: release() });
    }
    if (pathname === '/reader-consents/grant') return route.fulfill({ status: 204 });
    if (pathname === '/reader-activation') return route.fulfill({ json: { targetOrigin: raw } });
    if (pathname.endsWith('/context')) return route.fulfill({ json: { releaseId: release().releaseId, principal: 'camille', canComment: true } });
    if (origin === raw && pathname === '/_reader/bridge') {
      beats.bridges += 1;
      return route.fulfill({ contentType: 'text/html', body: `<script>
      parent.postMessage({type:'reader-nonce',nonce:'${'A'.repeat(43)}'}, '${site}');
      onmessage = () => parent.postMessage({type:'reader-active'}, '${site}');</script>` });
    }
    if (origin === raw && pathname === '/index.html') {
      beats.frames += 1;
      return route.fulfill({ contentType: 'text/html', body: '<h1>Published page</h1>' });
    }
    const response = await shell.render(pathname, id);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) }) : route.abort();
  });
  if (clock) await page.clock.install();
  await page.goto(`${site}/p/${id}${hash}`);
  return { page, beats };
}

const frame = (page: Page) => page.locator('iframe.published-page');

// Wait for the fragment the frame source should carry, then return it whole.
async function publishedSrc(page: Page, suffix: string) {
  await page.locator(`iframe.published-page[src$="${suffix}"]`).waitFor();
  return frame(page).getAttribute('src');
}

test('initial-anchor-after-consent', { timeout: 60_000 }, async (t) => {
  const { page } = await openReader(t, '#x', (visit) => gateOf({ consentRequired: visit === 1 }));
  await page.getByRole('button', { name: 'Autoriser la lecture' }).waitFor();
  assert.equal(await frame(page).count(), 0);
  await page.getByRole('button', { name: 'Autoriser la lecture' }).click();
  assert.equal(await publishedSrc(page, '/index.html#x'), `${bare}#x`);
  // The fragment contract is carried by the published frame alone, whose
  // sandbox string stays exactly as it was.
  assert.equal(await frame(page).getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(await frame(page).getAttribute('sandbox'), sandbox);
  assert.equal(await page.locator('iframe:not(.published-page)').getAttribute('referrerpolicy'), null);
});

test('hashchange-and-clear', { timeout: 60_000 }, async (t) => {
  const { page } = await openReader(t, '#x', () => gateOf());
  assert.equal(await publishedSrc(page, '/index.html#x'), `${bare}#x`);
  await page.evaluate(() => { location.hash = '#y'; });
  assert.equal(await publishedSrc(page, '/index.html#y'), `${bare}#y`);
  // Back returns to the previous fragment, and the frame follows it there.
  await page.evaluate(() => { history.back(); });
  assert.equal(await publishedSrc(page, '/index.html#x'), `${bare}#x`);
  // A cleared fragment leaves the bare entry source behind.
  await page.evaluate(() => { location.hash = ''; });
  assert.equal(await publishedSrc(page, '/index.html'), bare);
});

test('reload-keeps-anchor', { timeout: 90_000 }, async (t) => {
  const { page, beats } = await openReader(t, '#x', () => gateOf({ commentsEnabled: true }));
  assert.equal(await publishedSrc(page, '/index.html#x'), `${bare}#x`);
  // Reopening the reader reads the fragment from the URL again.
  await page.reload();
  assert.equal(await publishedSrc(page, '/index.html#x'), `${bare}#x`);
  // The explicit frame reload rebuilds the frame source on the current fragment.
  const reload = page.getByRole('button', { name: 'Recharger' });
  await reload.waitFor();
  await page.evaluate(() => { (document.querySelector('iframe.published-page') as HTMLElement).dataset.marked = 'kept'; });
  const loads = beats.frames;
  await Promise.all([page.waitForResponse(`${raw}/index.html`), reload.click()]);
  await page.locator('iframe.published-page:not([data-marked])').waitFor();
  assert.equal(await frame(page).getAttribute('src'), `${bare}#x`);
  assert.equal(beats.frames, loads + 1);
});

test('renewal-does-not-remount', { timeout: 60_000 }, async (t) => {
  const { page, beats } = await openReader(t, '#x', () => gateOf(), true);
  await frame(page).waitFor();
  const src = await frame(page).getAttribute('src');
  assert.equal(src, `${bare}#x`);
  // Mark the published frame node: a remount would lose the mark.
  await page.evaluate(() => { (document.querySelector('iframe.published-page') as unknown as Record<string, unknown>).marked = true; });
  // The 40 s renewal re-reads the gate for the same release: it rebuilds the
  // bridge (and its nonce) but must never touch the published frame.
  const renewed = page.waitForResponse((response) => new URL(response.url()).pathname === '/reader-gate');
  const bridge = page.waitForResponse((response) => response.url() === `${raw}/_reader/bridge`);
  await Promise.all([renewed, bridge, page.clock.fastForward(40_000)]);
  assert.equal(beats.bridges, 2);
  assert.equal(await frame(page).evaluate((element) => (element as unknown as Record<string, unknown>).marked), true);
  assert.equal(await frame(page).count(), 1);
  assert.equal(await frame(page).getAttribute('src'), src);
});
