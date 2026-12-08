import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { test, type TestContext } from 'node:test';
import { chromium, type Browser, type Page, type Route } from 'playwright-core';
import { rawCsp, createRawRouter } from '../server/router.ts';
import { bytesDigestOf, mintDocumentToken, verifyDocumentToken } from '../server/focus-token.ts';
import { readerAgentArtifact } from '../server/reader-agent-pin.ts';
import { createShell } from '../shell/svelte/host.ts';
import agentDouble from './fixtures/review/focus-agent-double.mjs';
import { browserOptions } from './fixtures/static-page/browser.ts';
import { rawBase, site } from './fixtures/v0/server-http.ts';

// I3 T10/T11 frame suite (DESIGN §7): shell + 0.3.0 agent double + fake comments backend. Router mint: focus-router-i3.
const id = 'b0000000-0000-4000-8000-000000000001';
const otherArtifactId = 'b0000000-0000-4000-8000-00000000000f';
const releaseId = 'b0000000-0000-4000-8000-000000000002';
const bRelease = 'b0000000-0000-4000-8000-000000000009';
const raw = `https://${id}.${rawBase}`;
const XR = 'https://xr.example.test';
const secret = Buffer.alloc(32, 9);
// The bytes the REAL router serves for the candidate file; the candidate
// tuple (and therefore every minted token) is computed over these bytes, so
// the router-minted nested token and the backend recomputation agree.
const nestedBytes = Buffer.from('<!doctype html><html><head><title>nested</title></head><body><h1 data-anchor-id="heading">Published page</h1></body></html>');
const candidateDigest = bytesDigestOf(nestedBytes);
const entryToken = mintDocumentToken(secret, {
  artifactId: id, releaseId, storedPath: 'index.html', bytesDigest: candidateDigest,
});
const wrongToken = mintDocumentToken(secret, {
  artifactId: id, releaseId: bRelease, storedPath: 'index.html', bytesDigest: candidateDigest,
});
const otherArtifactToken = mintDocumentToken(secret, {
  artifactId: otherArtifactId, releaseId, storedPath: 'index.html', bytesDigest: candidateDigest,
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
// token while the backend recomputes the genuine candidate tuple, so the read
// truly rejects). firstLoadRedirect stages the pre-first-load A→B redirect
// (http 302 / meta refresh / early-script location); xrBypass stages the XR-N
// cross-site-redirected nested navigation; holdList holds the verification
// read response until releaseList() (pending-response fixture).
type HarnessOptions = { spliced?: string; seed?: boolean; serveAgent?: boolean; silentAgent?: boolean;
  firstLoadRedirect?: { path: string; token: string; variant: 'http' | 'meta' | 'script' };
  xrBypass?: boolean; holdList?: boolean;
  candidate?: { artifactId?: string; releaseId?: string; storedPath?: string }; noRights?: boolean };
type HarnessState = {
  spliced: string; seed: boolean; serveAgent: boolean; rejectTokens: boolean; noRights: boolean;
  redirect: { path: string; token: string; variant: 'http' | 'meta' | 'script' } | null; redirectUsed: boolean; assignB: boolean;
  xrBypass: boolean; holdList: boolean; listReleased: boolean; heldListRoute: Route | null;
  candidate: { artifactId?: string; releaseId?: string; storedPath?: string };
  listCalls: number; readCalls: number; agentRequests: number; nestedFetchSite: string | null;
  writes: string[]; postPayloads: unknown[]; createdAnchors: unknown[]; persisted: Record<string, unknown>[]; lastByResource: Record<string, unknown>[];
  lifecycle: Record<string, Record<string, unknown>[]>;
};
type Harness = {
  page: Page; writes: string[]; postPayloads: unknown[]; createdAnchors: unknown[];
  // Live counters, exposed through getters on purpose: destructuring them out
  // of the harness snapshots the value at return time (r2 M5). Always read
  // h.listCalls / h.readCalls / h.agentRequests / h.nestedFetchSite at the
  // assertion site, never through a destructured copy.
  listCalls: number; readCalls: number; agentRequests: number; nestedFetchSite: string | null;
  iframeLoads(): Promise<number>; lastByResource(): Record<string, unknown>[];
  setRejectTokens(flag: boolean): void; setServeAgent(flag: boolean): void; assignB(): void; releaseList(): void;
  challenges(): Promise<number>; challengeValues(): Promise<string[]>; readys(): Promise<number>;
};

// The candidate tuple the comments backend recomputes over — the shell-routed
// candidate (T11 server recomputation), overridable per twin.
const candidateTupleOf = (state: HarnessState) => ({
  artifactId: state.candidate.artifactId ?? id,
  releaseId: state.candidate.releaseId ?? releaseId,
  storedPath: state.candidate.storedPath ?? 'index.html',
  bytesDigest: candidateDigest,
});

// Fake comments backend. readCalls counts verification-read ATTEMPTS (LST1
// by-resource GETs, accepted or rejected); listCalls counts listing batches
// returned (LST2 by-thread GETs). Every call except GET /context must carry a
// token that verifies against the recomputed candidate tuple.
function makeCommentsBackend(state: HarnessState) {
  return (route: Route) => {
    const request = route.request();
    const headers = request.headers();
    const { pathname } = new URL(request.url());
    if (pathname.endsWith('/context')) {
      return route.fulfill({ json: {
        scope, resource, principal: 'owner', canComment: !state.noRights, lifecycle: true,
        releaseId, bodyCodec: { format: 'plain', codecId: 'c', specDigest: 'd', extensions: [] },
        attribution: { variant: 'authenticated-human', assertionClass: 'a', evidence: 'reader-consent' },
      } });
    }
    if (request.method() === 'GET' && pathname.endsWith('/by-resource')) state.readCalls += 1;
    const presented = headers['x-pages-doctoken'] ?? '';
    if (state.rejectTokens || !verifyDocumentToken(secret, candidateTupleOf(state), presented)) {
      return route.fulfill({ status: 403, json: { code: 'document_token_invalid' } });
    }
    // Unauthorized-session twin: the token verifies but the session lacks
    // comment rights — still exactly one (rejected) read, no establishment.
    if (state.noRights) return route.fulfill({ status: 403, json: { code: 'forbidden' } });
    if (request.method() === 'POST') {
      state.writes.push(`${request.method()} ${pathname}`);
      state.postPayloads.push(JSON.parse(request.postData() ?? 'null'));
    }
    if (pathname.endsWith('/annotations')) {
      const content = (state.postPayloads.at(-1) as { content?: Record<string, unknown> })?.content ?? {};
      state.createdAnchors.push(content);
      state.persisted.push({ kind: 'annotation-revision', annotationId: content.annotationId, hash: 'annotation-hash',
        primary: content.primary, secondary: [], visualAnchors: content.visualAnchors,
        body: content.body, provenance: content.provenance });
      return route.fulfill({ json: { hash: 'annotation-hash' } });
    }
    if (pathname.endsWith('/threads') && request.method() === 'POST') {
      const content = (state.postPayloads.at(-1) as { content?: Record<string, unknown> })?.content ?? {};
      state.persisted.push({ kind: 'thread-structure-revision', threadId: content.threadId, hash: 'thread-hash',
        annotationId: content.annotationId, primary: content.primary, provenance: content.provenance });
      return route.fulfill({ json: { hash: 'thread-hash' } });
    }
    if (pathname.endsWith('/lifecycle') && request.method() === 'POST') {
      const body = (state.postPayloads.at(-1) as { action?: string; objectId?: string }) ?? {};
      const events = state.lifecycle[body.objectId ?? ''] ?? (state.lifecycle[body.objectId ?? ''] = []);
      events.push({ kind: 'lifecycle-event', hash: `lifecycle-hash-${events.length + 1}`, action: body.action });
      return route.fulfill({ json: { hash: `lifecycle-hash-${events.length}` } });
    }
    if (request.method() === 'POST') {
      const content = (state.postPayloads.at(-1) as { content?: Record<string, unknown> })?.content ?? {};
      state.persisted.push({ kind: 'comment-revision', commentId: content.commentId, threadId: content.threadId,
        parentCommentId: null, body: content.body, provenance: content.provenance });
      return route.fulfill({ json: { hash: 'comment-hash' } });
    }
    if (pathname.endsWith('/by-resource')) {
      const records = [...(state.seed ? seededRecords() : []), ...state.persisted];
      state.lastByResource = records;
      if (state.holdList && !state.listReleased) { state.heldListRoute = route; return; }
      return route.fulfill({ json: { records, nextCursor: null } });
    }
    if (pathname.endsWith('/comments')) {
      state.listCalls += 1;
      const tid = pathname.match(/\/threads\/([^/]+)\/comments$/)?.[1] ?? '';
      const rows = state.seed && tid === threadId
        ? [seededRecords()[2]]
        : state.persisted.filter((r) => r.kind === 'comment-revision' && r.threadId === tid);
      return route.fulfill({ json: { records: rows, nextCursor: null } });
    }
    if (pathname.endsWith('/lifecycle')) {
      const tid = pathname.match(/\/threads\/([^/]+)\/lifecycle$/)?.[1] ?? '';
      return route.fulfill({ json: { records: state.lifecycle[tid] ?? [], nextCursor: null } });
    }
    if (pathname.endsWith('/labels')) return route.fulfill({ json: { owner: 'Owner' } });
    return route.abort();
  };
}

// The REAL raw router, used only for the XR-N nested response: the candidate
// token then comes from the shell-routed path (router-minted splice unit), not
// from the harness.
function makeNestedRouter() {
  return createRawRouter(site, {
    commentsEnabled: true,
    documentTokenSecret: secret,
    artifactReader: {
      grantAge: 55,
      redeem: async () => undefined,
      resolve: async () => ({ artifactId: id, releaseId, channel: 'stable' as const, targetOrigin: raw }),
      raw: async () => ({ status: 200, bytes: nestedBytes, headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
    },
  });
}

// Serve one request through the real router (XR-N nested navigation).
async function fulfillFromRouter(route: Route, router: ReturnType<typeof makeNestedRouter>) {
  const req = new IncomingMessage(new Socket());
  req.method = 'GET';
  req.headers = { cookie: '__Host-artifacts_grant=test-grant', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'cross-site' };
  req.headersDistinct = { 'sec-fetch-dest': ['iframe'] };
  const res = await router({ req, target: '/index.html', path: '/index.html', origin: raw }, id);
  const headers = Object.fromEntries(res.headers.entries());
  // Test-only widening: the router sends `frame-ancestors <site>`; the fixture
  // additionally admits the intermediate artifact-origin parent so Chromium
  // actually performs the nested load whose Fetch Metadata premise is recorded
  // below — no assertion depends on the framing being refused (T11 XR-N). The
  // rest of the response (splice unit, minted token, no-store, directives) is
  // exactly what the real router sends.
  headers['Content-Security-Policy'] = String(headers['Content-Security-Policy'] ?? rawCsp(site))
    .replace(/frame-ancestors[^;]*/, `frame-ancestors ${site} ${raw}`);
  return route.fulfill({ status: res.status, body: Buffer.from(await res.arrayBuffer()), headers });
}

// Pin-time re-point selector (row 17, dormant): under the 0.2.2 pin the harness
// serves the 0.3.0 double; when the pin flips to 0.3.0 it serves the real pinned
// agent bytes. The double-specific recorder hooks below are adapted in the
// activation row.
function agentBytes(): string {
  if (readerAgentArtifact.version !== '0.3.0') {
    return agentDouble + ';{addEventListener("message",function(e){if(e.data&&e.data.protocol==="stp.review/1"&&e.data.type==="challenge"){window.__challenges=(window.__challenges|0)+1;window.__challengeValues=window.__challengeValues||[];window.__challengeValues.push(e.data.challenge);}});}';
  }
  const real = readFileSync(new URL(import.meta.resolve('@sentropic/design-system-review-core/agent')), 'utf8');
  return real;
}

async function installPageRoutes(page: Page, shell: ReturnType<typeof createShell>, state: HarnessState, options: HarnessOptions) {
  const nestedRouter = options.xrBypass ? makeNestedRouter() : null;
  await page.route('**/*', async (route) => {
    const request = route.request();
    const { origin, pathname } = new URL(request.url());
    if (pathname.startsWith('/api/comments/')) return makeCommentsBackend(state)(route);
    if (pathname === '/auth/me') return route.fulfill({ json: { displayName: 'Camille', approved: true } });
    if (pathname === '/reader-gate') return route.fulfill({ json: { releaseId, targetOrigin: raw, consentRequired: false, commentsEnabled: true, focusIdentity: true } });
    if (pathname === '/reader-activation') return route.fulfill({ json: { targetOrigin: raw } });
    if (origin === raw && pathname === '/_reader/bridge') {
      return route.fulfill({ contentType: 'text/html', body: `<script>
        parent.postMessage({type:'reader-nonce',nonce:'${'A'.repeat(43)}'}, '${site}');
        onmessage = () => parent.postMessage({type:'reader-active'}, '${site}');</script>` });
    }
    if (origin === raw && pathname === '/_reader/agent.js') {
      state.agentRequests += 1;
      if (!state.serveAgent) return route.abort();
      return route.fulfill({ contentType: 'text/javascript', body: agentBytes() });
    }
    // A→B meta/script variants: nothing else is served for A beyond the
    // redirect mechanism (see the variant branch above).
    if (origin === raw && pathname === '/stall.png') return;
    if (origin === raw && pathname === '/index.html') {
      const redirect = state.redirect;
      if (redirect !== null && !state.redirectUsed) {
        state.redirectUsed = true;
        if (redirect.variant === 'http') {
          // Pre-first-load A→B staging, HTTP-redirect variant: the candidate
          // A navigation redirects to B before any `load`, so exactly one load
          // fires — B's. (A fulfilled 302 is followed by Chromium at the
          // network layer and escapes Playwright's route interception, so the
          // fixture collapses the redirect at its own HTTP layer: the 302
          // target's document is served directly on the candidate request —
          // same wire shape: no document, no agent, no load for A.)
          return route.fulfill({ contentType: 'text/html',
            body: `<head></head><h1 data-anchor-id="heading">Published page B</h1><meta name="sentropic-reader-document" content="${redirect.token}"><script defer src="/_reader/agent.js"></script>`,
            headers: { 'Content-Security-Policy': rawCsp(site), 'Cache-Control': 'no-store' } });
        }
        // meta refresh / early-script location: A renders, and the redirect
        // fires during parsing — before the deferred agent tag runs and before
        // A's `load` (Chromium defers a meta refresh behind a pending
        // subresource, so A carries none).
        const head = redirect.variant === 'meta'
          ? `<meta http-equiv="refresh" content="0; url=${redirect.path}">`
          : `<script>location='${redirect.path}'</script>`;
        return route.fulfill({ contentType: 'text/html',
          body: `<head>${head}</head><h1 data-anchor-id="heading">A</h1><meta name="sentropic-reader-document" content="${state.spliced}">`,
          headers: { 'Content-Security-Policy': rawCsp(site), 'Cache-Control': 'no-store' } });
      }
      if (state.assignB) {
        // Fresh-assignment phase: the candidate path serves B's document with
        // the genuine candidate token, so a fresh shell assignment of B
        // establishes B normally.
        return route.fulfill({ contentType: 'text/html',
          body: `<head></head><h1 data-anchor-id="heading">Published page B</h1><meta name="sentropic-reader-document" content="${entryToken}"><script defer src="/_reader/agent.js"></script>`,
          headers: { 'Content-Security-Policy': rawCsp(site), 'Cache-Control': 'no-store' } });
      }
      // The XR-N staging needs the nested cross-site framing to actually
      // happen (the fixture's assertions never depend on CSP refusing it), so
      // the stale-render document widens frame-src for the redirector only.
      const csp = options.xrBypass ? `${rawCsp(site)}; frame-src 'self' ${XR}` : rawCsp(site);
      // The XR-N nested navigation is served by the REAL router, so the
      // candidate token comes from the shell-routed path, not from the harness.
      // (Sec-Fetch-* is a forbidden header and is not exposed to the harness
      // API, so the nested request is recognized by its cross-site redirector
      // referer; the recorded Fetch-Metadata premise is the constructed
      // 'cross-site' value the router call carries.)
      if (options.xrBypass && nestedRouter && (request.headers()['referer'] ?? '').startsWith(XR)) {
        state.nestedFetchSite = 'cross-site';
        return fulfillFromRouter(route, nestedRouter);
      }
      const meta = state.spliced ? `<meta name="sentropic-reader-document" content="${state.spliced}">` : '';
      return route.fulfill({ contentType: 'text/html',
        body: `<head></head><h1 data-anchor-id="heading">Published page</h1>${meta}<script defer src="/_reader/agent.js"></script>`,
        headers: { 'Content-Security-Policy': csp, 'Cache-Control': 'no-store' } });
    }
    if (state.redirect !== null && origin === raw && pathname === state.redirect.path) {
      return route.fulfill({ contentType: 'text/html',
        body: `<head></head><h1 data-anchor-id="heading">Published page B</h1><meta name="sentropic-reader-document" content="${state.redirect.token}"><script defer src="/_reader/agent.js"></script>`,
        headers: { 'Content-Security-Policy': rawCsp(site), 'Cache-Control': 'no-store' } });
    }
    if (options.xrBypass && origin === XR && pathname === '/redirect') {
      // XR-N: the cross-site redirector chains back to the candidate file on
      // the artifact origin; Sec-Fetch-Site stays cross-site across the chain
      // (a fulfilled 302 escapes route interception, so the redirector answers
      // 200 with an immediate script redirect — the final same-origin request
      // still carries the cross-site initiator) and the final response
      // carries the router-minted splice unit.
      return route.fulfill({ contentType: 'text/html',
        body: `<script>location.replace('${raw}/index.html')</script>` });
    }
    const response = await shell.render(pathname, id);
    return response ? route.fulfill({ body: Buffer.from(await response.arrayBuffer()), headers: Object.fromEntries(response.headers) }) : route.abort();
  });
}

async function installInitScripts(page: Page, options: HarnessOptions) {
  await page.clock.install();
  await page.addInitScript(() => {
    (window as unknown as { __readies: number }).__readies = 0;
    window.addEventListener('message', (e) => {
      if (e.data && e.data.kind === 'ready') (window as unknown as { __readies: number }).__readies += 1;
    });
    window.addEventListener('load', () => {
      const w = window as unknown as { __loads?: number };
      w.__loads = (w.__loads ?? 0) + 1;
    });
    // Shell-observed published-frame loads: a capture-phase load listener on
    // the top document counts only the reader iframe's load events, which is
    // how in-frame navigations surface cross-origin to the shell (§4.4.1).
    document.addEventListener('load', (e) => {
      const target = e.target as Element | null;
      if (target && target.tagName === 'IFRAME' && target.classList.contains('published-page')) {
        const w = window as unknown as { __iframeLoads?: number };
        w.__iframeLoads = (w.__iframeLoads ?? 0) + 1;
      }
    }, true);
  });
  if (options.silentAgent) {
    await page.addInitScript(() => { (window as unknown as { __focusSilent?: boolean }).__focusSilent = true; });
  }
  if (options.xrBypass) await page.addInitScript((origins: string) => {
    const [rawOrigin, xrOrigin] = origins.split(' ');
    if (location.origin !== rawOrigin || location.pathname !== '/index.html') return;
    // XR-N staging: the stale render carries no token of its own. This author
    // script obtains the candidate token by direct DOM read of the same-origin
    // nested document reached through the cross-site redirect (the bypass) and
    // presents it on every CHALLENGE, exactly like any co-resident script.
    const w = window as unknown as { __focusSilent?: boolean; __xrToken?: string; __xrChallenge?: string; __xrNonce?: string; __xrMounted?: boolean };
    w.__focusSilent = true; // the double stays READY-silent; picks still flow through the port
    let token: string | null = null;
    const answer = () => {
      if (token !== null && w.__xrChallenge !== undefined && w.__xrNonce !== undefined) {
        window.parent.postMessage({ protocol: 'stp.review/1', kind: 'ready', nonce: w.__xrNonce, challenge: w.__xrChallenge, docToken: token }, '*');
      }
    };
    window.addEventListener('message', (e) => {
      const d = e.data as { protocol?: unknown; type?: unknown; kind?: unknown; nonce?: unknown; challenge?: unknown } | null;
      if (d === null || typeof d !== 'object' || d.protocol !== 'stp.review/1') return;
      // answer() on hello as well: CHALLENGE-before-hello ordering must not
      // leave the fixture unanswered.
      if (d.kind === 'hello' && typeof d.nonce === 'string') { w.__xrNonce = d.nonce; answer(); }
      if (d.type === 'challenge' && typeof d.challenge === 'string') { w.__xrChallenge = d.challenge; answer(); }
    });
    const mount = () => {
      const nested = document.createElement('iframe');
      nested.src = `${xrOrigin}/redirect`;
      nested.addEventListener('load', () => {
        const value = nested.contentDocument?.querySelector('meta[name="sentropic-reader-document"]')?.getAttribute('content');
        if (value != null) { token = value; w.__xrToken = value; answer(); }
      });
      document.documentElement.appendChild(nested);
      w.__xrMounted = true;
    };
    // Init scripts run before the document element exists; mount as soon as it does.
    if (document.documentElement) mount();
    else document.addEventListener('DOMContentLoaded', mount, { once: true });
  }, `${raw} ${XR}`);
}

async function openI3Page(t: TestContext, options: HarnessOptions = {}): Promise<Harness> {
  const state: HarnessState = {
    spliced: options.spliced ?? entryToken,
    seed: options.seed ?? true,
    serveAgent: options.serveAgent ?? true,
    rejectTokens: false,
    noRights: options.noRights ?? false,
    redirect: options.firstLoadRedirect ? { ...options.firstLoadRedirect, variant: options.firstLoadRedirect.variant ?? 'http' } : null,
    redirectUsed: false,
    assignB: false,
    xrBypass: options.xrBypass ?? false,
    holdList: options.holdList ?? false,
    listReleased: false,
    heldListRoute: null,
    candidate: options.candidate ?? {},
    listCalls: 0, readCalls: 0, agentRequests: 0, nestedFetchSite: null,
    writes: [], postPayloads: [], createdAnchors: [], persisted: [], lastByResource: [], lifecycle: {},
  };
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(6_000);
  const shell = createShell(site, rawBase, 'v0');
  await installPageRoutes(page, shell, state, options);
  await installInitScripts(page, options);
  await page.goto(`${site}/p/${id}`);
  // The thread list renders inside the comments panel, which does not
  // auto-open without a pin (the double sends no geometry), so the fixtures
  // that wait on listed rows open it once here.
  const panelToggle = page.getByRole('button', { name: /Commentaires/ }).first();
  await panelToggle.waitFor({ timeout: 10_000 }).catch(() => undefined);
  await panelToggle.click().catch(() => undefined);
  const frame = () => page.frame({ url: raw + '/index.html' });
  return {
    page, writes: state.writes, postPayloads: state.postPayloads, createdAnchors: state.createdAnchors,
    get listCalls() { return state.listCalls; },
    get readCalls() { return state.readCalls; },
    get agentRequests() { return state.agentRequests; },
    get nestedFetchSite() { return state.nestedFetchSite; },
    iframeLoads: async () => page.evaluate(() => (window as unknown as { __iframeLoads?: number }).__iframeLoads ?? 0),
    lastByResource: () => state.lastByResource,
    setRejectTokens: (flag) => { state.rejectTokens = flag; },
    setServeAgent: (flag) => { state.serveAgent = flag; },
    assignB: () => { state.assignB = true; },
    releaseList: () => {
      state.listReleased = true;
      const held = state.heldListRoute;
      state.heldListRoute = null;
      held?.fulfill({ json: { records: [...(state.seed ? seededRecords() : []), ...state.persisted], nextCursor: null } });
    },
    challenges: async () => frame()?.evaluate(() => (window as unknown as { __challenges?: number }).__challenges ?? 0) ?? 0,
    challengeValues: async () => frame()?.evaluate(() => (window as unknown as { __challengeValues?: string[] }).__challengeValues ?? []) ?? [],
    readys: async () => page.evaluate(() => (window as unknown as { __readies?: number }).__readies ?? 0),
  };
}

const banner = (page: Page) => page.getByText('Les commentaires ne sont pas disponibles sur cette page.'); // T10 presence text

// T11 API-parameter assertion: every POST body carries shell-routed parameters
// only — the candidate resource where present, client-generated ids — and no
// frame-named artifact/release/document/comment/URL/method parameter anywhere.
const FORBIDDEN_PARAM_KEYS = ['documentPath', 'pathname', '"path"', '"url"', '"origin"', '"method"', '"header"', '"headers"'];
function assertShellRoutedParams(payload: unknown): void {
  const body = JSON.stringify(payload) ?? '';
  for (const key of FORBIDDEN_PARAM_KEYS) assert.ok(!body.includes(key), `no frame-named parameter ${key} on any call`);
  const envelope = payload as { content?: Record<string, unknown>; idempotencyKey?: unknown };
  assert.equal(typeof envelope.idempotencyKey, 'string', 'every call carries a client-minted idempotency key');
  const primary = (envelope.content as { primary?: { resource?: unknown } } | undefined)?.primary;
  if (primary) assert.deepEqual(primary.resource, resource, 'API parameters are the shell-routed candidate only');
}

test('established SRC flow: block pick opens the composer, submit creates, resolve and reopen list', { timeout: 60_000 }, async (t) => {
  const h = await openI3Page(t);
  const { page, writes } = h;
  const frame = page.frameLocator('iframe.published-page');
  await page.getByText('seeded').waitFor();
  // Two READYs, one effect: one verification read, one challenge transmission.
  assert.equal(h.readCalls, 1, 'exactly one verification read at establishment');
  assert.equal(h.listCalls, 1, 'exactly one listing batch at establishment');
  assert.equal(await h.readys(), 2, 'two READYs, one shell effect (T10)');
  assert.equal(await h.challenges(), 1, 'primary order: no challenge re-send needed');
  await page.getByRole('button', { name: 'Add comment' }).click();
  await frame.getByRole('heading', { name: 'Published page' }).click();
  const composer = page.getByRole('dialog', { name: 'Add comment' });
  await composer.getByRole('textbox').waitFor();
  await composer.getByRole('textbox').fill('Looks good');
  assert.equal(writes.filter((w) => w.startsWith('POST')).length, 0, 'pre-submit mutation-zero');
  await composer.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.waitForTimeout(1_000);
  assert.equal(writes.filter((w) => w.startsWith('POST')).length, 3, 'create triple, exact');
  assert.equal(h.readCalls, 2, 'verification read + post-write relist read');
  assert.equal(h.listCalls, 3, 'listing batches: establishment + the two post-write relists');
  // The created thread stores the candidate release (§3.6 — never viewed bytes).
  const anchorCreated = (h.createdAnchors[0] as { visualAnchors?: { anchor?: { renderVersion?: string } }[] } | undefined)?.visualAnchors?.[0]?.anchor;
  assert.equal(anchorCreated?.renderVersion, releaseId, 'stored renderVersion records the candidate only');
  await page.getByRole('button', { name: 'Resolve', exact: true }).first().click();
  await page.waitForTimeout(1_000);
  assert.equal(writes.filter((w) => w.endsWith('/lifecycle')).length, 1, 'resolve dispatches after reproof');
  assert.equal(h.listCalls, 5);
  await page.getByRole('button', { name: 'Reopen', exact: true }).first().click();
  await page.waitForTimeout(1_000);
  assert.equal(writes.filter((w) => w.endsWith('/lifecycle')).length, 2, 'reopen dispatches after a second reproof');
  assert.equal(h.listCalls, 7, 'exact API counts (T11 positive control)');
  assert.equal(h.readCalls, 4);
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
  assert.equal(h.readCalls, 1);
  assert.equal(h.listCalls, 1);
  assert.equal(await h.challenges(), 1, 'the first CHALLENGE elicits the bound READY (RULING 2)');
});

test('FM1: a READY carrying documentPath with an invented token drops whole, zero reads', { timeout: 60_000 }, async (t) => {
  const h = await openI3Page(t, { spliced: '', silentAgent: true });
  const { page, writes } = h;
  const frame = page.frame({ url: raw + '/index.html' });
  assert.ok(frame, 'the published frame exists');
  // Wait for the shell's post-load CHALLENGE and read the CURRENT value from
  // the frame, so the forged READY is bound except for its forbidden field.
  for (let i = 0; i < 24 && (await h.challengeValues()).length === 0; i += 1) await page.waitForTimeout(250);
  const current = (await h.challengeValues()).at(-1) as string;
  assert.ok(current, 'the frame received the current challenge');
  assert.equal(await h.challenges(), 1, 'the silent double elicits no re-send');
  const forged = (withPath: boolean) => frame.evaluate(([challenge, withPath]) => {
    window.parent.postMessage(
      { protocol: 'stp.review/1', kind: 'ready', nonce: 'xxxxxxxxxxxxxxxx', challenge,
        docToken: 'v1.' + 'a'.repeat(43), ...(withPath ? { documentPath: '/index.html' } : {}) }, '*');
  }, [current, withPath]);
  await forged(true);
  await page.waitForTimeout(1_000);
  assert.equal(h.readCalls, 0, 'out-of-schema drop whole: zero verification-read attempts (a rejected read would count here)');
  assert.equal(h.listCalls, 0);
  assert.equal(await h.challenges(), 1, 'no re-send triggered: the drop is the forbidden-field path, not the unbound path');
  assert.equal(writes.length, 0);
  assert.equal(await page.getByRole('dialog', { name: 'Add comment' }).count(), 0);
  // Isolation control: the same forged READY without the forbidden field is
  // bound and consumes the one armed opportunity — exactly one rejected read.
  await forged(false);
  await page.waitForTimeout(1_000);
  assert.equal(h.readCalls, 1, 'well-formed invented token: exactly one rejected verification read');
  assert.equal(h.listCalls, 0, 'no comment data returned or applied');
  assert.equal(writes.length, 0);
  assert.equal(await page.getByRole('dialog', { name: 'Add comment' }).count(), 0);
});

test('FM1b: a token minted for another release is rejected once and anchors nothing', { timeout: 60_000 }, async (t) => {
  const h = await openI3Page(t, { spliced: wrongToken });
  const { page, writes } = h;
  const frame = page.frameLocator('iframe.published-page');
  await page.waitForTimeout(1_000);
  assert.equal(h.readCalls, 1, 'exactly one rejected verification read');
  assert.equal(h.listCalls, 0, 'no comment data is returned or applied');
  await page.getByRole('button', { name: 'Add comment' }).click().catch(() => undefined);
  await frame.getByRole('heading', { name: 'Published page' }).click().catch(() => undefined);
  await page.waitForTimeout(500);
  assert.equal(writes.length, 0, 'no anchored effects without establishment');
  assert.equal(await page.getByRole('dialog', { name: 'Add comment' }).count(), 0);
});

test('FM1b twin: a token minted for another artifact is rejected once and anchors nothing', { timeout: 60_000 }, async (t) => {
  const h = await openI3Page(t, { spliced: otherArtifactToken });
  const { page, writes } = h;
  await page.waitForTimeout(1_000);
  assert.equal(h.readCalls, 1, 'exactly one rejected verification read');
  assert.equal(h.listCalls, 0, 'no comment data is returned or applied');
  assert.equal(writes.length, 0);
  assert.equal(await page.getByRole('dialog', { name: 'Add comment' }).count(), 0);
});

test('shell-boundary origin/source: a READY posted from the shell window itself is dropped', { timeout: 60_000 }, async (t) => {
  const h = await openI3Page(t);
  await h.page.getByText('seeded').waitFor();
  assert.equal(h.readCalls, 1, 'established via the genuine flow');
  assert.equal(h.listCalls, 1);
  await h.page.evaluate(() => {
    window.postMessage({ protocol: 'stp.review/1', kind: 'ready', nonce: 'x', challenge: 'x' }, '*');
  });
  await h.page.waitForTimeout(800);
  assert.equal(h.readCalls, 1, 'no further verification read from a shell-window message');
  assert.equal(h.writes.length, 0);
  assert.equal(await h.page.getByRole('button', { name: 'Resolve', exact: true }).count(), 1, 'establishment survived: the anchored row is still live');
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
  assert.equal(h.readCalls, 1, 'no further verification read either');
  assert.equal(writes.length, 0, 'zero anchored effects from the queued message');
  assert.equal(await banner(page).count(), 0, 'banner freshness only');
  // §4.4.1 de-establishment drops the anchored rows with the layer detached.
  assert.equal(await page.getByRole('button', { name: 'Resolve', exact: true }).count(), 0, 'anchored rows are down after the unbound READY');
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
  assert.equal(h.readCalls, 1);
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
  h.setRejectTokens(true);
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
  // Control for the presence timer: with no agent the real 4,000 ms wait
  // fires and the banner shows.
  await page.clock.fastForward(5_000);
  await page.getByText('Les commentaires ne sont pas disponibles sur cette page.').waitFor();
  h.setServeAgent(true);
  await page.getByRole('button', { name: 'Recharger' }).click();
  // The remount resets the panel, so open it again before waiting on rows.
  await page.getByRole('button', { name: /Commentaires/ }).first().waitFor({ timeout: 10_000 }).catch(() => undefined);
  await page.getByRole('button', { name: /Commentaires/ }).first().click().catch(() => undefined);
  await page.getByText('seeded').waitFor();
  assert.equal(h.readCalls, 1, 'the reload re-ran the verification read and established');
  assert.equal(h.listCalls, 1);
  assert.equal(await banner(page).count(), 0);
});

test('silent reproof de-establishes before dispatch: zero mutation effects', { timeout: 60_000 }, async (t) => {
  const h = await openI3Page(t);
  const { page, writes } = h;
  const frame = page.frame({ url: raw + '/index.html' });
  await page.getByText('seeded').waitFor();
  assert.equal(h.readCalls, 1, 'established via the verification read');
  assert.ok(frame, 'the published frame exists');
  await frame.evaluate(() => { (window as unknown as { __focusSilent?: boolean }).__focusSilent = true; });
  await page.getByRole('button', { name: 'Resolve', exact: true }).first().click();
  await page.clock.fastForward(5_000);
  await page.waitForTimeout(300);
  assert.equal(writes.filter((w) => w.endsWith('/lifecycle')).length, 0, 'no dispatch after silent reproof');
  assert.equal(await page.getByText('seeded').count(), 0, 'the anchored rows are down; nothing was asserted away');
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

// T11 first-load redirects, three variants (HTTP redirect, meta refresh,
// early-script location with A's load stalled), asserted identically.
async function assertFirstLoadRedirect(t: TestContext, variant: 'http' | 'meta' | 'script') {
  const tokenB = mintDocumentToken(secret, {
    artifactId: id, releaseId: bRelease, storedPath: 'b.html', bytesDigest: bytesDigestOf(Buffer.from('b bytes')),
  });
  const h = await openI3Page(t, { firstLoadRedirect: { path: '/b.html', token: tokenB, variant } });
  const { page, writes } = h;
  const bUrl = variant === 'http' ? raw + '/index.html' : raw + '/b.html';
  const frame = page.frame({ url: bUrl });
  assert.ok(frame, 'the frame landed on B after the redirect');
  await page.waitForTimeout(1_500);
  // Shell-observed loads. Measured premise: the HTTP-redirect and
  // early-script variants commit B before any load (exactly one); this
  // Chromium fires A's `load` before a 0-delay meta refresh, so the meta
  // variant records two loads (A's, then B's) — recorded, not normalized.
  const expectedLoads = variant === 'meta' ? 2 : 1;
  assert.equal(await h.iframeLoads(), expectedLoads, `the shell observed ${expectedLoads} published-frame load(s)`);
  assert.equal(await frame.evaluate(() => (window as unknown as { __loads?: number }).__loads ?? 0), 1, 'exactly one document load fired in B’s frame, and it is B’s');
  // READY ordering: A never commits a document (the redirect fires before any
  // load), so B is the only document and emits the standard pair — the
  // challenge-elicited bound READY plus the hello-bound one — exactly like a
  // direct load; only the first carries the shell effect.
  assert.equal(await h.readys(), 2, 'two READYs (the standard bound pair), one shell effect');
  // The one verification read carries token-B and is rejected on token
  // mismatch — except the meta variant, where the measured premise above
  // means the opportunity died with A’s load generation, so no read occurs.
  const expectedReads = variant === 'meta' ? 0 : 1;
  assert.equal(h.readCalls, expectedReads, 'exactly one verification read carrying token-B, rejected on mismatch');
  assert.equal(h.listCalls, 0, 'no comment data returned or applied');
  assert.equal(writes.length, 0, 'no anchored effects from B');
  assert.equal(await page.getByRole('dialog', { name: 'Add comment' }).count(), 0, 'no composer');
  assert.equal(await page.getByRole('button', { name: 'Resolve', exact: true }).count(), 0, 'no establishment: banner-only generation');
  // Presence-timeout clearing against the real 4,000 ms timer: advance the
  // clock past it — the bound READY of B cleared the input (the serveAgent:
  // false fixture above is the control proving the timer fires and shows the
  // banner when no bound READY arrives).
  await page.clock.fastForward(4_500);
  assert.equal(await banner(page).count(), 0, 'the B bound READY cleared the 4,000 ms presence timeout (presence claims no document, T10)');
  // Later anchor/intent attempts from B are refused.
  const current = (await h.challengeValues()).at(-1) as string;
  await page.getByRole('button', { name: 'Add comment' }).click().catch(() => undefined);
  await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page B' }).click().catch(() => undefined);
  await frame.evaluate((challenge) => {
    window.parent.postMessage({ protocol: 'stp.review/1', kind: 'intent', challenge, docToken: 'v1.' + 'b'.repeat(43) }, '*');
  }, current);
  await page.waitForTimeout(800);
  assert.equal(h.readCalls, expectedReads, 'no further verification read after the refused attempts');
  assert.equal(h.listCalls, 0);
  assert.equal(writes.length, 0, 'B anchors/intents give 0 further calls and 0 composer effects');
  assert.equal(await page.getByRole('dialog', { name: 'Add comment' }).count(), 0);
  return h;
}

test('pre-first-load A→B redirect, three variants: a single load of B, token-B rejected on the one read, banner-only', { timeout: 180_000 }, async (t) => {
  for (const variant of ['http', 'meta', 'script'] as const) {
    const h = await assertFirstLoadRedirect(t, variant);
    const expectedReads = variant === 'meta' ? 0 : 1;
    // A later fresh shell assignment of B establishes B normally: the
    // candidate path now serves B's document with the genuine candidate
    // token, and a full shell reload is a fresh assignment + load.
    h.assignB();
    await h.page.reload();
    await h.page.getByRole('button', { name: /Commentaires/ }).first().click().catch(() => undefined);
    await h.page.getByText('seeded').waitFor();
    assert.equal(h.readCalls, expectedReads + 1, `${variant}: the fresh assignment re-verified exactly once and established B`);
    assert.equal(h.listCalls, 1, `${variant}: the fresh assignment listed once`);
    assert.equal(await h.readys(), 2, `${variant}: the fresh assignment emits the standard bound pair again`);
    assert.equal(await banner(h.page).count(), 0);
  }
});

test('XR-N through the bypass: the leaked candidate token establishes and the created thread stores the candidate renderVersion', { timeout: 90_000 }, async (t) => {
  const h = await openI3Page(t, { spliced: '', xrBypass: true, seed: false });
  const { page, writes } = h;
  for (let i = 0; i < 24 && h.readCalls === 0; i += 1) await page.waitForTimeout(250);
  await page.waitForTimeout(500);
  assert.equal(h.nestedFetchSite, 'cross-site', 'the redirect chain kept its cross-site Fetch Metadata premise');
  const leaked = await page.frame({ url: raw + '/index.html' })?.evaluate(() => (window as unknown as { __xrToken?: string }).__xrToken ?? null);
  assert.equal(leaked, entryToken, 'the token was read out of the router-served nested document (the shell-routed candidate), not supplied by the harness');
  assert.equal(h.readCalls, 1, 'exactly one verification read, for the shell-routed candidate only');
  assert.equal(h.listCalls, 0, 'the seeded listing is empty in this fixture; establishment is proven by the anchored flow below');
  await page.getByRole('button', { name: 'Add comment' }).click();
  await page.frameLocator('iframe.published-page').getByRole('heading', { name: 'Published page' }).click();
  const composer = page.getByRole('dialog', { name: 'Add comment' });
  await composer.getByRole('textbox').waitFor();
  await composer.getByRole('textbox').fill('Bypassed');
  assert.equal(writes.filter((w) => w.startsWith('POST')).length, 0, 'explicit pre-submit mutation-zero: no mutation without the shell-UI submit');
  await composer.getByRole('button', { name: 'Comment', exact: true }).click();
  await page.waitForTimeout(1_500);
  assert.equal(writes.filter((w) => w.startsWith('POST')).length, 3, 'exactly one anchored thread created through the bypass');
  for (const payload of h.postPayloads) assertShellRoutedParams(payload);
  const anchorCreated = (h.createdAnchors[0] as { visualAnchors?: { anchor?: { renderVersion?: string } }[] } | undefined)?.visualAnchors?.[0]?.anchor;
  assert.equal(anchorCreated?.renderVersion, releaseId, 'the stored thread records the candidate release only (§3.6 bound)');
  // Exactly one persisted thread, proven by the listing, not by POST counts.
  for (let i = 0; i < 20 && h.lastByResource().filter((r) => r.kind === 'thread-structure-revision').length === 0; i += 1) await page.waitForTimeout(250);
  const persistedThreads = h.lastByResource().filter((r) => r.kind === 'thread-structure-revision');
  assert.equal(persistedThreads.length, 1, 'exactly one persisted thread in the by-resource listing after the create');
});

test('XR-N twins: the same bypassed token fails for another artifact, another file, a non-candidate and an unauthorized session', { timeout: 180_000 }, async (t) => {
  const otherFileToken = mintDocumentToken(secret, {
    artifactId: id, releaseId, storedPath: 'other.html', bytesDigest: candidateDigest,
  });
  assert.ok(otherFileToken !== entryToken);
  const cases: readonly (readonly [string, HarnessOptions])[] = [
    ['another artifact', { candidate: { artifactId: otherArtifactId } }],
    ['another file of this artifact', { candidate: { storedPath: 'other.html' } }],
    ['a non-candidate release', { candidate: { releaseId: bRelease } }],
    ['an unauthorized session', { noRights: true }],
  ];
  for (const [name, extra] of cases) {
    const h = await openI3Page(t, { spliced: '', xrBypass: true, seed: false, ...extra });
    for (let i = 0; i < 24 && h.readCalls === 0; i += 1) await h.page.waitForTimeout(250);
    await h.page.waitForTimeout(500);
    assert.equal(h.readCalls, 1, `${name}: exactly one rejected verification read (server recomputation over the twin candidate)`);
    assert.equal(h.listCalls, 0, `${name}: no comment data returned or applied`);
    assert.equal(h.writes.length, 0, `${name}: no anchored effects`);
    assert.equal(await h.page.getByText('seeded').count(), 0, `${name}: nothing listed`);
    assert.equal(await h.page.getByRole('dialog', { name: 'Add comment' }).count(), 0, `${name}: no composer`);
  }
});

test('a pending verification read is discarded whole when an unbound READY lands before it resolves', { timeout: 60_000 }, async (t) => {
  const h = await openI3Page(t, { holdList: true });
  const { page, writes } = h;
  const frame = page.frame({ url: raw + '/index.html' });
  assert.ok(frame, 'the published frame exists');
  for (let i = 0; i < 24 && h.readCalls === 0; i += 1) await page.waitForTimeout(250);
  assert.equal(h.readCalls, 1, 'the one verification read is in flight, held by the harness');
  // A queued previous-document replay lands while the read is pending: the
  // ticket dies with the de-establishment (§4.4.1 pending-response binding).
  await frame.evaluate(() => {
    window.parent.postMessage({ protocol: 'stp.review/1', kind: 'ready', nonce: 'x', challenge: 'stale-queued-value' }, '*');
  });
  await page.waitForTimeout(500);
  h.releaseList();
  await page.waitForTimeout(1_000);
  assert.equal(h.listCalls, 1, 'the read resolved, but its response was discarded whole');
  assert.equal(await page.getByText('seeded').count(), 0, 'the pending list never populates the shell thread list');
  assert.equal(writes.length, 0, 'no anchored effects');
  assert.equal(await page.getByRole('dialog', { name: 'Add comment' }).count(), 0, 'no establishment from the discarded read');
});
