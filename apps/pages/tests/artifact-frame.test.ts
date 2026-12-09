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
    // Same envelope the server's /context route returns (the polish probe
    // below serves the same shape): the client validates it field by field.
    if (pathname.endsWith('/context')) return route.fulfill({ json: {
      scope: polishScope, resource: { scope: polishScope, namespace: 'artifacts', kind: 'artifact', id },
      releaseId, principal: 'camille', canComment: true, lifecycle: true,
      bodyCodec: { format: 'plain', codecId: 'plain-v1', specDigest: 'd95074f7f1d985e67088a49cc60808997bbc8b54c430ed2f25c43448f43f7fa5', extensions: [] },
      attribution: { variant: 'human', assertionClass: 'self-declared', evidence: 'user-account' },
    } });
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

// Pages comments polish: mock-backed listing for the reader CommentLayer.
// The shell serves the real built bundle; only the comments mount is
// stubbed (context, by-resource/thread listings, lifecycle, labels), with
// mutable scenario state for resolve/reopen legs.
const polishScope = { tenantId: 't1', workspaceId: 'w1' };
const polishAnnotationId = '11111111-0000-4000-8000-000000000001';
const polishThreadId = '22222222-0000-4000-8000-000000000001';
const polishCommentId = '33333333-0000-4000-8000-000000000001';

type PolishAnchor = 'aid' | 'sel';

async function openCommentsProbe(t: TestContext, options: {
  anchor: PolishAnchor;
  lifecycle: 'open' | 'closed';
  commentsEnabled?: boolean;
  tall?: boolean;
  viewport?: { width: number; height: number };
  pageTitle?: string;
  canShare?: boolean;
  // Serve an artifacts account, so the reader header opens the Versions
  // dialog (ArtifactPublication) instead of the publish-only dialog.
  artifacts?: boolean;
  // Number of distinct open threads the probe serves (default 1).
  openThreads?: number;
  // Extra delay before the by-resource listing answers, so a test can
  // observe the header while the first listing is still in flight.
  delayThreadsByResourceMs?: number;
  // Hold these 1-based by-resource calls until releaseByResourceCall() runs (explicit gate, no timer).
  holdByResourceCalls?: readonly number[];
  // Fail the comments context call, so no client is ever opened.
  contextFails?: boolean;
  // Fail the by-resource listing, so the first list() rejects.
  byResourceFails?: boolean;
  // Answer the context with a different release, so no listing is issued.
  releaseMismatch?: boolean;
  // Fail specific 1-based listing calls (default 503); a held call fails only after its gate released.
  byResourceFailures?: readonly { call: number; status?: number }[];
  // Hold the lifecycle POST answer until releaseLifecyclePost() runs (write in flight on a release switch).
  holdLifecyclePosts?: boolean;
  // Fail the lifecycle POST with this status (write failure path).
  lifecyclePostStatus?: number;
  // Hold these 1-based context calls until releaseContextCall() runs (disposal with a pending context).
  holdContextCalls?: readonly number[];
  contextFailsFirst?: number;
  contextFailsStatus?: number;
  byResourceInvalidJsonOnCall?: number;
  // Serve a comment record without body: a raw TypeError inside list(), after the by-resource request.
  commentsRecordMalformed?: boolean;
  clock?: boolean; // install the page clock before load (fast-forward the renewal)
}) {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage(options.viewport ? { viewport: options.viewport } : {});
  if (options.viewport) await page.setViewportSize(options.viewport);
  page.setDefaultTimeout(8000);
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  const shell = createShell(site, rawBase, 'v0');
  const agent = await readFile(new URL(import.meta.resolve('@sentropic/design-system-review-core/agent')));
  const commentsEnabled = options.commentsEnabled ?? true;
  const pageErrors: string[] = [];
  let contextCalls = 0, contextFailsLeft = options.contextFailsFirst ?? 0;
  const heldContextCalls: Array<() => void> = [];
  let byResourceCalls = 0;
  const heldByResourceCalls: Array<() => void> = [];
  const heldLifecyclePosts: Array<() => void> = [];
  let releaseId = id;
  const sectionKey = () => options.anchor === 'aid'
    ? encodeAnchor({ t: 'element', v: id, aid: 'heading', sel: ':scope' })
    : encodeAnchor({ t: 'element', v: id, sel: 'p:nth-of-type(1)' });
  const resource = () => ({ scope: polishScope, namespace: 'artifacts', kind: 'artifact', id });
  const threadCount = options.openThreads ?? 1;
  const threads = Array.from({ length: threadCount }, (_, index) => {
    const suffix = String(index + 1).padStart(12, '0');
    return {
      annotationId: `11111111-0000-4000-8000-${suffix}`,
      threadId: `22222222-0000-4000-8000-${suffix}`,
      commentId: `33333333-0000-4000-8000-${suffix}`,
    };
  });
  const closedByThread = new Map(threads.map((thread) => [thread.threadId, options.lifecycle === 'closed']));
  await page.route('**/*', async (route) => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    if (pathname.endsWith('/context') && pathname.startsWith('/api/comments/')) {
      const call = contextCalls += 1;
      if (options.holdContextCalls?.includes(call)) await new Promise<void>((resolve) => heldContextCalls.push(resolve));
      if (options.contextFails || contextFailsLeft-- > 0) {
        return route.fulfill({ status: options.contextFailsStatus ?? 503, json: { code: 'unavailable' } });
      }
      const contextRelease = options.releaseMismatch ? 'b0000000-0000-4000-8000-000000000002' : releaseId;
      return route.fulfill({ json: {
        releaseId: contextRelease, principal: 'camille', canComment: true, lifecycle: true,
        scope: polishScope, resource: resource(),
        bodyCodec: { format: 'text', codecId: 'plain-v1', specDigest: 'd', extensions: [] },
        attribution: { variant: 'authenticated-human', assertionClass: 'human', evidence: 'reader-consent' },
      } });
    }
    if (pathname.endsWith('/threads/by-resource')) {
      const call = byResourceCalls += 1;
      const planned = options.byResourceFailures?.find((failure) => failure.call === call);
      if (options.holdByResourceCalls?.includes(call)) await new Promise<void>((resolve) => heldByResourceCalls.push(resolve));
      if (options.byResourceFails || planned) return route.fulfill({ status: planned?.status ?? 503, json: { code: 'unavailable' } });
      if (options.byResourceInvalidJsonOnCall === call) return route.fulfill({ status: 200, contentType: 'application/json', body: '{not json' });
      if (options.delayThreadsByResourceMs) {
        await new Promise((resolve) => setTimeout(resolve, options.delayThreadsByResourceMs));
      }
      return route.fulfill({ json: { records: threads.flatMap((thread, index) => [
        { kind: 'annotation-revision', annotationId: thread.annotationId, secondary: [],
          visualAnchors: [{ anchor: { kind: 'ui', resource: resource(), surfaceKey: sectionKey() } }], hash: `ah${index + 1}` },
        { kind: 'thread-structure-revision', threadId: thread.threadId, annotationId: thread.annotationId, hash: `sh${index + 1}` },
      ]), nextCursor: null } });
    }
    if (pathname.endsWith('/comments')) {
      const requested = pathname.split('/threads/')[1]?.split('/comments')[0];
      const thread = threads.find((entry) => entry.threadId === requested) ?? threads[0];
      return route.fulfill({ json: { records: [
        { kind: 'comment-revision', commentId: thread.commentId, threadId: thread.threadId, parentCommentId: null,
          ...(options.commentsRecordMalformed ? {} : { body: { text: 'Great heading' } }),
          provenance: { registration: { principal: 'camille', registeredAt: Date.now() } }, hash: 'ch1' },
      ], nextCursor: null } });
    }
    if (pathname.endsWith('/lifecycle') && request.method() === 'GET') {
      const threadId = pathname.split('/threads/')[1]?.split('/lifecycle')[0] ?? '';
      const isClosed = closedByThread.get(threadId) ?? false;
      return route.fulfill({ json: {
        records: isClosed ? [{ kind: 'lifecycle-event', hash: 'lh1', action: 'archive' }] : [], nextCursor: null } });
    }
    if (pathname.endsWith('/lifecycle') && request.method() === 'POST') {
      const threadId = pathname.split('/threads/')[1]?.split('/lifecycle')[0] ?? '';
      closedByThread.set(threadId, (request.postDataJSON() as { action?: string } | null)?.action !== 'restore');
      if (options.holdLifecyclePosts) await new Promise<void>((resolve) => heldLifecyclePosts.push(resolve));
      if (options.lifecyclePostStatus) return route.fulfill({ status: options.lifecyclePostStatus, json: { code: 'boom' } });
      return route.fulfill({ json: { hash: 'lh9' } });
    }
    if (pathname.endsWith('/labels')) return route.fulfill({ json: { camille: 'Camille' } });
    if (pathname === '/auth/me') return route.fulfill({ json: { displayName: 'Camille', approved: true,
      ...(options.artifacts ? { artifacts: true } : {}) } });
    if (pathname === '/api/artifacts_list_versions') {
      return route.fulfill({ json: { output: { currentReleaseId: id, versions: [], nextCursor: null } } });
    }
    if (pathname === '/reader-gate') {
      return route.fulfill({ json: { releaseId, targetOrigin: raw, consentRequired: false, commentsEnabled,
        ...(options.pageTitle ? { page: { title: options.pageTitle, author: 'Camille', createdAt: '2026-01-01', canDelete: false } } : {}),
        // The server pairs owner with canShare (owner present exactly when
        // the manager may share); the share dialog requires it, so the probe
        // mirrors that contract instead of sending canShare alone.
        ...(options.canShare ? { canShare: true, owner: { emailHint: 'camille@example.test', isYou: true } } : {}) } });
    }
    if (pathname === '/reader-activation') return route.fulfill({ json: { targetOrigin: raw } });
    if (origin === raw && pathname === '/_reader/bridge') {
      return route.fulfill({ contentType: 'text/html', body: `<script>
      parent.postMessage({type:'reader-nonce',nonce:'${'A'.repeat(43)}'}, '${site}');
      onmessage = () => parent.postMessage({type:'reader-active'}, '${site}');</script>` });
    }
    if (origin === raw && pathname === '/_reader/agent.js') return route.fulfill({ contentType: 'text/javascript', body: agent });
    if (origin === raw && pathname === '/index.html') {
      return route.fulfill({ contentType: 'text/html', body:
      `<head></head>${options.tall ? '<div style="height:3000px">Spacer</div>' : ''}<h1 data-anchor-id="heading">Published page</h1><p>Intro paragraph</p><script defer src="/_reader/agent.js"></script>`,
      headers: { 'Content-Security-Policy': rawCsp(site) } });
    }
    const response = await shell.render(pathname, id);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) }) : route.abort();
  });
  if (options.clock) await page.clock.install();
  await page.goto(`${site}/p/${id}`);
  return {
    page, byResourceCalls: () => byResourceCalls, contextCalls: () => contextCalls, pageErrors: () => pageErrors,
    relistDemands: () => page.evaluate(() => (globalThis as { __readerRelistDemands?: { count: number } }).__readerRelistDemands?.count ?? -1),
    releaseByResourceCall: () => heldByResourceCalls.splice(0).forEach((release) => release()),
    releaseLifecyclePost: () => heldLifecyclePosts.splice(0).forEach((release) => release()),
    releaseContextCall: () => heldContextCalls.splice(0).forEach((release) => release()),
    changeRelease: () => { releaseId = 'b0000000-0000-4000-8000-000000000002'; },
  };
}

async function liveText(page: import('playwright-core').Page): Promise<string> {
  return (await page.locator('.st-review-layer__sr-live').textContent()) ?? '';
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type LabelProbe = { getAttribute(name: string): Promise<string | null> };
const waitForLabel = async (button: LabelProbe, expected: string, ms = 30_000) => { for (const end = Date.now() + ms; Date.now() < end && await button.getAttribute('aria-label') !== expected;) await sleep(250); return await button.getAttribute('aria-label'); };
const until = async (cond: () => boolean, ms = 20_000) => { for (const end = Date.now() + ms; !cond() && Date.now() < end;) await sleep(100); };

async function openHeaderProbe(t: TestContext, options: Partial<Parameters<typeof openCommentsProbe>[1]> = {}) {
  const probe = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', openThreads: 4, viewport: { width: 1280, height: 800 }, ...options });
  const button = probe.page.getByRole('button', { name: /Commentaires/ });
  await button.waitFor({ timeout: 30_000 });
  return { ...probe, button };
}

// The app's listing coordinator has recorded at least `count` relist demands.
const waitForDemands = (page: import('playwright-core').Page, count: number) =>
  page.waitForFunction((n) => ((globalThis as { __readerRelistDemands?: { count: number } }).__readerRelistDemands?.count ?? -1) >= (n ?? 0), count);
// Drain the app's pending promise continuations (microtask barrier, no timer).
const drainApp = (page: import('playwright-core').Page) => page.evaluate(async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); });
// One panel write (lifecycle action on the nth thread card); resolves once the POST answer arrived.
async function panelWrite(page: import('playwright-core').Page, card: number, action: 'Resolve' | 'Reopen' = 'Resolve') {
  const back = page.getByRole('button', { name: 'All threads', exact: true });
  if (await back.count()) await back.click();
  await page.locator('button.st-review-panel__thread-card').nth(card).click({ timeout: 15_000 });
  await Promise.all([page.getByRole('button', { name: action, exact: true }).first().click(), page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/lifecycle'))]);
}
// Open the panel (if needed) and perform one lifecycle write on the first thread card.
async function openAndWrite(page: import('playwright-core').Page, button: import('playwright-core').Locator, action: 'Resolve' | 'Reopen') {
  if (await button.getAttribute('aria-expanded') !== 'true') await button.click();
  const back = page.getByRole('button', { name: 'All threads', exact: true });
  if (await back.count()) await back.click();
  await page.locator('button.st-review-panel__thread-card').first().click({ timeout: 15_000 });
  await panelWrite(page, 0, action);
}

// Single-flight listing: a write-triggered relisting demanded while another listing
// is in flight queues and runs once after it settles — never overlapping. Call 2 is
// held behind an explicit gate and the second write synchronizes on the relist DEMAND
// (the coordinator's counter), not on the POST response.
test('a write-triggered relisting is serialized behind the in-flight listing', { timeout: 120_000 }, async (t) => {
  const { page, button, byResourceCalls, relistDemands, releaseByResourceCall } = await openHeaderProbe(t, { lifecycle: 'open', openThreads: 2, holdByResourceCalls: [2], byResourceFailures: [{ call: 2, status: 403 }] });
  assert.equal(await waitForLabel(button, 'Commentaires, 2 fils ouverts'), 'Commentaires, 2 fils ouverts');
  await button.click();
  await page.locator('button.st-review-panel__thread-card').first().waitFor({ timeout: 15_000 });
  await panelWrite(page, 0); // demand 2 starts call 2, held by the gate
  await until(() => byResourceCalls() >= 2);
  assert.equal(byResourceCalls(), 2); // call 2 arrived and stays held
  await panelWrite(page, 1); // the second write settles while call 2 is held
  await waitForDemands(page, 3); // the relist demand was recorded
  assert.equal(await relistDemands(), 3);
  assert.equal(byResourceCalls(), 2); // queued, not started: still one listing in flight
  releaseByResourceCall(); // held call 2 settles (403), freeing the queued relist
  await until(() => byResourceCalls() >= 3);
  assert.equal(byResourceCalls(), 3); // the queued relist started exactly once, after call 2 settled
  // Call 2 failed 403 (header went bare); only the queued relist (call 3) names a count again.
  assert.equal(await waitForLabel(button, 'Commentaires, 0 fil ouvert', 20_000), 'Commentaires, 0 fil ouvert');
});

// A write started on release A must not relist against B once B has loaded: the
// write's POST answer is held by a gate, the release switches while it is in
// flight, and B's own listing is established (call count + label + demand)
// before the stale write completes.
test('a write started on release A that completes after B loads does not list against B', { timeout: 120_000 }, async (t) => {
  const { page, button, byResourceCalls, relistDemands, changeRelease, releaseLifecyclePost } = await openHeaderProbe(t, { lifecycle: 'closed', openThreads: 1, clock: true, holdLifecyclePosts: true });
  assert.equal(await waitForLabel(button, 'Commentaires, 0 fil ouvert'), 'Commentaires, 0 fil ouvert');
  await button.click();
  await page.getByText('Great heading').waitFor({ timeout: 15_000 });
  await page.locator('button.st-review-panel__thread-card').first().click({ timeout: 15_000 });
  const post = page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/lifecycle'));
  const sent = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname.endsWith('/lifecycle'));
  await page.getByRole('button', { name: 'Reopen', exact: true }).first().click();
  await sent; // the write is in flight, its answer held by the probe gate
  changeRelease();
  await page.clock.fastForward(40_000); // the renewal picks the new gate release up: resetReview drops session A
  await until(() => byResourceCalls() >= 2);
  assert.equal(byResourceCalls(), 2); // A's listing plus B's own initial listing, nothing else
  assert.equal(await waitForLabel(button, 'Commentaires, 1 fil ouvert', 15_000), 'Commentaires, 1 fil ouvert'); // B settled on its own count
  assert.equal(await relistDemands(), 2); // exactly A's and B's initial listing demands
  releaseLifecyclePost(); // the stale write's answer lands only now, after B loaded
  await post;
  await drainApp(page); // the app's write continuation ran: no relist demand may appear
  assert.equal(await relistDemands(), 2); // no relist demand from the stale write
  assert.equal(byResourceCalls(), 2); // nothing listed against B
});

// Session isolation: a held listing of release A must not block B's first
// listing, and A's late (failing) completion must not write anything into B.
// The hold is an explicit probe gate — the planned 403 is served only once the
// gate releases the call, so A really is still in flight while B settles.
test('a pending listing of A neither blocks nor pollutes B after a release switch', { timeout: 120_000 }, async (t) => {
  const { page, button, byResourceCalls, releaseByResourceCall, changeRelease } = await openHeaderProbe(t, {
    lifecycle: 'open', openThreads: 4, clock: true, holdByResourceCalls: [1], byResourceFailures: [{ call: 1, status: 403 }],
  });
  await until(() => byResourceCalls() >= 1);
  assert.equal(byResourceCalls(), 1); // A's listing is in flight, held by the gate
  changeRelease();
  await page.clock.fastForward(40_000); // the renewal picks the new gate release up
  await until(() => byResourceCalls() >= 2);
  assert.equal(byResourceCalls(), 2); // B's first listing was issued while A's held call 1 is still pending
  assert.equal(await waitForLabel(button, 'Commentaires, 4 fils ouverts', 30_000), 'Commentaires, 4 fils ouverts'); // B settled on its own count
  releaseByResourceCall(); // A's held call 1 now completes with 403
  await drainApp(page);
  assert.equal(byResourceCalls(), 2); // nothing relisted
  assert.equal(await button.getAttribute('aria-label'), 'Commentaires, 4 fils ouverts'); // A's 403 wrote nothing: no 'unavailable'
});

// A relist queued behind A's in-flight listing is owned by A's session: after
// the switch to B it must not run against B. Call 2 is held by the gate, the
// second write's relist queues behind it (demand observed), then the release
// switch drops A's flight and queue.
test('a relist queued in session A does not run in session B', { timeout: 120_000 }, async (t) => {
  const { page, button, byResourceCalls, relistDemands, releaseByResourceCall, changeRelease } = await openHeaderProbe(t, { lifecycle: 'open', openThreads: 2, clock: true, holdByResourceCalls: [2] });
  assert.equal(await waitForLabel(button, 'Commentaires, 2 fils ouverts'), 'Commentaires, 2 fils ouverts');
  await button.click();
  await page.locator('button.st-review-panel__thread-card').first().waitFor({ timeout: 15_000 });
  await panelWrite(page, 0); // demand 2 starts call 2, held by the gate
  await until(() => byResourceCalls() >= 2);
  await panelWrite(page, 1); // the second write's relist queues behind held call 2
  await waitForDemands(page, 3);
  assert.equal(byResourceCalls(), 2); // queued, not started
  changeRelease();
  await page.clock.fastForward(40_000); // switch to B: resetReview drops A's flight and queue
  await until(() => byResourceCalls() >= 3);
  assert.equal(byResourceCalls(), 3); // A's held call 2 plus B's own initial listing, nothing else
  assert.equal(await waitForLabel(button, 'Commentaires, 0 fil ouvert', 20_000), 'Commentaires, 0 fil ouvert'); // B settled (both threads resolved by the two writes)
  releaseByResourceCall(); // A's held call 2 settles now
  await drainApp(page);
  assert.equal(byResourceCalls(), 3); // the queued relist did not run against B
  assert.equal(await relistDemands(), 4); // A initial + two writes + B initial — the queued relist added none
});

// Disposal with a pending context response: unmounting the reader while the
// context answer is held must leave no live pipeline — releasing the gate
// afterwards issues no listing and raises no page error.
test('disposing the reader while the context response is pending issues no listing afterwards', { timeout: 60_000 }, async (t) => {
  const { page, contextCalls, byResourceCalls, releaseContextCall, pageErrors } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', holdContextCalls: [1] });
  await until(() => contextCalls() >= 1);
  await page.goto(site); // unmount the Reader while the context answer is held
  releaseContextCall();
  await drainApp(page); // any (buggy) continuation of the old component would run here
  assert.equal(contextCalls(), 1);
  assert.equal(byResourceCalls(), 0); // no client opened, no listing issued
  assert.deepEqual(pageErrors(), []);
});

// Disposal with a pending listing: the held listing settling into the disposed
// component writes nothing, relists nothing and errors nowhere.
test('disposing the reader while a listing is pending writes nothing and errors nowhere', { timeout: 60_000 }, async (t) => {
  const { page, byResourceCalls, releaseByResourceCall, pageErrors } = await openHeaderProbe(t, { lifecycle: 'open', openThreads: 2, holdByResourceCalls: [1] });
  await until(() => byResourceCalls() >= 1);
  await page.goto(site); // unmount while the first listing is held
  releaseByResourceCall();
  await drainApp(page);
  assert.equal(byResourceCalls(), 1); // no relist, no further listing
  assert.deepEqual(pageErrors(), []);
});

// Write-completion contract: the callback settles on the WRITE itself. On success
// the same action can be submitted again while the relist is still held (both
// relists queue into exactly one run); on failure the callback rejects, the inline
// error shows, no top Alert appears and no relist is issued.
test('the write callback settles on the write itself, on success and on failure', { timeout: 120_000 }, async (t) => {
  const ok = await openHeaderProbe(t, { lifecycle: 'closed', openThreads: 1, holdByResourceCalls: [2] });
  assert.equal(await waitForLabel(ok.button, 'Commentaires, 0 fil ouvert'), 'Commentaires, 0 fil ouvert');
  await ok.button.click();
  await ok.page.getByText('Great heading').waitFor({ timeout: 15_000 });
  await ok.page.locator('button.st-review-panel__thread-card').first().click({ timeout: 15_000 });
  const reopen = ok.page.getByRole('button', { name: 'Reopen', exact: true }).first();
  await reopen.click();
  await until(() => ok.byResourceCalls() >= 2); // the post-write relist (call 2) is held by the gate
  await reopen.click(); // the same action again, before refreshed state arrived
  await until(() => ok.byResourceCalls() >= 2);
  await waitForDemands(ok.page, 3); // both writes demanded a relist
  assert.equal(ok.byResourceCalls(), 2); // both relists queued behind held call 2, none started
  ok.releaseByResourceCall();
  await until(() => ok.byResourceCalls() >= 3);
  assert.equal(ok.byResourceCalls(), 3); // the queued relist ran exactly once for both writes
  assert.equal(await waitForLabel(ok.button, 'Commentaires, 1 fil ouvert', 20_000), 'Commentaires, 1 fil ouvert');

  const failing = await openHeaderProbe(t, { lifecycle: 'open', openThreads: 1, lifecyclePostStatus: 500 });
  assert.equal(await waitForLabel(failing.button, 'Commentaires, 1 fil ouvert'), 'Commentaires, 1 fil ouvert');
  await failing.button.click();
  await failing.page.getByText('Great heading').waitFor({ timeout: 15_000 });
  await failing.page.locator('button.st-review-panel__thread-card').first().click({ timeout: 15_000 });
  await failing.page.getByRole('button', { name: 'Resolve', exact: true }).first().click();
  await failing.page.getByText('La résolution a échoué.').waitFor({ timeout: 15_000 }); // inline error from the rejected callback
  await drainApp(failing.page);
  assert.equal(await failing.page.locator('.reader-error').count(), 0); // a write failure never raises the top Alert
  assert.equal(failing.byResourceCalls(), 1); // no relist after a failed write
});

// B1: a manual (write-triggered) relist queued behind an in-flight listing
// must survive an automatic retry queued behind the same listing. Both enqueue
// orders are driven: manual-then-retry and retry-then-manual. In both, the
// held listing A succeeds, the terminal settlement invalidates only the retry
// token, and the queued MANUAL relist still runs exactly once.
test('a queued manual relist survives a queued automatic retry, in both enqueue orders', { timeout: 180_000 }, async (t) => {
  const run = async (retryFirst: boolean) => {
    const probe = await openHeaderProbe(t, { lifecycle: 'open', openThreads: 3, clock: true, byResourceFailures: [{ call: 2 }], holdByResourceCalls: [3] });
    const { page, button, byResourceCalls, releaseByResourceCall } = probe;
    assert.equal(await waitForLabel(button, 'Commentaires, 3 fils ouverts'), 'Commentaires, 3 fils ouverts');
    await button.click();
    await page.locator('button.st-review-panel__thread-card').first().waitFor({ timeout: 15_000 });
    await panelWrite(page, 0); // relist call 2 fails 503: a retry is armed (~2 s on the page clock)
    await until(() => byResourceCalls() >= 2);
    assert.equal(await waitForLabel(button, 'Commentaires, chargement'), 'Commentaires, chargement'); // retry armed: loading, not bare
    await panelWrite(page, 1); // relist call 3 = listing A, held by the gate
    await until(() => byResourceCalls() >= 3);
    if (retryFirst) {
      await page.clock.fastForward(2_000); // the retry timer fires and queues behind A
      await waitForDemands(page, 4);
      await panelWrite(page, 2); // the manual relist queues after the retry
      await waitForDemands(page, 5);
    } else {
      await panelWrite(page, 2); // the manual relist queues first
      await waitForDemands(page, 4);
      await page.clock.fastForward(2_000); // the retry timer fires and queues behind A
      await waitForDemands(page, 5);
    }
    assert.equal(byResourceCalls(), 3); // both demands queued, not started
    releaseByResourceCall(); // listing A (call 3) succeeds: settlement invalidates only the retry token
    await until(() => byResourceCalls() >= 4);
    assert.equal(byResourceCalls(), 4); // the queued MANUAL relist still ran, exactly once
    assert.equal(await waitForLabel(button, 'Commentaires, 0 fil ouvert', 20_000), 'Commentaires, 0 fil ouvert'); // all three threads resolved by the three writes
  };
  await run(false); // manual queued first, then the retry overwrites nothing
  await run(true); // retry queued first, then the manual demand
});

// Bounded retry with the complete header sequence: loading while the first
// listing is held, still loading (not bare) while the retry is armed, then the
// recovered count — and the load Alert is shown on failure and cleared on recovery.
test('a transient 503 listing recovers automatically, with the full header label sequence and alert clearance', { timeout: 120_000 }, async (t) => {
  const { page, button, byResourceCalls, releaseByResourceCall } = await openHeaderProbe(t, { byResourceFailures: [{ call: 1 }], clock: true, holdByResourceCalls: [1] });
  assert.equal(await waitForLabel(button, 'Commentaires, chargement'), 'Commentaires, chargement'); // first listing in flight
  await until(() => byResourceCalls() >= 1); // call 1 arrived and is held
  releaseByResourceCall(); // call 1 fails 503: retry armed
  assert.equal(await waitForLabel(button, 'Commentaires, chargement'), 'Commentaires, chargement'); // retry armed: loading, not bare
  await page.getByText('Les commentaires ne sont pas disponibles.').waitFor({ timeout: 15_000 }); // the Alert shows on failure
  await page.clock.fastForward(2_000); // the armed retry runs
  await until(() => byResourceCalls() >= 2);
  assert.equal(byResourceCalls(), 2); // exactly one automatic retry, no more
  assert.equal(await waitForLabel(button, 'Commentaires, 4 fils ouverts', 20_000), 'Commentaires, 4 fils ouverts');
  assert.equal(await page.getByText('Les commentaires ne sont pas disponibles.').count(), 0); // the Alert cleared on recovery
});

// Exact retry exhaustion: a persistent transient 503 is attempted exactly three
// times (initial + 2 retries) and then settles bare — never a fourth listing.
test('a persistent 503 is attempted exactly three times and then settles bare', { timeout: 120_000 }, async (t) => {
  const { page, button, byResourceCalls } = await openHeaderProbe(t, { byResourceFailures: [{ call: 1 }, { call: 2 }, { call: 3 }], clock: true });
  await until(() => byResourceCalls() >= 1);
  await page.clock.fastForward(2_000); // retry 1
  await until(() => byResourceCalls() >= 2);
  await page.clock.fastForward(8_000); // retry 2
  await until(() => byResourceCalls() >= 3);
  assert.equal(byResourceCalls(), 3);
  await page.clock.fastForward(20_000); // past any further retry slot
  assert.equal(byResourceCalls(), 3); // exhausted: no fourth listing
  assert.equal(await waitForLabel(button, 'Commentaires', 20_000), 'Commentaires'); // settled bare, not stuck on loading
});

// Retry budget (per failure episode, consumed when a timer is armed): after a recovery the
// budget replenishes, and a cancelled retry leaves no residue — both episodes use 3 attempts.
test('the retry budget replenishes after a recovery and a cancelled retry leaves no residue', { timeout: 180_000 }, async (t) => {
  const exhaust = async (page: import('playwright-core').Page, calls: () => number, start: number) => { // 2 s then 8 s delays
    await page.clock.fastForward(2_000);
    await until(() => calls() >= start + 1);
    await page.clock.fastForward(8_000);
    await until(() => calls() >= start + 2);
    await page.clock.fastForward(20_000);
    assert.equal(calls(), start + 2); // exactly two retries: the episode got the full budget
  };
  // Episode 1: 503, then recovery via the armed retry (call 2 succeeds, budget reset).
  const recovered = await openHeaderProbe(t, { lifecycle: 'closed', openThreads: 1, clock: true, byResourceFailures: [{ call: 1 }, { call: 3 }, { call: 4 }, { call: 5 }] });
  await until(() => recovered.byResourceCalls() >= 1);
  await recovered.page.clock.fastForward(2_000); // the armed retry runs: call 2 succeeds
  await until(() => recovered.byResourceCalls() >= 2);
  assert.equal(await waitForLabel(recovered.button, 'Commentaires, 0 fil ouvert', 20_000), 'Commentaires, 0 fil ouvert');
  await openAndWrite(recovered.page, recovered.button, 'Reopen'); // relist call 3 fails 503: a NEW episode
  await until(() => recovered.byResourceCalls() >= 3);
  await exhaust(recovered.page, recovered.byResourceCalls, 3);
  // Episode 2: an armed retry queued behind a held manual relist is cancelled when it succeeds.
  const cancelled = await openHeaderProbe(t, { lifecycle: 'closed', openThreads: 1, clock: true, byResourceFailures: [{ call: 2 }, { call: 4 }, { call: 5 }, { call: 6 }], holdByResourceCalls: [3] });
  assert.equal(await waitForLabel(cancelled.button, 'Commentaires, 0 fil ouvert'), 'Commentaires, 0 fil ouvert');
  await openAndWrite(cancelled.page, cancelled.button, 'Reopen'); // relist call 2 fails 503: retry armed
  await until(() => cancelled.byResourceCalls() >= 2);
  await openAndWrite(cancelled.page, cancelled.button, 'Reopen'); // relist call 3 starts, held; the timer queues the retry behind it
  await until(() => cancelled.byResourceCalls() >= 3);
  await cancelled.page.clock.fastForward(2_000);
  cancelled.releaseByResourceCall(); // call 3 succeeds: settlement cancels the queued retry, resets the budget
  await openAndWrite(cancelled.page, cancelled.button, 'Resolve'); // relist call 4 fails 503: new episode
  await until(() => cancelled.byResourceCalls() >= 4);
  await exhaust(cancelled.page, cancelled.byResourceCalls, 4);
});
// Panel-opening recovery after a definitive listing failure.
test('opening the comments panel after a definitive failure re-issues the listing and recovers', { timeout: 120_000 }, async (t) => {
  const { page, button, byResourceCalls } = await openHeaderProbe(t, { byResourceFailures: [{ call: 1, status: 403 }], clock: true });
  assert.equal(await waitForLabel(button, 'Commentaires', 15_000), 'Commentaires'); // definitive: bare, no retry
  await page.getByText('Les commentaires ne sont pas disponibles.').waitFor({ timeout: 15_000 });
  await button.click(); // panel opens: the pipeline re-issues once
  await until(() => byResourceCalls() >= 2);
  assert.equal(byResourceCalls(), 2); // exactly one re-issue
  assert.equal(await waitForLabel(button, 'Commentaires, 4 fils ouverts', 20_000), 'Commentaires, 4 fils ouverts');
  assert.equal(await page.getByText('Les commentaires ne sont pas disponibles.').count(), 0); // Alert cleared
});

// Definitive failures settle bare with no retry (paused clock).
test('403, a raw TypeError, a malformed 200 and a 503-then-mismatch settle bare with no retry', { timeout: 180_000 }, async (t) => {
  const denied = await openHeaderProbe(t, { contextFails: true, contextFailsStatus: 403, clock: true });
  assert.equal(await waitForLabel(denied.button, 'Commentaires', 10_000), 'Commentaires');
  await denied.page.clock.fastForward(20_000); // past both retry delays
  assert.equal(denied.contextCalls(), 1);
  const broken = await openHeaderProbe(t, { commentsRecordMalformed: true, clock: true });
  assert.equal(await waitForLabel(broken.button, 'Commentaires', 10_000), 'Commentaires');
  await broken.page.clock.fastForward(20_000);
  assert.equal(broken.byResourceCalls(), 1); // one attempt: no retry
  const malformed = await openHeaderProbe(t, { byResourceInvalidJsonOnCall: 1, clock: true });
  assert.equal(await waitForLabel(malformed.button, 'Commentaires', 10_000), 'Commentaires');
  await malformed.page.clock.fastForward(20_000);
  assert.equal(malformed.byResourceCalls(), 1);
  const mismatched = await openHeaderProbe(t, { contextFailsFirst: 1, releaseMismatch: true, clock: true });
  assert.equal(await waitForLabel(mismatched.button, 'Commentaires', 30_000), 'Commentaires');
  await mismatched.page.clock.fastForward(20_000);
  assert.equal(mismatched.contextCalls(), 2); // the single armed retry ran
  assert.equal(await mismatched.button.getAttribute('aria-label'), 'Commentaires');
});

test('a definitive relisting failure cancels an armed retry timer', { timeout: 120_000 }, async (t) => {
  const { page, button, byResourceCalls } = await openHeaderProbe(t, { lifecycle: 'closed', openThreads: 1, clock: true, byResourceFailures: [{ call: 2 }, { call: 3, status: 403 }] });
  assert.equal(await waitForLabel(button, 'Commentaires, 0 fil ouvert'), 'Commentaires, 0 fil ouvert');
  await openAndWrite(page, button, 'Reopen'); // relist call 2 fails 503, arms ~2 s
  await until(() => byResourceCalls() >= 2);
  await panelWrite(page, 0, 'Reopen'); // relist call 3 fails 403
  await until(() => byResourceCalls() >= 3);
  await page.clock.fastForward(20_000); // past the armed ~2 s delay
  assert.equal(byResourceCalls(), 3); // the armed timer was cancelled: no 4th listing
  assert.equal(await waitForLabel(button, 'Commentaires', 10_000), 'Commentaires');
});

// A successful relisting cancels an armed retry timer (paused clock).
test('a successful relisting cancels an armed retry timer', { timeout: 120_000 }, async (t) => {
  const { page, button, byResourceCalls } = await openHeaderProbe(t, { lifecycle: 'closed', openThreads: 1, clock: true, byResourceFailures: [{ call: 2 }] });
  assert.equal(await waitForLabel(button, 'Commentaires, 0 fil ouvert'), 'Commentaires, 0 fil ouvert');
  await openAndWrite(page, button, 'Reopen'); // relist call 2 fails 503, arms ~2 s
  await until(() => byResourceCalls() >= 2);
  await panelWrite(page, 0, 'Reopen'); // relist call 3 succeeds, cancels the timer
  await until(() => byResourceCalls() >= 3);
  await page.clock.fastForward(20_000); // past the armed ~2 s delay
  assert.equal(byResourceCalls(), 3); // no 4th listing
  assert.equal(await waitForLabel(button, 'Commentaires, 1 fil ouvert', 15_000), 'Commentaires, 1 fil ouvert');
});

// A queued automatic retry is dropped when the in-flight relisting succeeds: no 4th listing.
test('a queued automatic retry is dropped after the in-flight relisting succeeds', { timeout: 120_000 }, async (t) => {
  const { page, button, byResourceCalls, releaseByResourceCall } = await openHeaderProbe(t, { lifecycle: 'closed', openThreads: 1, clock: true, byResourceFailures: [{ call: 2 }], holdByResourceCalls: [3] });
  assert.equal(await waitForLabel(button, 'Commentaires, 0 fil ouvert'), 'Commentaires, 0 fil ouvert');
  await openAndWrite(page, button, 'Reopen'); // relist call 2 fails 503, arms ~2 s
  await until(() => byResourceCalls() >= 2);
  await panelWrite(page, 0, 'Reopen'); // relist call 3 starts, held; the timer fires mid-flight and queues the retry
  await until(() => byResourceCalls() >= 3);
  await page.clock.fastForward(2_000);
  await waitForDemands(page, 4); // the retry queued behind held call 3
  assert.equal(byResourceCalls(), 3);
  releaseByResourceCall(); // call 3 succeeds: settlement invalidates the retry token
  await page.clock.fastForward(20_000); // past the queued retry's slot
  assert.equal(byResourceCalls(), 3); // the queued automatic retry was dropped: no 4th listing
  assert.equal(await waitForLabel(button, 'Commentaires, 1 fil ouvert', 20_000), 'Commentaires, 1 fil ouvert');
});

// Disposal during a pending retry: the session reset cancels the armed timer (paused clock).
test('a pending retry is cancelled when the frame session resets', { timeout: 120_000 }, async (t) => {
  const { page, button, byResourceCalls, changeRelease } = await openHeaderProbe(t, { lifecycle: 'closed', openThreads: 1, clock: true, byResourceFailures: [{ call: 2 }] });
  assert.equal(await waitForLabel(button, 'Commentaires, 0 fil ouvert'), 'Commentaires, 0 fil ouvert');
  await button.click();
  await page.getByText('Great heading').waitFor({ timeout: 15_000 });
  await page.locator('button.st-review-panel__thread-card').first().click({ timeout: 15_000 });
  await page.clock.fastForward(39_000); // page-time 39 s: the 40 s renewal is next
  changeRelease();
  await panelWrite(page, 0, 'Reopen'); // the write settles; relist call 2 fails 503 at ~39 s, arming the 2 s retry (due ~41 s)
  await until(() => byResourceCalls() >= 2);
  await page.clock.fastForward(1_500); // page-time ~40.5 s: the 40 s renewal fires (the ~41 s retry is not due yet)
  await until(() => byResourceCalls() >= 3); // B's own listing: the reset cancelled the retry
  assert.equal(byResourceCalls(), 3); // A's call 1, A's failed relist, B's listing
  await page.clock.fastForward(20_000); // past the stale retry's slot
  assert.equal(byResourceCalls(), 3); // the armed retry never fired: no 4th listing
  assert.equal(await waitForLabel(button, 'Commentaires, 1 fil ouvert', 20_000), 'Commentaires, 1 fil ouvert'); // B settled on its own count
});

test('the composer on a block without data-anchor-id shows a human label, never a CSS selector', { timeout: 60_000 }, async (t) => {
  const { page } = await openCommentsProbe(t, { anchor: 'sel', lifecycle: 'open' });
  const paragraph = page.frameLocator('iframe.published-page').getByText('Intro paragraph');
  await paragraph.waitFor({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Add comment' }).click();
  await paragraph.click();
  const composer = page.getByRole('dialog', { name: 'Add comment' });
  await composer.getByRole('textbox').waitFor({ timeout: 15_000 });
  // The aid-less element anchor carries only `p:nth-of-type(1)`: the reader
  // sees the neutral label instead.
  await composer.getByText('Bloc sélectionné', { exact: true }).waitFor({ timeout: 15_000 });
  assert.equal(await composer.getByText(/nth-of-type/).count(), 0);
  await composer.getByRole('button', { name: 'Cancel' }).click();
  await composer.waitFor({ state: 'hidden' });
});

test('an anchored thread never announces as orphan after reload', { timeout: 60_000 }, async (t) => {
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open' });
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1500);
  assert.ok(!/orphan/i.test(await liveText(page)), `unexpected orphan announcement: ${await liveText(page)}`);
  await page.reload();
  await heading.waitFor({ timeout: 30_000 });
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1500);
  assert.ok(!/orphan/i.test(await liveText(page)), `orphan announcement after reload: ${await liveText(page)}`);
});

test('a resolved thread stays reachable at desktop width after reload', { timeout: 90_000 }, async (t) => {
  // Tall page: the anchored block is off-screen, so no pin renders and the
  // header button is the only entry point — at every width.
  const { page } = await openCommentsProbe(t, {
    anchor: 'aid', lifecycle: 'closed', tall: true, viewport: { width: 1440, height: 900 } });
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1500);
  assert.equal(await page.locator('button.st-review-pin').count(), 0);
  await page.getByRole('button', { name: /Commentaires/ }).click();
  await page.getByText('Great heading').waitFor({ timeout: 15_000 });
  await page.locator('button.st-review-panel__thread-card').first().click();
  const reopen = page.getByRole('button', { name: 'Reopen', exact: true }).first();
  await reopen.waitFor({ timeout: 15_000 });
  const answer = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === 'POST' && url.pathname.endsWith('/lifecycle');
  });
  await reopen.click();
  assert.equal((await answer).status(), 200);
  await page.getByRole('button', { name: 'Resolve', exact: true }).first().waitFor({ timeout: 15_000 });
});

test('a resolved thread stays reachable at phone width through the header button', { timeout: 90_000 }, async (t) => {
  // 360 px witness for the header entry point: the anchored block is
  // off-screen on a tall page, so no pin renders and the header button is
  // the only entry point — the phone counterpart of the desktop leg above.
  const { page } = await openCommentsProbe(t, {
    anchor: 'aid', lifecycle: 'closed', tall: true, viewport: { width: 360, height: 800 } });
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  await page.waitForTimeout(1500);
  assert.equal(await page.locator('button.st-review-pin').count(), 0);
  await page.getByRole('button', { name: /Commentaires/ }).click();
  await page.getByText('Great heading').waitFor({ timeout: 15_000 });
  await page.locator('button.st-review-panel__thread-card').first().click();
  const reopen = page.getByRole('button', { name: 'Reopen', exact: true }).first();
  await reopen.waitFor({ timeout: 15_000 });
  const answer = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === 'POST' && url.pathname.endsWith('/lifecycle');
  });
  await reopen.click();
  assert.equal((await answer).status(), 200);
  await page.getByRole('button', { name: 'Resolve', exact: true }).first().waitFor({ timeout: 15_000 });
});

test('the header Commentaires button opens the comments panel', { timeout: 60_000 }, async (t) => {
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open' });
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
  const button = page.getByRole('button', { name: /Commentaires/ });
  await button.waitFor({ timeout: 15_000 });
  // One open thread: the DS badge carries the count into the button name.
  assert.match((await button.textContent()) ?? '', /1/);
  assert.equal(await button.getAttribute('aria-expanded'), 'false');
  await button.click();
  await page.getByText('Great heading').waitFor({ timeout: 15_000 });
  assert.equal(await button.getAttribute('aria-expanded'), 'true');

  const { page: plain } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', commentsEnabled: false });
  await plain.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' })
    .waitFor({ timeout: 30_000 });
  await plain.waitForTimeout(1500);
  assert.equal(await plain.getByRole('button', { name: /Commentaires/ }).count(), 0);
});

test('the header comments entry collapses to icon + badge below the narrow-header breakpoint', { timeout: 120_000 }, async (t) => {
  // Framecheck across the Pages narrow-header breakpoint (52rem = 832px):
  // the « Commentaires » entry must stay icon + badge at every width up to
  // the breakpoint — 360, 414, 600, 820 — so the label never retakes the
  // title column, and render its label again above it (900, 1440).
  const title = 'A fairly long published page title for the header';
  const { page } = await openCommentsProbe(t, {
    anchor: 'aid', lifecycle: 'open', viewport: { width: 360, height: 640 }, pageTitle: title });
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
  const button = page.getByRole('button', { name: /Commentaires/ });
  await button.waitFor({ timeout: 15_000 });

  const checkCollapsed = async (width: number) => {
    await page.setViewportSize({ width, height: 640 });
    // Icon + badge only: the text label is hidden, the badge keeps its
    // count, and the accessible name carries it with exact wording.
    assert.equal(await page.locator('.comments-button .comments-label').isVisible(), false);
    const badge = page.locator('.comments-button .st-badge');
    assert.equal(await badge.isVisible(), true);
    assert.equal(((await badge.textContent()) ?? '').trim(), '1');
    assert.equal(await button.getAttribute('aria-label'), 'Commentaires, 1 fil ouvert');
    assert.equal(await button.evaluate((element) => getComputedStyle(element).whiteSpace), 'nowrap');

    // Same height as the other icon header actions (the DS 2.25rem controls).
    const buttonBox = await button.boundingBox();
    const localeBox = await page.locator('.st-appChrome__localeWrap > button').boundingBox();
    assert.ok(buttonBox && localeBox);
    assert.ok(Math.abs(buttonBox.height - localeBox.height) <= 1,
      `comments entry height ${buttonBox?.height}px differs from the locale control ${localeBox?.height}px at ${width}px`);

    // The page title keeps its space and truncates with an ellipsis instead
    // of collapsing to one letter. The icon + badge entry and the other
    // DS-sized icon controls keep their width, so the bar share is measured,
    // not full width: ~36% with the badge in a headed browser (was one
    // letter « T »).
    const titleLink = page.locator('.pages-chrome .st-appChrome__navLink').first();
    const titleBox = await titleLink.boundingBox();
    const barBox = await page.locator('.pages-chrome .st-appHeader__bar').boundingBox();
    assert.ok(titleBox && barBox);
    assert.ok(titleBox.width >= barBox.width * 0.3, `title too narrow at ${width}px: ${titleBox.width}px of ${barBox.width}px`);
    assert.equal(await titleLink.evaluate((element) => getComputedStyle(element).textOverflow), 'ellipsis');
    assert.ok(((await titleLink.textContent()) ?? '').includes(title));
  };

  for (const width of [360, 414, 600, 820]) await checkCollapsed(width);

  // Just above the breakpoint the label renders again on a single line: the
  // entry keeps the icon-control height, which proves the visible label
  // does not wrap, and the accessible name is unchanged.
  await page.setViewportSize({ width: 900, height: 900 });
  assert.equal(await page.locator('.comments-button .comments-label').isVisible(), true);
  const openBox = await button.boundingBox();
  const openLocaleBox = await page.locator('.st-appChrome__localeWrap > button').boundingBox();
  assert.ok(openBox && openLocaleBox);
  assert.ok(Math.abs(openBox.height - openLocaleBox.height) <= 1,
    `comments entry wrapped above the breakpoint: ${openBox.height}px vs locale ${openLocaleBox.height}px`);
  assert.equal(await button.evaluate((element) => getComputedStyle(element).whiteSpace), 'nowrap');
  assert.equal(await button.getAttribute('aria-label'), 'Commentaires, 1 fil ouvert');

  // Desktop unchanged: the text label renders at 1440 px and the entry
  // still opens the panel.
  await page.setViewportSize({ width: 1440, height: 900 });
  assert.equal(await page.locator('.comments-button .comments-label').isVisible(), true);
  await button.click();
  await page.getByText('Great heading').waitFor({ timeout: 15_000 });

  // English locale: the same entry names its count with exact wording.
  // Wait for the listing to settle first: the header badge starts at zero
  // and only names one thread once the comments load (the CI failure at
  // :513 read the pre-listing zero).
  await page.addInitScript(() => localStorage.setItem('locale', 'en'));
  await page.reload();
  await heading.waitFor({ timeout: 30_000 });
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
  const english = page.getByRole('button', { name: /Comments/ });
  await english.waitFor({ timeout: 15_000 });
  assert.equal(await english.getAttribute('aria-label'), 'Comments, 1 open thread');
});

test('the header comments entry names a zero open-thread count in both locales', { timeout: 90_000 }, async (t) => {
  // No open thread: no badge renders, and the always-on accessible name
  // uses the singular in French (« 0 fil ouvert ») but the plural in
  // English ("0 open threads"). The header reads « Commentaires, chargement »
  // until the first listing settles, so wait for the settled zero name
  // instead of asserting the pre-listing loading name.
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'closed' });
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  const button = page.getByRole('button', { name: /Commentaires/ });
  await button.waitFor({ timeout: 15_000 });
  const waitForLabel = async (
    locator: import('playwright-core').Locator, expected: string, fallback: string,
  ) => {
    const deadline = Date.now() + 30_000;
    let label = await locator.getAttribute('aria-label');
    while (label !== expected && Date.now() < deadline) {
      await page.waitForTimeout(250);
      label = await locator.getAttribute('aria-label');
    }
    assert.equal(label, expected, `settled header name never observed (last: ${label ?? fallback})`);
  };
  await waitForLabel(button, 'Commentaires, 0 fil ouvert', 'Commentaires, chargement');
  assert.equal(await page.locator('.comments-button .st-badge').count(), 0);

  await page.addInitScript(() => localStorage.setItem('locale', 'en'));
  await page.reload();
  await heading.waitFor({ timeout: 30_000 });
  const english = page.getByRole('button', { name: /Comments/ });
  await english.waitFor({ timeout: 15_000 });
  await waitForLabel(english, 'Comments, 0 open threads', 'Comments, loading');
});

test('the header comments name shows no count while the first listing is still loading', { timeout: 120_000 }, async (t) => {
  // Delayed by-resource response with three open threads: until it settles
  // the header must not claim a zero count. Samples across the delay never
  // read « 0 fil ouvert » — they show the loading name with no badge — and
  // once the listing lands the true count (3 open threads) appears.
  const { page } = await openCommentsProbe(t, {
    anchor: 'aid', lifecycle: 'open', openThreads: 3, delayThreadsByResourceMs: 3000 });
  const button = page.getByRole('button', { name: /Commentaires/ });
  await button.waitFor({ timeout: 15_000 });
  const seen: string[] = [];
  for (let sample = 0; sample < 8; sample += 1) {
    seen.push((await button.getAttribute('aria-label')) ?? '');
    await page.waitForTimeout(250);
  }
  for (const name of seen) {
    assert.ok(!name.includes('0 fil'), `false zero count while loading: ${name}`);
  }
  assert.ok(seen.includes('Commentaires, chargement'), `loading name never observed: ${seen.join(' | ')}`);
  assert.equal(await page.locator('.comments-button .st-badge').count(), 0);
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
  assert.equal(await button.getAttribute('aria-label'), 'Commentaires, 3 fils ouverts');
  const badge = page.locator('.comments-button .st-badge');
  assert.equal(((await badge.textContent()) ?? '').trim(), '3');
});

test('a delayed listing whose context settles first never exposes the plain header name', { timeout: 120_000 }, async (t) => {
  // Context answers immediately, by-resource listing is delayed: until the
  // count is known the header stays on the loading name and never flashes
  // the plain name (reserved for error and comments-off) nor a false zero.
  // Error and comments-off legs below confirm the plain name still wins.
  const { page } = await openCommentsProbe(t, {
    anchor: 'aid', lifecycle: 'open', openThreads: 3, delayThreadsByResourceMs: 3000 });
  const button = page.getByRole('button', { name: /Commentaires/ });
  await button.waitFor({ timeout: 15_000 });
  const seen: string[] = [];
  for (let sample = 0; sample < 10; sample += 1) {
    seen.push((await button.getAttribute('aria-label')) ?? '');
    await page.waitForTimeout(200);
  }
  for (const name of seen) {
    assert.notEqual(name, 'Commentaires', `plain name exposed before count: ${seen.join(' | ')}`);
    assert.ok(!name.includes('0 fil'), `false zero count while loading: ${name}`);
  }
  assert.ok(seen.includes('Commentaires, chargement'), `loading name never observed: ${seen.join(' | ')}`);
  assert.equal(await page.locator('.comments-button .st-badge').count(), 0);
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
  assert.equal(await button.getAttribute('aria-label'), 'Commentaires, 3 fils ouverts');
  const badge = page.locator('.comments-button .st-badge');
  assert.equal(((await badge.textContent()) ?? '').trim(), '3');

  const { page: failed } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', byResourceFails: true });
  const failedHeading = failed.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await failedHeading.waitFor({ timeout: 30_000 });
  const failedButton = failed.getByRole('button', { name: /Commentaires/ });
  await failedButton.waitFor({ timeout: 15_000 });
  const failedDeadline = Date.now() + 30_000;
  let failedLabel = await failedButton.getAttribute('aria-label');
  while (failedLabel !== 'Commentaires' && Date.now() < failedDeadline) {
    await failed.waitForTimeout(250);
    failedLabel = await failedButton.getAttribute('aria-label');
  }
  assert.equal(failedLabel, 'Commentaires');

  const { page: off } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', commentsEnabled: false });
  await off.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' })
    .waitFor({ timeout: 30_000 });
  await off.waitForTimeout(1500);
  assert.equal(await off.getByRole('button', { name: /Commentaires/ }).count(), 0);
});

test('the header comments entry names a zero count when the listing holds no threads', { timeout: 90_000 }, async (t) => {
  // A listing that succeeds with no threads at all settles on the zero
  // name (never on loading) and renders no badge. This is the user with
  // zero threads from the start, distinct from the closed-thread leg.
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', openThreads: 0 });
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  const button = page.getByRole('button', { name: /Commentaires/ });
  await button.waitFor({ timeout: 15_000 });
  const deadline = Date.now() + 30_000;
  let label = await button.getAttribute('aria-label');
  while (label !== 'Commentaires, 0 fil ouvert' && Date.now() < deadline) {
    await page.waitForTimeout(250);
    label = await button.getAttribute('aria-label');
  }
  assert.equal(label, 'Commentaires, 0 fil ouvert');
  assert.equal(await page.locator('.comments-button .st-badge').count(), 0);
});

test('the header comments entry shows a plain name when the comments listing fails', { timeout: 90_000 }, async (t) => {
  // The first list() rejects: the header must leave the loading name for
  // the plain name (no count, no badge) and never read as a zero count.
  // The reader error stays the authoritative signal in the page body.
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', byResourceFails: true });
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  const button = page.getByRole('button', { name: /Commentaires/ });
  await button.waitFor({ timeout: 15_000 });
  const deadline = Date.now() + 30_000;
  let label = await button.getAttribute('aria-label');
  while (label !== 'Commentaires' && Date.now() < deadline) {
    await page.waitForTimeout(250);
    label = await button.getAttribute('aria-label');
  }
  assert.equal(label, 'Commentaires');
  assert.equal(await page.locator('.comments-button .st-badge').count(), 0);
  await page.getByText('Les commentaires ne sont pas disponibles.').waitFor({ timeout: 15_000 });
});

test('the header comments entry shows a plain name when no client will list for the release', { timeout: 90_000 }, async (t) => {
  // A failed context (no client ever opens) and a context naming another
  // release (no listing is issued) both leave the header on the plain name
  // rather than on the loading name forever.
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', contextFails: true });
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  const button = page.getByRole('button', { name: /Commentaires/ });
  await button.waitFor({ timeout: 15_000 });
  const deadline = Date.now() + 30_000;
  let label = await button.getAttribute('aria-label');
  while (label !== 'Commentaires' && Date.now() < deadline) {
    await page.waitForTimeout(250);
    label = await button.getAttribute('aria-label');
  }
  assert.equal(label, 'Commentaires');
  assert.equal(await page.locator('.comments-button .st-badge').count(), 0);

  const { page: mismatched } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open', releaseMismatch: true });
  await mismatched.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' })
    .waitFor({ timeout: 30_000 });
  const other = mismatched.getByRole('button', { name: /Commentaires/ });
  await other.waitFor({ timeout: 15_000 });
  const otherDeadline = Date.now() + 30_000;
  let otherLabel = await other.getAttribute('aria-label');
  while (otherLabel !== 'Commentaires' && Date.now() < otherDeadline) {
    await mismatched.waitForTimeout(250);
    otherLabel = await other.getAttribute('aria-label');
  }
  assert.equal(otherLabel, 'Commentaires');
  assert.equal(await mismatched.locator('.comments-button .st-badge').count(), 0);
});

test('the header keeps its no-wrap posture with the Share action visible', { timeout: 120_000 }, async (t) => {
  // Owner posture (managers): below 52rem the standalone « Partager » text
  // control leaves the bar for the existing header overflow menu (same action,
  // same accessible name), so the title keeps the same 30% readable floor as
  // the no-Share posture. At and above 52rem the text button stays on the
  // bar and the overflow menu no longer carries Share. Neither entry wraps
  // mid-word at any width.
  const title = 'A fairly long published page title for the header';
  const { page } = await openCommentsProbe(t, {
    anchor: 'aid', lifecycle: 'open', viewport: { width: 360, height: 640 }, pageTitle: title, canShare: true });
  const heading = page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' });
  await heading.waitFor({ timeout: 30_000 });
  await page.locator('button.st-review-pin').first().waitFor({ timeout: 30_000 });
  const button = page.getByRole('button', { name: /Commentaires/ });
  await button.waitFor({ timeout: 15_000 });

  const checkNarrow = async (width: number) => {
    await page.setViewportSize({ width, height: 640 });
    // The responsive header state has applied once the standalone Share
    // button is gone below the breakpoint (the overflow menu carries it).
    await page.getByRole('button', { name: /Partager/ }).waitFor({ state: 'hidden', timeout: 15_000 });
    assert.equal(await page.getByRole('button', { name: /Partager/ }).count(), 0);

    // The comments entry stays collapsed with its badge and exact name.
    assert.equal(await page.locator('.comments-button .comments-label').isVisible(), false);
    const badge = page.locator('.comments-button .st-badge');
    assert.equal(await badge.isVisible(), true);
    assert.equal(((await badge.textContent()) ?? '').trim(), '1');
    assert.equal(await button.getAttribute('aria-label'), 'Commentaires, 1 fil ouvert');
    assert.equal(await button.evaluate((element) => getComputedStyle(element).whiteSpace), 'nowrap');
    const buttonBox = await button.boundingBox();
    const localeBox = await page.locator('.st-appChrome__localeWrap > button').boundingBox();
    assert.ok(buttonBox && localeBox);
    assert.ok(Math.abs(buttonBox.height - localeBox.height) <= 1,
      `comments entry height ${buttonBox?.height}px differs from the locale control ${localeBox?.height}px at ${width}px`);

    // The title keeps its readable share and truncates with an ellipsis.
    const titleLink = page.locator('.pages-chrome .st-appChrome__navLink').first();
    const titleBox = await titleLink.boundingBox();
    const barBox = await page.locator('.pages-chrome .st-appHeader__bar').boundingBox();
    assert.ok(titleBox && barBox);
    assert.ok(titleBox.width >= barBox.width * 0.3, `title too narrow at ${width}px: ${titleBox.width}px of ${barBox.width}px`);
    assert.equal(await titleLink.evaluate((element) => getComputedStyle(element).textOverflow), 'ellipsis');
    assert.ok(((await titleLink.textContent()) ?? '').includes(title));

    // Share stays reachable through the overflow menu with the same name and
    // without wrapping.
    await page.getByRole('button', { name: 'Actions de la page', exact: true }).click();
    const shareItem = page.getByRole('menuitem', { name: 'Partager', exact: true });
    await shareItem.waitFor({ timeout: 15_000 });
    assert.equal(((await shareItem.textContent()) ?? '').trim(), 'Partager');
    assert.equal(await shareItem.locator('.st-overflowMenu__itemLabel')
      .evaluate((element) => getComputedStyle(element).whiteSpace), 'nowrap');
    await page.keyboard.press('Escape');
    await shareItem.waitFor({ state: 'hidden', timeout: 15_000 });
  };

  for (const width of [360, 414, 600, 820]) await checkNarrow(width);

  // The menu item runs the same action: it opens the sharing dialog.
  await page.setViewportSize({ width: 360, height: 640 });
  await page.getByRole('button', { name: /Partager/ }).waitFor({ state: 'hidden', timeout: 15_000 });
  await page.getByRole('button', { name: 'Actions de la page', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Partager', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: `Partager « ${title} »` });
  await dialog.waitFor({ timeout: 15_000 });
  await dialog.getByRole('button', { name: 'Fermer', exact: true }).click();
  await dialog.waitFor({ state: 'hidden', timeout: 15_000 });
  // The menu unmounted under the focused item, so the dialog returns focus
  // to the overflow trigger it was parked on, not the document body.
  const overflowTrigger = page.getByRole('button', { name: 'Actions de la page', exact: true });
  assert.equal(await overflowTrigger.evaluate((element) => element === document.activeElement), true);

  // At desktop width the text button is back on the bar without wrapping and
  // the overflow menu no longer carries Share.
  await page.setViewportSize({ width: 1440, height: 900 });
  const shareButton = page.getByRole('button', { name: 'Partager', exact: true });
  await shareButton.waitFor({ timeout: 15_000 });
  assert.equal(await shareButton.evaluate((element) => getComputedStyle(element).whiteSpace), 'nowrap');
  // The button runs the same action: it opens the sharing dialog and focus
  // returns to the button on close.
  await shareButton.click();
  const desktopDialog = page.getByRole('dialog', { name: `Partager « ${title} »` });
  await desktopDialog.waitFor({ timeout: 15_000 });
  await desktopDialog.getByRole('button', { name: 'Fermer', exact: true }).click();
  await desktopDialog.waitFor({ state: 'hidden', timeout: 15_000 });
  assert.equal(await shareButton.evaluate((element) => element === document.activeElement), true);
  await page.getByRole('button', { name: 'Actions de la page', exact: true }).click();
  assert.equal(await page.getByRole('menuitem', { name: 'Partager', exact: true }).count(), 0);
  await page.keyboard.press('Escape');
});

test('the Versions dialog returns focus to the page actions trigger', { timeout: 120_000 }, async (t) => {
  // Same freeze as the Share dialog: the menu unmounts under the focused
  // item on select, so the opener parks focus on the overflow trigger first.
  const title = 'Page des versions';
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open',
    pageTitle: title, canShare: true, artifacts: true });
  await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' })
    .waitFor({ timeout: 30_000 });
  const dialog = page.getByRole('dialog', { name: 'Versions de la page' });
  const trigger = page.getByRole('button', { name: 'Actions de la page', exact: true });
  const close = async (escape: boolean) => {
    await trigger.click();
    await page.getByRole('menuitem', { name: 'Versions', exact: true }).click();
    await dialog.waitFor({ timeout: 15_000 });
    // While the version list loads the dialog is busy and dismissible=false,
    // so wait for the settled publish form before closing either way.
    await dialog.getByRole('button', { name: 'Publier la version', exact: true }).waitFor({ timeout: 15_000 });
    if (escape) await page.keyboard.press('Escape');
    else await dialog.getByRole('button', { name: 'Fermer', exact: true }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 15_000 });
    // Never the document body: the parked trigger takes focus back.
    assert.equal(await trigger.evaluate((element) => element === document.activeElement), true,
      `focus did not return to the page actions trigger (${escape ? 'Escape' : 'close button'})`);
  };
  await page.setViewportSize({ width: 414, height: 640 });
  await close(true);
  await close(false);
  await page.setViewportSize({ width: 1440, height: 900 });
  await close(true);
  await close(false);
});

test('the publish dialog returns focus to the page actions trigger', { timeout: 120_000 }, async (t) => {
  // Non-artifacts accounts open the publish-only dialog from the same menu
  // item, so it shares the focus parking above.
  const title = 'Page à publier';
  const { page } = await openCommentsProbe(t, { anchor: 'aid', lifecycle: 'open',
    pageTitle: title, canShare: true });
  await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' })
    .waitFor({ timeout: 30_000 });
  const dialog = page.getByRole('dialog', { name: 'Publier une nouvelle version' });
  const trigger = page.getByRole('button', { name: 'Actions de la page', exact: true });
  const close = async (escape: boolean) => {
    await trigger.click();
    await page.getByRole('menuitem', { name: 'Publier une nouvelle version', exact: true }).click();
    await dialog.waitFor({ timeout: 15_000 });
    if (escape) await page.keyboard.press('Escape');
    else await dialog.getByRole('button', { name: 'Fermer', exact: true }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 15_000 });
    assert.equal(await trigger.evaluate((element) => element === document.activeElement), true,
      `focus did not return to the page actions trigger (${escape ? 'Escape' : 'close button'})`);
  };
  await page.setViewportSize({ width: 414, height: 640 });
  await close(true);
  await close(false);
  await page.setViewportSize({ width: 1440, height: 900 });
  await close(true);
  await close(false);
});

// Home listing probe: the site shell at `/` for an approved account. The
// route fallback renders the shell without a page id on purpose: passing the
// reader id sets data-mode=artifact and mounts the reader instead of the
// home listing, so no page card ever appears.
async function openPagesHomeProbe(t: TestContext, options: {
  artifacts?: boolean;
  admin?: boolean;
  browserUpload?: boolean;
  viewport?: { width: number; height: number };
}) {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage(options.viewport ? { viewport: options.viewport } : {});
  if (options.viewport) await page.setViewportSize(options.viewport);
  page.setDefaultTimeout(8000);
  const shell = createShell(site, rawBase, 'v0');
  const entry = { id: 'b0000000-0000-4000-8000-000000000003', title: 'Page de la liste', createdAt: '2026-01-01' };
  await page.route('**/*', async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/auth/me') return route.fulfill({ json: { displayName: 'Camille', email: 'camille@example.test', approved: true,
      admin: options.admin ?? false, ...(options.artifacts ? { artifacts: true } : {}),
      ...(options.browserUpload ? { browserUpload: true } : {}) } });
    if (pathname === '/api/pages') return route.fulfill({ json: [entry] });
    if (pathname === '/admin/pages') return route.fulfill({ json: [entry] });
    if (pathname === '/api/artifacts_list') return route.fulfill({ json: [entry] });
    if (pathname === '/api/artifacts_list_versions') {
      return route.fulfill({ json: { output: { currentReleaseId: id, versions: [], nextCursor: null } } });
    }
    if (pathname === '/api/artifacts_list_access') return route.fulfill({ json: [] });
    const response = await shell.render(pathname);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) }) : route.abort();
  });
  await page.goto(site);
  const card = page.getByRole('listitem').filter({ has: page.locator(`a[href="/p/${entry.id}"]`) });
  await card.waitFor({ timeout: 15_000 });
  return { page, card };
}

test('the home Versions dialog returns focus to its card button', { timeout: 120_000 }, async (t) => {
  const { page, card } = await openPagesHomeProbe(t, { artifacts: true });
  const dialog = page.getByRole('dialog', { name: 'Versions de la page' });
  const button = card.getByRole('button', { name: 'Versions', exact: true });
  const close = async (escape: boolean) => {
    await button.click();
    await dialog.waitFor({ timeout: 15_000 });
    await dialog.getByRole('button', { name: 'Publier la version', exact: true }).waitFor({ timeout: 15_000 });
    if (escape) await page.keyboard.press('Escape');
    else await dialog.getByRole('button', { name: 'Fermer', exact: true }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 15_000 });
    assert.equal(await button.evaluate((element) => element === document.activeElement), true,
      `focus did not return to the Versions button (${escape ? 'Escape' : 'close button'})`);
  };
  await page.setViewportSize({ width: 414, height: 640 });
  await close(true);
  await close(false);
  await page.setViewportSize({ width: 1440, height: 900 });
  await close(true);
  await close(false);
});

test('the home publish dialog returns focus to its card button', { timeout: 120_000 }, async (t) => {
  const { page, card } = await openPagesHomeProbe(t, {});
  const dialog = page.getByRole('dialog', { name: 'Publier une nouvelle version' });
  const button = card.getByRole('button', { name: 'Publier une nouvelle version', exact: true });
  const close = async (escape: boolean) => {
    await button.click();
    await dialog.waitFor({ timeout: 15_000 });
    if (escape) await page.keyboard.press('Escape');
    else await dialog.getByRole('button', { name: 'Fermer', exact: true }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 15_000 });
    assert.equal(await button.evaluate((element) => element === document.activeElement), true,
      `focus did not return to the publish button (${escape ? 'Escape' : 'close button'})`);
  };
  await page.setViewportSize({ width: 414, height: 640 });
  await close(true);
  await close(false);
  await page.setViewportSize({ width: 1440, height: 900 });
  await close(true);
  await close(false);
});

test('the home manage-access dialog returns focus to its card button', { timeout: 120_000 }, async (t) => {
  const { page, card } = await openPagesHomeProbe(t, { artifacts: true, admin: true });
  const dialog = page.getByRole('dialog', { name: 'Gérer les accès à « Page de la liste »' });
  const button = card.getByRole('button', { name: 'Gérer les accès', exact: true });
  await page.getByRole('button', { name: 'Toutes les pages', exact: true }).click();
  await button.waitFor({ timeout: 15_000 });
  const close = async (escape: boolean) => {
    await button.click();
    await dialog.waitFor({ timeout: 15_000 });
    if (escape) await page.keyboard.press('Escape');
    else await dialog.getByRole('button', { name: 'Fermer', exact: true }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 15_000 });
    assert.equal(await button.evaluate((element) => element === document.activeElement), true,
      `focus did not return to the manage-access button (${escape ? 'Escape' : 'close button'})`);
  };
  await page.setViewportSize({ width: 414, height: 640 });
  await close(true);
  await close(false);
  await page.setViewportSize({ width: 1440, height: 900 });
  await close(true);
  await close(false);
});

test('the home upload-files dialog returns focus to its opener', { timeout: 120_000 }, async (t) => {
  const { page } = await openPagesHomeProbe(t, { artifacts: true, browserUpload: true });
  const dialog = page.getByRole('dialog', { name: 'Publier une page' });
  const button = page.getByRole('button', { name: 'Envoyer des fichiers séparés', exact: true });
  const close = async (escape: boolean) => {
    await button.click();
    await dialog.waitFor({ timeout: 15_000 });
    if (escape) await page.keyboard.press('Escape');
    else await dialog.getByRole('button', { name: 'Fermer', exact: true }).click();
    await dialog.waitFor({ state: 'hidden', timeout: 15_000 });
    assert.equal(await button.evaluate((element) => element === document.activeElement), true,
      `focus did not return to the upload-files button (${escape ? 'Escape' : 'close button'})`);
  };
  await page.setViewportSize({ width: 414, height: 640 });
  await close(true);
  await close(false);
  await page.setViewportSize({ width: 1440, height: 900 });
  await close(true);
  await close(false);
});
