import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { chromium, type Browser, type Page, type Route } from 'playwright-core';
import { rawCsp } from '../server/router.ts';
import { bytesDigestOf, mintDocumentToken } from '../server/focus-token.ts';
import { createShell } from '../shell/svelte/host.ts';
import agentDouble from './fixtures/review/focus-agent-double.mjs';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { rawBase, site } from './fixtures/v0/server-http.ts';

// I3 T10/T11 frame suite (DESIGN §7): the shell + a 0.3.0 agent double +
// HMAC-verifying fake comments backend, through the same route harness as
// the #53 artifact-frame suite. The real router mint is covered separately
// in focus-router-i3 (no database); this suite proves the shell path.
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

type Harness = { page: Page; writes: string[]; listCalls: number };

async function openI3Page(t: TestContext, token: string = entryToken): Promise<Harness> {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6_000);
  const shell = createShell(site, rawBase, 'v0');
  const writes: string[] = [];
  let listCalls = 0;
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
    if (headers['x-pages-doctoken'] !== token) return route.fulfill({ status: 403, json: { code: 'document_token_invalid' } });
    if (request.method() === 'POST') writes.push(`${request.method()} ${pathname}`);
    if (pathname.endsWith('/annotations')) return route.fulfill({ json: { hash: 'annotation-hash' } });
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
    if (pathname === '/reader-gate') return route.fulfill({
      json: { releaseId, targetOrigin: raw, consentRequired: false, commentsEnabled: true, focusIdentity: true },
    });
    if (pathname === '/reader-activation') return route.fulfill({ json: { targetOrigin: raw } });
    if (origin === raw && pathname === '/_reader/bridge') {
      return route.fulfill({ contentType: 'text/html', body: `<script>
        parent.postMessage({type:'reader-nonce',nonce:'${'A'.repeat(43)}'}, '${site}');
        onmessage = () => parent.postMessage({type:'reader-active'}, '${site}');</script>` });
    }
    if (origin === raw && pathname === '/_reader/agent.js') return route.fulfill({ contentType: 'text/javascript', body: agentDouble });
    if (origin === raw && pathname === '/index.html') {
      const meta = token ? `<meta name="sentropic-reader-document" content="${token}">` : '';
      return route.fulfill({ contentType: 'text/html',
        body: `<head></head><h1 data-anchor-id="heading">Published page</h1>${meta}<script defer src="/_reader/agent.js"></script>`,
        headers: { 'Content-Security-Policy': rawCsp(site), 'Cache-Control': 'no-store' } });
    }
    const response = await shell.render(pathname, id);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) }) : route.abort();
  });
  await page.clock.install();
  await page.goto(`${site}/p/${id}`);
  return { page, writes, get listCalls() { return listCalls; } };
}

test('established SRC flow: block pick opens the composer, submit creates, resolve and reopen list', { timeout: 60_000 }, async (t) => {
  const { page, writes, listCalls } = await openI3Page(t);
  const frame = page.frameLocator('iframe.published-page');
  await page.getByText('seeded').waitFor();
  await page.getByRole('button', { name: 'Add comment' }).click();
  await frame.getByRole('heading', { name: 'Published page' }).click();
  const composer = page.getByRole('dialog', { name: 'Add comment' });
  await composer.getByRole('textbox').waitFor();
  await composer.getByRole('textbox').fill('Looks good');
  await composer.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.waitForTimeout(1_000);
  assert.ok(writes.filter((w) => w.startsWith('POST')).length >= 3, `create triple dispatched, got ${JSON.stringify(writes)}`);
  assert.ok(listCalls >= 2, 'verification list + post-write relist');
  await page.getByRole('button', { name: 'Resolve', exact: true }).first().click();
  await page.waitForTimeout(1_000);
  assert.ok(writes.some((w) => w.endsWith('/lifecycle')), 'resolve dispatches after reproof');
  await page.getByRole('button', { name: 'Reopen', exact: true }).first().click();
  await page.waitForTimeout(1_000);
  assert.equal(writes.filter((w) => w.endsWith('/lifecycle')).length, 2, 'reopen dispatches after a second reproof');
  assert.equal(await page.getByText('Les commentaires ne sont pas disponibles sur cette page.').count(), 0);
});

test('FM1: a READY carrying documentPath with an invented token drops whole, zero reads', { timeout: 60_000 }, async (t) => {
  const { page, writes, listCalls } = await openI3Page(t, '');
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
  const { page, writes, listCalls } = await openI3Page(t, wrongToken);
  const frame = page.frameLocator('iframe.published-page');
  await page.waitForTimeout(1_000);
  assert.equal(listCalls, 1, 'exactly one rejected verification read');
  await page.getByRole('button', { name: 'Add comment' }).click().catch(() => undefined);
  await frame.getByRole('heading', { name: 'Published page' }).click().catch(() => undefined);
  await page.waitForTimeout(500);
  assert.equal(writes.length, 0, 'no anchored effects without establishment');
  assert.equal(await page.getByRole('dialog', { name: 'Add comment' }).count(), 0);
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
