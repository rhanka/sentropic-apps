import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { chromium, type Browser } from 'playwright-core';
import { rawCsp } from '../server/router.ts';
import { createShell } from '../shell/svelte/host.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { rawBase, site } from './fixtures/v0/server-http.ts';

test('Chromium allows the Pages shell and refuses a foreign frame ancestor', async (t) => {
  let browser: Browser | undefined;
  t.after(() => browser?.close());
  browser = await chromium.launch(await browserOptions(t));
  const page = await browser.newPage();
  const rawUrl = `https://b0000000-0000-4000-8000-000000000001.${rawBase}/index.html`;
  const foreign = 'https://foreign.example.test';
  // The DB suite checks that the authorized raw response carries this
  // policy. Here Chromium evaluates that policy under each frame ancestor.
  await page.route('**/*', (route) => route.request().url() === rawUrl ?
    route.fulfill({ contentType: 'text/html', body: '<h1>Published page</h1>',
      headers: { 'Content-Security-Policy': rawCsp(site) } }) :
    route.fulfill({ contentType: 'text/html', body: `<iframe src="${rawUrl}"></iframe>` }));

  await page.goto(site);
  assert.equal(await page.frameLocator('iframe').getByRole('heading', { name: 'Published page' }).count(), 1);
  const blocked = page.waitForEvent('console', (message) => message.type() === 'error' && /frame-ancestors/.test(message.text()));
  await page.goto(foreign);
  assert.match((await blocked).text(), /frame-ancestors/);
});

test('the visible review frame opens a composer and rebinds after navigation', { timeout: 60_000 }, async (t) => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const id = 'b0000000-0000-4000-8000-000000000001';
  const raw = `https://${id}.${rawBase}`;
  const shell = createShell(site, rawBase, 'v0');
  const agent = await readFile(new URL(import.meta.resolve('@sentropic/design-system-review-core/agent')));
  let releaseId = id;
  await page.route('**/*', async (route) => {
    const { origin, pathname } = new URL(route.request().url());
    if (pathname === '/auth/me') return route.fulfill({ json: { displayName: 'Camille', approved: true } });
    if (pathname === '/reader-gate') return route.fulfill({ json: { releaseId, targetOrigin: raw, consentRequired: false, commentsEnabled: true } });
    if (pathname === '/reader-activation') return route.fulfill({ json: { targetOrigin: raw } });
    if (pathname.endsWith('/context')) return route.fulfill({ json: { releaseId, principal: 'camille', canComment: true } });
    if (origin === raw && pathname === '/_reader/bridge') return route.fulfill({ contentType: 'text/html', body: `<script>
      parent.postMessage({type:'reader-nonce',nonce:'${'A'.repeat(43)}'}, '${site}');
      onmessage = () => parent.postMessage({type:'reader-active'}, '${site}');</script>` });
    if (origin === raw && pathname === '/_reader/agent.js') return route.fulfill({ contentType: 'text/javascript', body: agent });
    if (origin === raw && pathname === '/index.html') return route.fulfill({ contentType: 'text/html', body:
      '<h1 data-anchor-id="heading">Published page</h1><script defer src="/_reader/agent.js"></script>', headers: { 'Content-Security-Policy': rawCsp(site) } });
    const response = await shell.render(pathname, id);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) }) : route.abort();
  });
  await page.clock.install();
  await page.goto(`${site}/p/${id}`);
  const pick = async () => {
    await page.getByRole('button', { name: 'Add comment' }).click();
    await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' }).click();
    const composer = page.getByRole('dialog', { name: 'Add comment' });
    await composer.getByRole('textbox').waitFor();
    await composer.getByRole('button', { name: 'Cancel' }).click();
  };
  await pick();
  await page.frame({ url: raw + '/index.html' })!.goto(raw + '/index.html');
  await pick();
  releaseId = 'b0000000-0000-4000-8000-000000000002';
  await Promise.all([page.waitForResponse(raw + '/index.html'), page.clock.fastForward(40_000)]);
  await pick();
});
