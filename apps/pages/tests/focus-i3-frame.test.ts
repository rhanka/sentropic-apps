import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { chromium, type Browser, type Page, type Route } from 'playwright-core';
import { rawCsp } from '../server/router.ts';
import { bytesDigestOf, mintDocumentToken } from '../server/focus-token.ts';
import { createShell } from '../shell/svelte/host.ts';
import agentDouble from './fixtures/review/focus-agent-double.mjs';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { rawBase, site } from './fixtures/v0/server-http.ts';

// I3 T10/T11 frame suite (DESIGN §7): shell + 0.3.0 agent double + fake comments backend. Router mint: focus-router-i3.
const id = 'b0000000-0000-4000-8000-000000000001';
const releaseId = 'b0000000-0000-4000-8000-000000000002';
const raw = `https://${id}.${rawBase}`;
const secret = Buffer.alloc(32, 9);
const entryToken = mintDocumentToken(secret, {
  artifactId: id, releaseId, storedPath: 'index.html', bytesDigest: bytesDigestOf(Buffer.from('stored bytes')),
});
const wrongToken = mintDocumentToken(secret, {
  artifactId: id, releaseId: 'b0000000-0000-4000-8000-000000000009', storedPath: 'index.html', bytesDigest: bytesDigestOf(Buffer.from('stored bytes')),
});
const otherArtifactToken = mintDocumentToken(secret, {
  artifactId: 'b0000000-0000-4000-8000-00000000000f', releaseId, storedPath: 'index.html', bytesDigest: bytesDigestOf(Buffer.from('stored bytes')),
});

const scope = { tenantId: 'pages-test', workspaceId: 'personal:owner' };
const resource = { scope, namespace: 'artifacts', kind: 'artifact', id };
const source = { variant: 'observed', sourceVersion: releaseId, evidence: 'reader-consent' };
const anchor = { kind: 'ui', resource, source, surfaceKey: 'heading', renderVersion: releaseId };
const annotationId = 'b0000000-0000-4000-8000-000000000010';
const threadId = 'b0000000-0000-4000-8000-000000000011';
const commentId = 'b0000000-0000-4000-8000-000000000012';
const seededRecords = () => ([
  { kind: 'annotation-revision', annotationId, hash: 'annotation-hash',
    primary: { resource, source }, secondary: [],
    visualAnchors: [{ anchor, frame: { width: 800, height: 600, digest: 'd' }, shape: { kind: 'box', x: 0, y: 0, width: 10, height: 10 }, shapeId: 'pick' }],
    body: { text: 'pin', codec: {} }, provenance: { attribution: {} } },
  { kind: 'thread-structure-revision', threadId, hash: 'thread-hash', annotationId,
    primary: { resource, source }, provenance: { attribution: {} } },
  { kind: 'comment-revision', commentId, threadId, parentCommentId: null,
    body: { text: 'seeded', codec: {} },
    provenance: { registration: { principal: 'owner', registeredAt: 1_700_000_000_000 } } },
]);

// Spliced and expected tokens are independent inputs (FM1b splices a foreign
// token while the backend expects the genuine one, so the read truly rejects).
type HarnessOptions = { spliced?: string; expected?: string; serveAgent?: boolean };
type Harness = {
  page: Page; writes: string[]; listCalls: number; readCalls: number; createdAnchors: unknown[];
  agentRequests: number; setExpected(token: string): void; setServeAgent(flag: boolean): void;
  challenges(): Promise<number>; challengeValues(): Promise<string[]>; readys(): Promise<number>;
};

async function openI3Page(t: TestContext, options: HarnessOptions = {}): Promise<Harness> {
  const spliced = options.spliced ?? entryToken;
  let expected = options.expected ?? entryToken;
  let serveAgent = options.serveAgent ?? true;
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6_000);
  const shell = createShell(site, rawBase, 'v0');
  const writes: string[] = [];
  const createdAnchors: unknown[] = [];
  let listCalls = 0;
  let readCalls = 0;
  let agentRequests = 0;
  const comments = (route: Route) => {
    const request = route.request();
    const headers = request.headers();
    const { pathname } = new URL(request.url());
    if (pathname.endsWith('/context')) {
      return route.fulfill({ json: {
        scope, resource, principal: 'owner', canComment: true, lifecycle: true,
        releaseId, bodyCodec: { format: 'plain', codecId: 'c', specDigest: 'd', extensions: [] },
        attribution: { variant: 'authenticated-human', assertionClass: 'a', evidence: 'reader-consent' },
      } });
    }
    if (request.method() === 'GET' && pathname.endsWith('/comments')) readCalls += 1;
    if (headers['x-pages-doctoken'] !== expected) return route.fulfill({ status: 403, json: { code: 'document_token_invalid' } });
    if (request.method() === 'POST') writes.push(`${request.method()} ${pathname}`);
    if (pathname.endsWith('/annotations')) {
      createdAnchors.push(JSON.parse(request.postData() ?? '{}'));
      return route.fulfill({ json: { hash: 'annotation-hash' } });
    }
    if (pathname.endsWith('/threads') && request.method() === 'POST') return route.fulfill({ json: { hash: 'thread-hash' } });
    if (pathname.endsWith('/lifecycle') && request.method() === 'POST') return route.fulfill({ json: { hash: 'lifecycle-hash' } });
    if (request.method() === 'POST') return route.fulfill({ json: { hash: 'comment-hash' } });
    if (pathname.endsWith('/by-resource')) return route.fulfill({ json: { records: seededRecords(), nextCursor: null } });
    if (pathname.endsWith('/comments')) {
      listCalls += 1;
      return route.fulfill({ json: { records: [seededRecords()[2]], nextCursor: null } });
    }
    if (pathname.endsWith('/lifecycle')) return route.fulfill({ json: { records: [], nextCursor: null } });
    if (pathname.endsWith('/labels')) return route.fulfill({ json: { owner: 'Owner' } });
    return route.abort();
  };
  await page.route('**/*', async (route) => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    if (pathname.startsWith('/api/comments/')) return comments(route);
    if (pathname === '/auth/me') return route.fulfill({ json: { displayName: 'Camille', approved: true } });
    if (pathname === '/reader-gate') return route.fulfill({ json: { releaseId, targetOrigin: raw, consentRequired: false, commentsEnabled: true, focusIdentity: true } });
    if (pathname === '/reader-activation') return route.fulfill({ json: { targetOrigin: raw } });
    if (origin === raw && pathname === '/_reader/bridge') {
      return route.fulfill({ contentType: 'text/html', body: `<script>
        parent.postMessage({type:'reader-nonce',nonce:'${'A'.repeat(43)}'}, '${site}');
        onmessage = () => parent.postMessage({type:'reader-active'}, '${site}');</script>` });
    }
    if (origin === raw && pathname === '/_reader/agent.js') {
      agentRequests += 1;
      if (!serveAgent) return route.abort();
      return route.fulfill({ contentType: 'text/javascript', body: agentDouble +
        ';{addEventListener("message",function(e){if(e.data&&e.data.protocol==="stp.review/1"&&e.data.type==="challenge"){window.__challenges=(window.__challenges|0)+1;window.__challengeValues=window.__challengeValues||[];window.__challengeValues.push(e.data.challenge);}});}' });
    }
    if (origin === raw && pathname === '/index.html') {
      const meta = spliced ? `<meta name="sentropic-reader-document" content="${spliced}">` : '';
      return route.fulfill({ contentType: 'text/html',
        body: `<head></head><h1 data-anchor-id="heading">Published page</h1>${meta}<script defer src="/_reader/agent.js"></script>`,
        headers: { 'Content-Security-Policy': rawCsp(site), 'Cache-Control': 'no-store' } });
    }
    const response = await shell.render(pathname, id);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) }) : route.abort();
  });
  await page.clock.install();
  await page.addInitScript(() => {
    (window as unknown as { __readies: number }).__readies = 0;
    window.addEventListener('message', (e) => {
      if (e.data && e.data.kind === 'ready') (window as unknown as { __readies: number }).__readies += 1;
    });
  });
  await page.goto(`${site}/p/${id}`);
  const frame = () => page.frame({ url: raw + '/index.html' });
  return {
    page, writes, createdAnchors,
    get listCalls() { return listCalls; },
    get readCalls() { return readCalls; },
    get agentRequests() { return agentRequests; },
    setExpected: (token) => { expected = token; },
    setServeAgent: (flag) => { serveAgent = flag; },
    challenges: async () => frame()?.evaluate(() => (window as unknown as { __challenges?: number }).__challenges ?? 0) ?? 0,
    challengeValues: async () => frame()?.evaluate(() => (window as unknown as { __challengeValues?: string[] }).__challengeValues ?? []) ?? [],
    readys: async () => page.evaluate(() => (window as unknown as { __readies?: number }).__readies ?? 0),
  };
}

const banner = (page: Page) => page.getByText('Les commentaires ne sont pas disponibles sur cette page.'); // T10 presence text

test('established SRC flow: block pick opens the composer, submit creates, resolve and reopen list', { timeout: 60_000 }, async (t) => {
  const h = await openI3Page(t);
  const { page, writes, listCalls } = h;
  const frame = page.frameLocator('iframe.published-page');
  await page.getByText('seeded').waitFor();
  // Two READYs, one effect: one verification read, one challenge transmission.
  assert.equal(h.listCalls, 1, 'exactly one verification read at establishment');
  assert.equal(await h.readys(), 2, 'two READYs, one shell effect (T10)');
  assert.equal(await h.challenges(), 1, 'primary order: no challenge re-send needed');
  await page.getByRole('button', { name: 'Add comment' }).click();
  await frame.getByRole('heading', { name: 'Published page' }).click();
  const composer = page.getByRole('dialog', { name: 'Add comment' });
  await composer.getByRole('textbox').waitFor();
  await composer.getByRole('textbox').fill('Looks good');
  await composer.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.waitForTimeout(1_000);
  assert.equal(writes.filter((w) => w.startsWith('POST')).length, 3, 'create triple, exact');
  assert.equal(h.listCalls, 2, 'verification read + post-write relist');
  // The created thread stores the candidate release (§3.6 — never viewed bytes).
  const anchorCreated = (h.createdAnchors[0] as { anchor?: { renderVersion?: string } } | undefined)?.anchor;
  assert.equal(anchorCreated?.renderVersion, releaseId, 'stored renderVersion records the candidate only');
  await page.getByRole('button', { name: 'Resolve', exact: true }).first().click();
  await page.waitForTimeout(1_000);
  assert.equal(writes.filter((w) => w.endsWith('/lifecycle')).length, 1, 'resolve dispatches after reproof');
  assert.equal(h.listCalls, 3);
  await page.getByRole('button', { name: 'Reopen', exact: true }).first().click();
  await page.waitForTimeout(1_000);
  assert.equal(writes.filter((w) => w.endsWith('/lifecycle')).length, 2, 'reopen dispatches after a second reproof');
  assert.equal(h.listCalls, 4, 'exact API counts (T11 positive control)');
  assert.equal(h.agentRequests, 1, 'exactly the ordinary SRC agent fetch');
  assert.equal(await banner(page).count(), 0);
  // Token hygiene: the value reaches no URL and no storage.
  assert.ok(!page.url().includes(entryToken), 'no token in the shell URL');
  const frameStorage = (await page.frame({ url: raw + '/index.html' })?.evaluate(
    () => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]),
  )) ?? '';
  assert.ok(!frameStorage.includes(entryToken), 'no token in frame storage');
  const challengeValues = await h.challengeValues();
  assert.ok(challengeValues.length >= 1 && !challengeValues.includes(entryToken), 'no token in shell-frame payloads');
});

test('primary order without a re-send: establishment holds the 3-transmission budget to one', { timeout: 60_000 }, async (t) => {
  const h = await openI3Page(t);
  await h.page.getByText('seeded').waitFor();
  assert.equal(h.listCalls, 1);
  assert.equal(await h.challenges(), 1, 'the first CHALLENGE elicits the bound READY (RULING 2)');
});

test('FM1: a READY carrying documentPath with an invented token drops whole, zero reads', { timeout: 60_000 }, async (t) => {
  const { page, writes, listCalls } = await openI3Page(t, { spliced: '' });
  const frame = page.frame({ url: raw + '/index.html' });
  assert.ok(frame, 'the published frame exists');
  await frame.evaluate(() => {
    window.parent.postMessage(
      { protocol: 'stp.review/1', kind: 'ready', nonce: 'xxxxxxxxxxxxxxxx', challenge: 'x', docToken: 'v1.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', documentPath: '/index.html' }, '*');
  });
  await page.waitForTimeout(1_000);
  assert.equal(listCalls, 0, 'no verification read beyond the token-less genuine READY');
  assert.equal(writes.length, 0);
  assert.equal(await page.getByRole('dialog', { name: 'Add comment' }).count(), 0);
});

test('FM1b: a token minted for another release is rejected once and anchors nothing', { timeout: 60_000 }, async (t) => {
  const { page, writes, listCalls, readCalls } = await openI3Page(t, { spliced: wrongToken, expected: entryToken });
  const frame = page.frameLocator('iframe.published-page');
  await page.waitForTimeout(1_000);
  assert.equal(readCalls, 1, 'exactly one rejected verification read');
  assert.equal(listCalls, 0, 'no comment data is returned or applied');
  await page.getByRole('button', { name: 'Add comment' }).click().catch(() => undefined);
  await frame.getByRole('heading', { name: 'Published page' }).click().catch(() => undefined);
  await page.waitForTimeout(500);
  assert.equal(writes.length, 0, 'no anchored effects without establishment');
  assert.equal(await page.getByRole('dialog', { name: 'Add comment' }).count(), 0);
});

test('FM1b twin: a token minted for another artifact is rejected once and anchors nothing', { timeout: 60_000 }, async (t) => {
  const { page, writes, listCalls, readCalls } = await openI3Page(t, { spliced: otherArtifactToken, expected: entryToken });
  await page.waitForTimeout(1_000);
  assert.equal(readCalls, 1, 'exactly one rejected verification read');
  assert.equal(listCalls, 0, 'no comment data is returned or applied');
  assert.equal(writes.length, 0);
  assert.equal(await page.getByRole('dialog', { name: 'Add comment' }).count(), 0);
});

test('shell-boundary origin/source: a READY posted from the shell window itself is dropped', { timeout: 60_000 }, async (t) => {
  const h = await openI3Page(t);
  await h.page.getByText('seeded').waitFor();
  assert.equal(h.listCalls, 1, 'established via the genuine flow');
  await h.page.evaluate(() => {
    window.postMessage({ protocol: 'stp.review/1', kind: 'ready', nonce: 'x', challenge: 'x' }, '*');
  });
  await h.page.waitForTimeout(800);
  assert.equal(h.listCalls, 1, 'no further verification read from a shell-window message');
  assert.equal(h.writes.length, 0);
  assert.equal(await banner(h.page).count(), 0, 'the genuine banner state is untouched');
});

test('queued stale READY de-establishes and only restores banner freshness: zero effects', { timeout: 60_000 }, async (t) => {
  const h = await openI3Page(t);
  const { page, writes } = h;
  const frame = page.frame({ url: raw + '/index.html' });
  await page.getByText('seeded').waitFor();
  assert.equal(h.listCalls, 1, 'established');
  assert.ok(frame, 'the published frame exists');
  // A queued previous-document replay: source/origin pass, challenge is stale.
  await frame.evaluate(() => {
    window.parent.postMessage({ protocol: 'stp.review/1', kind: 'ready', nonce: 'x', challenge: 'stale-queued-value' }, '*');
  });
  await page.waitForTimeout(1_000);
  assert.equal(h.listCalls, 1, 'the re-bound READY re-verifies nothing (no opportunity)');
  assert.equal(writes.length, 0, 'zero anchored effects from the queued message');
  assert.equal(await banner(page).count(), 0, 'banner freshness only');
  assert.equal(await page.getByText('seeded').count(), 1, 'the thread stays listed; nothing was lost');
});

test('restoration announcement de-establishes despite the matching token: zero further effects', { timeout: 60_000 }, async (t) => {
  const h = await openI3Page(t);
  const { page, writes } = h;
  const frame = page.frame({ url: raw + '/index.html' });
  await page.getByText('seeded').waitFor();
  assert.equal(h.listCalls, 1, 'established');
  assert.ok(frame, 'the published frame exists');
  await frame.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); });
  await page.waitForTimeout(1_000);
  assert.equal(h.listCalls, 1, 'the re-send restores banner freshness only, no re-verification');
  assert.equal(await banner(page).count(), 0);
  // Anchored rows are down: no Resolve button, no composer from a block pick.
  assert.equal(await page.getByRole('button', { name: 'Resolve', exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Add comment' }).click().catch(() => undefined);
  await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' }).click().catch(() => undefined);
  await page.waitForTimeout(500);
  assert.equal(writes.length, 0, 'no mutation survives the announcement');
  assert.equal(await page.getByRole('dialog', { name: 'Add comment' }).count(), 0);
});

test('a server token rejection tears the UI down: picks and callbacks do not survive', { timeout: 60_000 }, async (t) => {
  const h = await openI3Page(t);
  const { page, writes } = h;
  await page.getByText('seeded').waitFor();
  assert.equal(h.listCalls, 1, 'established');
  h.setExpected('v1.' + 'z'.repeat(43));
  await page.getByRole('button', { name: 'Resolve', exact: true }).first().click();
  await page.waitForTimeout(1_200);
  assert.equal(writes.filter((w) => w.endsWith('/lifecycle')).length, 0, 'the rejected call de-establishes');
  const base = writes.length;
  await page.waitForTimeout(300);
  assert.equal(await page.getByRole('button', { name: 'Resolve', exact: true }).count(), 0, 'callbacks withheld');
  assert.equal(await page.getByRole('button', { name: 'Add comment' }).count(), 0, 'canWrite is down');
  await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' }).click().catch(() => undefined);
  await page.waitForTimeout(500);
  assert.equal(writes.length, base, 'no pick, no payload, no dispatch while de-established');
  assert.equal(await page.getByRole('dialog', { name: 'Add comment' }).count(), 0);
});

test('the banner Recharger reload re-establishes: the remount carries one opportunity', { timeout: 60_000 }, async (t) => {
  const h = await openI3Page(t, { serveAgent: false });
  const { page } = h;
  await page.clock.fastForward(5_000);
  await page.getByText('Les commentaires ne sont pas disponibles sur cette page.').waitFor();
  h.setServeAgent(true);
  await page.getByRole('button', { name: 'Recharger' }).click();
  await page.getByText('seeded').waitFor();
  assert.equal(h.listCalls, 1, 'the reload re-ran the verification read and established');
  assert.equal(await banner(page).count(), 0);
});

test('silent reproof de-establishes before dispatch: zero mutation effects', { timeout: 60_000 }, async (t) => {
  const { page, writes, listCalls } = await openI3Page(t);
  const frame = page.frame({ url: raw + '/index.html' });
  await page.getByText('seeded').waitFor();
  assert.ok(listCalls >= 1, 'established via the verification read');
  assert.ok(frame, 'the published frame exists');
  await frame.evaluate(() => { (window as unknown as { __focusSilent?: boolean }).__focusSilent = true; });
  await page.getByRole('button', { name: 'Resolve', exact: true }).first().click();
  await page.clock.fastForward(5_000);
  await page.waitForTimeout(300);
  assert.equal(writes.filter((w) => w.endsWith('/lifecycle')).length, 0, 'no dispatch after silent reproof');
  assert.equal(await page.getByText('seeded').count(), 1, 'the thread stays listed; nothing was asserted away');
});

test('restoration after READY emission dispatches at most once, then de-establishes (§3.6 race)', { timeout: 60_000 }, async (t) => {
  const h = await openI3Page(t);
  const { page, writes } = h;
  const frame = page.frame({ url: raw + '/index.html' });
  await page.getByText('seeded').waitFor();
  assert.ok(frame, 'the published frame exists');
  await frame.evaluate(() => { (window as unknown as { __focusRestoreAfterReady?: boolean }).__focusRestoreAfterReady = true; });
  await page.getByRole('button', { name: 'Resolve', exact: true }).first().click();
  await page.waitForTimeout(1_500);
  // Dispatch counts as issued at the shell, regardless of completion (§3.6).
  assert.equal(writes.filter((w) => w.endsWith('/lifecycle')).length, 1, 'at most one dispatched effect');
  await page.waitForTimeout(400);
  assert.equal(await page.getByRole('button', { name: 'Resolve', exact: true }).count(), 0, 'de-established after the race');
  assert.equal(writes.filter((w) => w.endsWith('/lifecycle')).length, 1, 'the race never becomes a standing grant');
});