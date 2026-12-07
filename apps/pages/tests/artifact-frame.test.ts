import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test, type TestContext } from 'node:test';
import { encodeAnchor, FRAME_PROTOCOL } from '@sentropic/design-system-review-core';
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

const id = 'b0000000-0000-4000-8000-000000000001';
const raw = `https://${id}.${rawBase}`;
const attackerUrl = `${raw}/attacker.html`;

async function openReviewPage(t: TestContext, inlineScript = '', head = '', reloadHead?: string) {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const shell = createShell(site, rawBase, 'v0');
  const agent = await readFile(new URL(import.meta.resolve('@sentropic/design-system-review-core/agent')));
  let releaseId = id;
  let pageLoads = 0;
  let bridgeLoads = 0;
  const commentWrites: string[] = [];
  await page.route('**/*', async (route) => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    if (pathname.startsWith('/api/comments/') && request.method() !== 'GET') {
      commentWrites.push(`${request.method()} ${pathname}`);
      return route.abort();
    }
    if (pathname === '/auth/me') return route.fulfill({ json: { displayName: 'Camille', approved: true } });
    if (pathname === '/reader-gate') return route.fulfill({ json: { releaseId, targetOrigin: raw, consentRequired: false, commentsEnabled: true } });
    if (pathname === '/reader-activation') return route.fulfill({ json: { targetOrigin: raw } });
    if (pathname.endsWith('/context')) return route.fulfill({ json: { releaseId, principal: 'camille', canComment: true } });
    if (origin === raw && pathname === '/_reader/bridge') {
      bridgeLoads += 1;
      return route.fulfill({ contentType: 'text/html', body: `<script>
      parent.postMessage({type:'reader-nonce',nonce:'${'A'.repeat(43)}'}, '${site}');
      onmessage = () => parent.postMessage({type:'reader-active'}, '${site}');</script>` });
    }
    if (origin === raw && pathname === '/_reader/agent.js') return route.fulfill({ contentType: 'text/javascript', body: agent });
    if (request.url() === attackerUrl) return route.fulfill({ contentType: 'text/html',
      body: await readFile(new URL('./fixtures/review/attacker.html', import.meta.url)) });
    if (origin === raw && pathname === '/index.html') {
      // Later loads of the published frame can differ (e.g. a blocked first
      // load retried clean), while the other tests keep one head for every load.
      const slot = pageLoads++ === 0 ? head : (reloadHead ?? head);
      return route.fulfill({ contentType: 'text/html', body:
      `<head>${slot}</head><h1 data-anchor-id="heading">Published page</h1>${inlineScript}<script defer src="/_reader/agent.js"></script>`,
      headers: { 'Content-Security-Policy': rawCsp(site) } });
    }
    const response = await shell.render(pathname, id);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) }) : route.abort();
  });
  await page.clock.install();
  await page.goto(`${site}/p/${id}`);
  return {
    page, commentWrites,
    arm: () => page.getByRole('button', { name: 'Add comment' }).click(),
    heading: page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' }),
    composer: page.getByRole('dialog', { name: 'Add comment' }),
    changeRelease: () => { releaseId = 'b0000000-0000-4000-8000-000000000002'; },
    frameLoads: () => pageLoads,
    bridgeLoads: () => bridgeLoads,
  };
}

test('the visible review frame opens a composer and rebinds after navigation', { timeout: 60_000 }, async (t) => {
  const { page, arm, heading, composer, changeRelease } = await openReviewPage(t);
  const pick = async () => {
    await arm();
    await heading.click();
    await composer.getByRole('textbox').waitFor();
    await composer.getByRole('button', { name: 'Cancel' }).click();
  };
  await pick();
  await page.frame({ url: raw + '/index.html' })!.goto(raw + '/index.html');
  await pick();
  changeRelease();
  await Promise.all([page.waitForResponse(raw + '/index.html'), page.clock.fastForward(40_000)]);
  await pick();
  assert.equal(await page.getByText('Les commentaires ne sont pas disponibles sur cette page.').count(), 0);
});

test('a page whose meta CSP blocks the agent shows the comments-unavailable message', { timeout: 60_000 }, async (t) => {
  const { page } = await openReviewPage(t, '',
    `<meta http-equiv="Content-Security-Policy" content="script-src 'unsafe-inline'">`);
  const frame = page.locator('iframe.published-page');
  await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' }).waitFor();
  const before = await frame.boundingBox();
  await page.clock.fastForward(5_000);
  await page.getByText('Les commentaires ne sont pas disponibles sur cette page.').waitFor();
  const banner = page.locator('.reader-agent-missing');
  assert.equal(await banner.count(), 1);
  // The wrapper must win the cascade so the banner overlays the reader
  // instead of entering the grid flow and shrinking the published page.
  assert.equal(await banner.evaluate((element) => getComputedStyle(element).position), 'absolute');
  const checkOverlay = async (frameBefore: { height: number } | null) => {
    const readerBox = await page.locator('.reader').boundingBox();
    const bannerBox = await banner.boundingBox();
    const frameAfter = await frame.boundingBox();
    assert.ok(readerBox && bannerBox && frameBefore && frameAfter);
    assert.ok(bannerBox.y - readerBox.y < 64, `banner should sit near the reader top (offset ${bannerBox.y - readerBox.y}px)`);
    assert.ok(Math.abs(frameAfter.height - frameBefore.height) <= 8,
      `published frame height should not shrink (${frameBefore.height}px -> ${frameAfter.height}px)`);
  };
  await checkOverlay(before);
  // Same overlay contract on a narrow phone viewport: the banner stays an
  // overlay near the reader top and the published frame still fills the reader.
  await page.setViewportSize({ width: 360, height: 800 });
  assert.equal(await banner.evaluate((element) => getComputedStyle(element).position), 'absolute');
  const phoneReader = await page.locator('.reader').boundingBox();
  const phoneBanner = await banner.boundingBox();
  const phoneFrame = await frame.boundingBox();
  assert.ok(phoneReader && phoneBanner && phoneFrame);
  assert.ok(phoneBanner.y - phoneReader.y < 64,
    `banner should sit near the reader top on a phone viewport (offset ${phoneBanner.y - phoneReader.y}px)`);
  // The comment layer always reserves space below the frame for its flow row
  // (empty on a blocked page, but its margin still sizes the grid `auto` row).
  // Read that reservation from the DOM instead of hard-coding its size.
  const reserved = await page.locator('.reader-review .st-review-layer__flow').evaluate((element) => {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return rect.height + (Number.parseFloat(style.marginTop) || 0) + (Number.parseFloat(style.marginBottom) || 0);
  });
  assert.ok(Math.abs(phoneFrame.height - (phoneReader.height - reserved)) <= 8,
    `published frame should fill the reader minus the comment layer's reserved space (${phoneFrame.height}px vs ${phoneReader.height}px - ${reserved}px)`);
});

test('dismissing the comments-unavailable banner hides it for the page view', { timeout: 60_000 }, async (t) => {
  const { page } = await openReviewPage(t, '',
    `<meta http-equiv="Content-Security-Policy" content="script-src 'unsafe-inline'">`);
  await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' }).waitFor();
  await page.clock.fastForward(5_000);
  const banner = page.getByText('Les commentaires ne sont pas disponibles sur cette page.');
  await banner.waitFor();
  await page.getByRole('button', { name: 'Fermer' }).click();
  assert.equal(await banner.count(), 0);
  // No re-arm happens in the same view, so a further wait must not re-show it.
  await page.clock.fastForward(10_000);
  assert.equal(await banner.count(), 0);
});

test('reloading the frame re-arms the wait and a handshake clears the banner', { timeout: 60_000 }, async (t) => {
  const { page, frameLoads, bridgeLoads } = await openReviewPage(t, '',
    `<meta http-equiv="Content-Security-Policy" content="script-src 'unsafe-inline'">`, '');
  await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' }).waitFor();
  await page.clock.fastForward(5_000);
  const banner = page.getByText('Les commentaires ne sont pas disponibles sur cette page.');
  await banner.waitFor();
  assert.equal(frameLoads(), 1);
  assert.equal(bridgeLoads(), 1);
  // The reload targets only the published frame: the bridge keeps its load.
  await page.getByRole('button', { name: 'Recharger' }).click();
  await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' }).waitFor();
  await banner.waitFor({ state: 'detached' });
  assert.equal(frameLoads(), 2);
  assert.equal(bridgeLoads(), 1);
});

test('a same-realm ready and forged picks can only open an empty composer for an in-viewport anchor', { timeout: 60_000 }, async (t) => {
  const anchor = (aid: string) => encodeAnchor({ t: 'element', v: id, aid, sel: ':scope' });
  // This inline variant registers before the deferred DS agent. Both share the iframe realm.
  const { arm, composer, commentWrites } = await openReviewPage(t, `<script>
    addEventListener('message', ({ source, origin, data, ports }) => {
      if (source !== parent || origin !== ${JSON.stringify(site)} || data?.protocol !== ${JSON.stringify(FRAME_PROTOCOL)}) return;
      if (data.kind === 'hello') parent.postMessage({ protocol: data.protocol, kind: 'ready', nonce: data.nonce }, origin);
      if (data.kind !== 'bind' || ports.length !== 1) return;
      const [port] = ports;
      port.addEventListener('message', ({ data }) => {
        const { type, pickId } = JSON.parse(data);
        if (type !== 'arm') return;
        const pick = (sectionKey, x) => port.postMessage(JSON.stringify({
          type: 'picked', pickId, sectionKey, rect: { x, y: 1, width: 10, height: 10 }
        }));
        pick(${JSON.stringify(anchor('forged-offscreen'))}, innerWidth + 1000);
        pick(${JSON.stringify(anchor('forged-visible'))}, 1);
      });
      port.start();
    });
  </script>`);

  await arm();
  // A host that accepts the first pick consumes the capture and displays its anchor instead.
  await composer.getByRole('textbox').waitFor();
  assert.equal(await composer.getByText('#forged-visible', { exact: true }).count(), 1);
  assert.equal(await composer.getByRole('textbox').inputValue(), '');
  assert.equal(await composer.getByRole('alert').count(), 0);
  await composer.getByRole('button', { name: 'Cancel' }).click();
  await composer.waitFor({ state: 'hidden' });
  assert.deepEqual(commentWrites, []);
});

test('the DS wrong-origin frame is refused during a live capture', { timeout: 60_000 }, async (t) => {
  const { page, arm, heading, composer } = await openReviewPage(t);
  await page.addInitScript(({ url, protocol }) => {
    if (location.href !== url) return;
    addEventListener('DOMContentLoaded', () => { document.documentElement.dataset.bound ??= 'false'; });
    addEventListener('message', ({ data }) => {
      if (data?.protocol === protocol && data.kind === 'bind') document.documentElement.dataset.bound = 'true';
    });
  }, { url: attackerUrl, protocol: FRAME_PROTOCOL });
  await arm();
  const origin = await page.evaluate(({ url, protocol }) => new Promise<string>((resolve) => {
    const iframe = document.createElement('iframe');
    iframe.sandbox.add('allow-scripts'); // The DS fixture's frame has an opaque origin.
    iframe.hidden = true;
    iframe.src = url;
    const ready = (event: MessageEvent) => {
      if (event.source !== iframe.contentWindow || event.data?.protocol !== protocol || event.data.kind !== 'ready') return;
      window.removeEventListener('message', ready);
      resolve(event.origin);
    };
    window.addEventListener('message', ready);
    document.body.append(iframe);
  }), { url: attackerUrl, protocol: FRAME_PROTOCOL });
  assert.equal(origin, 'null');
  await heading.click();
  await composer.getByText('#heading', { exact: true }).waitFor();
  assert.equal(await page.frameLocator(`iframe[src="${attackerUrl}"]`).locator('html').getAttribute('data-bound'), 'false');
});
