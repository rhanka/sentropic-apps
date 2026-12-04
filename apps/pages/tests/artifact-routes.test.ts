import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { chromium, type Route } from 'playwright-core';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { createHmacUploadPageCookieSigner } from '@sentropic/artifacts/server/upload-page';
import { userKeyFor } from '../server/adapters/s3.ts';
import { createPagesArtifactRoutes, type PagesArtifactHost } from '../server/v1/artifact-routes.ts';
import { pagesBrowserUploadEnabled } from '../server/v1/artifacts.ts';
import { createShell } from '../shell/svelte/host.ts';
import { rawBase, sameOrigin, site } from './fixtures/v0/server-http.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';

const storageScopeId = 'pages-preprod';
const actor = {
  iss: 'https://issuer.example', sub: 'owner', email: 'owner@example.com', emailVerified: true, name: 'Owner',
  exp: 4_000_000_000, admin: false, scopes: ['pages:artifacts:read', 'pages:artifacts:write'],
};
const profile = compileArtifactsProfile({
  ...RADAR_ARTIFACTS_PROFILE, profileRevisionId: 'pages-artifacts.v2', resultEnvelopeVersion: 2,
  requireExpectedCurrentReleaseId: true,
  selectedCapabilities: [...new Set([...RADAR_ARTIFACTS_PROFILE.selectedCapabilities, 'artifacts_list_versions',
    'artifacts_revert', 'artifacts_create_upload_page'] as const)],
  operations: [
    ...RADAR_ARTIFACTS_PROFILE.operations.filter(({ operation }) => operation !== 'create_upload_page'),
    { operation: 'create_upload_page', limits: {}, defaults: {} },
  ],
});

async function serveShell(route: Route) {
  const response = await createShell(site, rawBase, 'v0').render(new URL(route.request().url()).pathname);
  return response ? route.fulfill({ headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) })
    : route.fulfill({ status: 404 });
}

function fixture(overrides: Partial<PagesArtifactHost> = {}, browserUpload = false) {
  const calls: unknown[] = [];
  const artifactId = randomUUID();
  const sessionId = randomUUID();
  const signer = createHmacUploadPageCookieSigner({ secret: 'ab'.repeat(32) });
  const host: PagesArtifactHost = {
    profile, storageScopeId, actor: async () => actor,
    async invoke(tool, args, principal) {
      calls.push({ tool, args, principal: principal.sub });
      return { ok: true, replayed: false, invocationId: randomUUID(), commitState: 'not_committed',
        result: { status: 200, body: { permissions: { write: true } } } };
    },
    upload: {
      signer, s3Origins: ['https://storage.example'],
      pages: {
        async get(pageSessionId) {
          return { pageSessionId, artifactId, storageScopeId, ownerId: userKeyFor(actor.iss, actor.sub),
            tokenHash: '', state: 'exchanged', maxFiles: 1, createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString() };
        },
        create: async () => {}, markExpired: async () => {}, markExchanged: async () => {},
        listExpiredPages: async () => [],
        countActiveByOwner: async () => 1,
      },
      service: {
        async mint() { throw new Error('unexpected mint'); },
        async exchange() { throw new Error('unexpected exchange'); },
        async listStaged() { return []; },
        async commitFile() { throw new Error('unexpected commit'); },
        async createFile(input) {
          calls.push(input);
          return { uploadId: randomUUID(), uploadUrl: 'https://storage.example/upload', method: 'PUT',
            expiresAt: new Date().toISOString(), maxSize: 100, requiredHeaders: {}, stagingKey: 'private' };
        },
      },
    },
    confirmation: {
      read: async () => undefined, approve: async () => false, install: async () => {},
      port: { async request() { throw new Error('unexpected request'); }, async consume() { return 'invalid'; } },
    },
    ...overrides,
  };
  const route = createPagesArtifactRoutes(host, false, browserUpload);
  const request = (path: string, args: Record<string, unknown> = {}, headers: Record<string, string> = sameOrigin(site)) =>
    route(new Request(site + path, { method: 'POST', headers }), async () => args);
  return { calls, artifactId, sessionId, signer, request };
}

test('browser and MCP dispatch the same selected versions tool under the verified principal', async () => {
  const { request, calls, artifactId } = fixture();
  const args = { artifactId, limit: 1 };
  const browser = await request('/api/artifacts_list_versions', { ...args, workspaceRef: 'personal' });
  assert.equal(browser?.status, 200);
  const endpoint = '/api/v1/mcp/apps/pages';
  assert.equal((await request(endpoint))?.status, 401);
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    request(endpoint, { jsonrpc: '2.0', id: 1, method, params }, { Authorization: 'Bearer fixture' });
  const initialized = await rpc('initialize', { protocolVersion: '2025-06-18' });
  assert.equal((await initialized?.json()).result.protocolVersion, '2025-06-18');
  const tools = (await (await rpc('tools/list'))?.json()).result.tools;
  assert.ok(tools.some((tool: { name: string }) => tool.name === 'artifacts_list_versions'));
  const mcp = await rpc('tools/call', { name: 'artifacts_list_versions', arguments: args });
  assert.equal(mcp?.status, 200);
  assert.equal((await mcp?.json()).result.structuredContent.ok, true);
  assert.deepEqual(calls, Array(2).fill({ tool: 'artifacts_list_versions', args, principal: 'owner' }));
});

test('write-scoped tools are refused to read-only MCP clients', async () => {
  const { request, calls } = fixture({ actor: async () => ({ ...actor, scopes: ['pages:artifacts:read'] }) });
  const outcome = await request('/api/v1/mcp/apps/pages', {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'artifacts_revert' },
  }, { Authorization: 'Bearer fixture' });
  assert.equal(outcome?.status, 403);
  assert.deepEqual(calls, []);
});

test('upload operations use the artifact from the owner-checked page and the cookie must match its URL', async () => {
  const { request, calls, artifactId, sessionId, signer } = fixture({}, true);
  const other = randomUUID();
  const path = '/api/v1/artifacts/upload/' + sessionId + '/files';
  const args = { artifactId: other, path: 'index.html', mimeType: 'text/html', size: 10 };
  const headers = { ...sameOrigin(site), 'X-Artifact-Upload': '1' };
  const cookie = (id: string) => '__Host-artifacts_upload=' + signer.sign(id);
  assert.equal((await request(path, args, { ...headers, Cookie: cookie(other) }))?.status, 403);
  const valid = await request(path, args, { ...headers, Cookie: cookie(sessionId) });
  assert.equal(valid?.status, 201);
  assert.equal((await valid?.json()).stagingKey, undefined);
  assert.equal((calls.at(-1) as { artifactId: string }).artifactId, artifactId);
});

test('the browser upload gate hides the MCP capability and denies creation and exchange', async () => {
  const { request, calls, artifactId, sessionId } = fixture();
  const mcp = '/api/v1/mcp/apps/pages';
  const rpc = (method: string, params?: object) =>
    request(mcp, { jsonrpc: '2.0', id: 1, method, params }, { Authorization: 'Bearer fixture' });
  const list = await rpc('tools/list');
  assert.ok(!(await list?.json()).result.tools.some(({ name }: { name: string }) => name === 'artifacts_create_upload_page'));
  for (const response of [
    await request('/api/artifacts_create_upload_page', { artifactId }),
    await request('/api/v1/artifacts/upload/' + sessionId + '/exchange', { token: 'fixture' }),
    await rpc('tools/call', { name: 'artifacts_create_upload_page', arguments: { artifactId } }),
  ]) {
    assert.equal(response?.status, 503);
    assert.deepEqual(await response?.json(), { code: 'browser_upload_unavailable' });
  }
  assert.deepEqual(calls, []);
});

test('an admin can reduce and revoke access from the page list without opening the reader', async (t) => {
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => localStorage.setItem('locale', 'en'));
  const id = randomUUID();
  const grantId = randomUUID();
  const title = 'The page only its readers can open';
  const access = { grantId, displayName: 'Named reader', emailHint: '', pending: false, role: 'commenter' };
  let grants = [access];
  const changes: object[] = [];
  const readerVisits: string[] = [];
  await page.route(site + '/**', (route) => {
    const url = new URL(route.request().url());
    switch (url.pathname) {
      case '/auth/me':
        return route.fulfill({ json: { admin: true, approved: true, artifacts: true, displayName: 'Admin' } });
      case '/api/pages': return route.fulfill({ json: [] });
      case '/admin/pages': return route.fulfill({ json: [{ id, title, createdAt: '2026-11-01T13:00:00.000Z' }] });
      case '/api/artifacts_list_access':
        assert.equal(url.searchParams.get('pageId'), id);
        return route.fulfill({ json: grants });
      case '/api/artifacts_set_access': {
        const change = route.request().postDataJSON();
        changes.push(change);
        grants = change.revoke ? [] : [{ ...access, role: change.role }];
        return route.fulfill({ status: 204 });
      }
      case '/p/' + id:
        readerVisits.push(url.pathname);
        return route.fulfill({ status: 404 });
      default: return serveShell(route);
    }
  });
  await page.goto(site);
  await page.getByRole('button', { name: 'All pages' }).click();
  await page.getByRole('button', { name: 'Manage access' }).click();
  const dialog = page.getByRole('dialog', { name: /Manage access to/ });
  await dialog.getByRole('button', { name: 'Change to viewer' }).click();
  await dialog.getByText('Viewer', { exact: true }).waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'Share', exact: true }).count(), 0);
  assert.equal(await dialog.getByRole('combobox').count(), 0);
  await dialog.getByRole('button', { name: 'Remove Named reader' }).click();
  await dialog.getByText('Named reader', { exact: true }).waitFor({ state: 'hidden' });
  assert.deepEqual(changes, [{ pageId: id, grantId, role: 'viewer' }, { pageId: id, revoke: grantId }]);
  assert.deepEqual(readerVisits, []);
});

test('browser uploads and publishes a new version after exchange and commit with package CSP', {
  skip: !pagesBrowserUploadEnabled('on') && 'Waiting on the @sentropic/artifacts 0.2.29 pin for the renderer and CSP fix (§8).',
}, async (t) => {
  const { artifactId, sessionId, signer } = fixture();
  const uploadId = randomUUID();
  const path = '/api/v1/artifacts/upload/' + sessionId;
  const text = '<!doctype html><title>Uploaded edition</title>';
  const asset = { artifactId, uploadId, path: 'index.html', mimeType: 'text/html',
    size: Buffer.byteLength(text), digest: 'sha256:' + '0'.repeat(64), pageSessionId: sessionId };
  const { renderUploadPage, uploadPageCsp, buildUploadPageCookie } = await import('@sentropic/artifacts/server/upload-page');
  const origins = ['https://storage.example'];
  const browser = await chromium.launch(await browserOptions(t));
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.addInitScript(() => localStorage.setItem('locale', 'en'));
  const head = randomUUID();
  const context = page.context();
  let committed = false;
  const publications: unknown[] = [];
  await context.route(site + '/**', (route) => {
    switch (new URL(route.request().url()).pathname) {
      case '/auth/me': return route.fulfill({ json: { approved: true, admin: false, artifacts: true, browserUpload: true } });
      case '/api/pages':
        return route.fulfill({ json: [{ id: artifactId, title: 'Test page', createdAt: '2026-11-01T13:00:00.000Z' }] });
      case '/api/artifacts_list_versions':
        return route.fulfill({ json: { output: { versions: [], currentReleaseId: head } } });
      case '/api/artifacts_create_upload_page':
        return route.fulfill({ json: { output: { pageSessionId: sessionId, uploadPageUrl: site + path + '#t=fixture' } } });
      case path:
        return route.fulfill({ contentType: 'text/html', body: renderUploadPage({ s3Origins: origins }),
          headers: { 'Content-Security-Policy': uploadPageCsp(origins) } });
      case path + '/exchange':
        return route.fulfill({ json: { ok: true }, headers: { 'Set-Cookie': buildUploadPageCookie(signer.sign(sessionId), 60) } });
      case path + '/files':
        return route.fulfill({ json: route.request().method() === 'GET' ? { assets: committed ? [asset] : [] } : {
          uploadId, uploadUrl: origins[0] + '/put', requiredHeaders: { 'content-type': 'text/html' },
        } });
      case path + '/files/' + uploadId + '/commit':
        committed = true;
        return route.fulfill({ json: asset });
      case '/api/artifacts_list_assets':
        return route.fulfill({ json: { output: { assets: committed ? [asset] : [] } } });
      case '/api/artifacts_publish_bundle_v2':
        publications.push(route.request().postDataJSON());
        return route.fulfill({ json: { output: { stableUrl: site + '/p/' + artifactId } } });
      default: return serveShell(route);
    }
  });
  await context.route(origins[0] + '/put', (route) => route.fulfill({
    status: 200, headers: { 'Access-Control-Allow-Origin': site, 'Access-Control-Allow-Methods': 'PUT',
      'Access-Control-Allow-Headers': 'content-type' },
  }));
  await page.goto(site);
  await page.getByRole('button', { name: 'Versions' }).click();
  await page.getByRole('button', { name: 'Prepare a new version' }).click();
  const exchange = context.waitForEvent('requestfinished', (request) => request.url() === site + path + '/exchange');
  const popup = context.waitForEvent('page');
  await page.getByRole('link', { name: 'Open upload page' }).click();
  const uploadPage = await popup;
  assert.equal((await (await exchange).response())?.status(), 200);
  const put = uploadPage.waitForResponse((response) => response.url() === origins[0] + '/put' && response.request().method() === 'PUT');
  await uploadPage.locator('#picker').setInputFiles({ name: 'index.html', mimeType: 'text/html', buffer: Buffer.from(text) });
  assert.equal((await put).request().postData(), text);
  await uploadPage.getByText('index.html: staged').waitFor();
  await page.getByRole('button', { name: 'Review files' }).click();
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await page.getByRole('link', { name: 'Open page' }).waitFor();
  assert.deepEqual(publications, [{ artifactId, expectedCurrentReleaseId: head,
    idempotencyKey: (publications[0] as { idempotencyKey: string }).idempotencyKey, assets: [{ path: 'index.html', uploadId }] }]);
});
