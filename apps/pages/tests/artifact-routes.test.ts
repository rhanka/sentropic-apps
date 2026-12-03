import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { chromium } from 'playwright-core';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { createHmacUploadPageCookieSigner } from '@sentropic/artifacts/server/upload-page';
import { userKeyFor } from '../server/adapters/s3.ts';
import { createPagesArtifactRoutes, type PagesArtifactHost } from '../server/v1/artifact-routes.ts';
import { sameOrigin, site } from './fixtures/v0/server-http.ts';
import { browserOptions } from './fixtures/static-page/browser.ts';

const storageScopeId = 'pages-preprod';
const actor = {
  iss: 'https://issuer.example', sub: 'owner', email: 'owner@example.com', emailVerified: true, name: 'Owner',
  exp: 4_000_000_000, admin: false, scopes: ['pages:artifacts:read', 'pages:artifacts:write'],
};
const profile = compileArtifactsProfile({
  ...RADAR_ARTIFACTS_PROFILE, profileRevisionId: 'pages-artifacts.v2', resultEnvelopeVersion: 2,
  requireExpectedCurrentReleaseId: true,
  selectedCapabilities: [...RADAR_ARTIFACTS_PROFILE.selectedCapabilities, 'artifacts_list_versions', 'artifacts_revert'],
});

function fixture(overrides: Partial<PagesArtifactHost> = {}) {
  const calls: unknown[] = [];
  const artifactId = randomUUID();
  const sessionId = randomUUID();
  const signer = createHmacUploadPageCookieSigner({ secret: 'ab'.repeat(32) });
  const host: PagesArtifactHost = {
    profile, storageScopeId, actor: async () => actor, release: async () => undefined,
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
  const route = createPagesArtifactRoutes(host);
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
  const { request, calls, artifactId, sessionId, signer } = fixture();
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

test('browser upload exchanges the fragment, PUTs, commits and lists the file with package CSP', {
  skip: 'Waiting for the upstream @sentropic/artifacts upload renderer and CSP fix (§8).',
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
  await page.route(site + path, (route) => route.fulfill({
    contentType: 'text/html', body: renderUploadPage({ s3Origins: origins }),
    headers: { 'Content-Security-Policy': uploadPageCsp(origins) },
  }));
  await page.route(site + path + '/exchange', (route) => route.fulfill({
    json: { ok: true }, headers: { 'Set-Cookie': buildUploadPageCookie(signer.sign(sessionId), 60) },
  }));
  await page.route(site + path + '/files', (route) => route.fulfill({
    json: route.request().method() === 'GET' ? { assets: [asset] } : {
      uploadId, uploadUrl: origins[0] + '/put', requiredHeaders: { 'content-type': 'text/html' },
    },
  }));
  await page.route(origins[0] + '/put', (route) => route.fulfill({
    status: 200, headers: { 'Access-Control-Allow-Origin': site, 'Access-Control-Allow-Methods': 'PUT',
      'Access-Control-Allow-Headers': 'content-type' },
  }));
  await page.route(site + path + '/files/' + uploadId + '/commit', (route) => route.fulfill({ json: asset }));
  const exchange = page.waitForResponse(site + path + '/exchange');
  await page.goto(site + path + '#t=fixture');
  assert.equal((await exchange).status(), 200);
  const put = page.waitForResponse((response) => response.url() === origins[0] + '/put' && response.request().method() === 'PUT');
  await page.locator('#picker').setInputFiles({ name: 'index.html', mimeType: 'text/html', buffer: Buffer.from(text) });
  assert.equal((await put).request().postData(), text);
  await page.getByText('index.html: staged').waitFor();
  await page.getByRole('button', { name: /Copy asset list/ }).click();
  await page.getByText(/"path": "index.html"/).waitFor();
});
