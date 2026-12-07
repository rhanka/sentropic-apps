import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { createPagesArtifactRoutes, pagesMcpPath, type PagesArtifactHost } from '../server/v1/artifact-routes.ts';
import { createPagesMcpAuth, pagesMcpScopes } from '../server/v1/mcp-auth.ts';

const SITE = 'https://pages-mcp.test.local';
const RESOURCE = SITE + pagesMcpPath;
const CANONICAL_PRM = SITE + '/.well-known/oauth-protected-resource' + pagesMcpPath;
const KEY_ID = 'pages-mcp-test-key';
const READ = 'pages:artifacts:read';
const WRITE = 'pages:artifacts:write';

const profile = compileArtifactsProfile({
  ...RADAR_ARTIFACTS_PROFILE, profileRevisionId: 'pages-artifacts.v2', resultEnvelopeVersion: 2,
  requireExpectedCurrentReleaseId: true,
  selectedCapabilities: [...new Set([...RADAR_ARTIFACTS_PROFILE.selectedCapabilities, 'artifacts_list_versions',
    'artifacts_revert', 'artifacts_create_upload_page', 'artifacts_publish_bundle_v2'] as const)],
  operations: [
    ...RADAR_ARTIFACTS_PROFILE.operations.filter(({ operation }) => operation !== 'create_upload_page'),
    { operation: 'create_upload_page', limits: {}, defaults: {} },
    { operation: 'publish_bundle_v2', limits: { idempotencyKeyMaxUnits: 256 }, defaults: { profile: {} } },
  ],
});

type FakeIdp = {
  issuer: string;
  tokenUrl: string;
  publicKey: Awaited<ReturnType<typeof generateKeyPair>>['publicKey'];
  accessToken(sub: string, scope: string, options?: { aud?: string; expired?: boolean }): Promise<string>;
  issueRefresh(sub: string, scope: string): string;
};

async function startFakeMcpIdp(t: TestContext): Promise<FakeIdp> {
  const { publicKey, privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const publicJwk = { ...await exportJWK(publicKey), alg: 'EdDSA', kid: KEY_ID, use: 'sig' };
  const refreshTokens = new Map<string, { sub: string; scope: string }>();
  let issuer = '';
  const accessToken = async (sub: string, scope: string, options: { aud?: string; expired?: boolean } = {}) => {
    const payload: JWTPayload = { scope, client_id: 'pages-mcp' };
    const signer = new SignJWT(payload)
      .setProtectedHeader({ alg: 'EdDSA', kid: KEY_ID })
      .setIssuer(issuer).setSubject(sub).setAudience(options.aud ?? RESOURCE).setIssuedAt();
    if (options.expired) signer.setExpirationTime(new Date(Date.now() - 5_000));
    else signer.setExpirationTime('5m');
    return signer.sign(privateKey);
  };
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', issuer);
    const json = (body: unknown, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    };
    if (url.pathname === '/.well-known/jwks.json' && req.method === 'GET') return json({ keys: [publicJwk] });
    if (url.pathname === '/.well-known/oauth-authorization-server' && req.method === 'GET') {
      return json({ issuer, authorization_endpoint: issuer + '/authorize', token_endpoint: issuer + '/token',
        jwks_uri: issuer + '/.well-known/jwks.json', scopes_supported: [...pagesMcpScopes],
        response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'] });
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const form = new URLSearchParams(body);
      if (form.get('grant_type') !== 'refresh_token') return json({ error: 'unsupported_grant_type' }, 400);
      const grant = refreshTokens.get(form.get('refresh_token') ?? '');
      if (!grant) return json({ error: 'invalid_grant' }, 400);
      refreshTokens.delete(form.get('refresh_token')!);
      const rotated = randomUUID();
      refreshTokens.set(rotated, grant);
      return json({ access_token: await accessToken(grant.sub, grant.scope),
        refresh_token: rotated, token_type: 'Bearer', expires_in: 300 });
    }
    return json({ error: 'not_found' }, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  issuer = `http://127.0.0.1:${address.port}`;
  return { issuer, tokenUrl: issuer + '/token', publicKey,
    accessToken,
    issueRefresh: (sub: string, scope: string) => {
      const refresh = randomUUID();
      refreshTokens.set(refresh, { sub, scope });
      return refresh;
    } };
}

function stubHost(calls: unknown[], artifactId = randomUUID()): PagesArtifactHost {
  return {
    profile, storageScopeId: 'pages-preprod', actor: async () => { throw new Error('stub actor is never used'); },
    async invoke(tool, args, principal) {
      calls.push({ tool, args, principal: principal.sub });
      return { ok: true, replayed: false, invocationId: randomUUID(), commitState: 'not_committed',
        result: { status: 200, body: { artifactId } } };
    },
    upload: {
      signer: { sign: () => '', verify: () => '' } as never,
      s3Origins: [],
      pages: {
        get: async () => undefined, create: async () => {}, markExpired: async () => {}, markExchanged: async () => {},
        listExpiredPages: async () => [], countActiveByOwner: async () => 0,
      },
      service: {
        mint: async () => { throw new Error('unexpected mint'); },
        exchange: async () => { throw new Error('unexpected exchange'); },
        listStaged: async () => [], commitFile: async () => { throw new Error('unexpected commit'); },
        createFile: async () => { throw new Error('unexpected create'); },
      },
    },
    confirmation: {
      read: async () => undefined, approve: async () => false, install: async () => {},
      port: { async request() { throw new Error('unexpected request'); }, async consume() { return 'invalid'; } },
    },
  };
}

async function startRouteServer(t: TestContext, route: ReturnType<typeof createPagesArtifactRoutes>) {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(name, value);
        else if (Array.isArray(value)) headers.set(name, value.join(', '));
      }
      const request = body.length && req.method !== 'GET' && req.method !== 'HEAD'
        ? new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers, body })
        : new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers });
      const response = await route(request, async () => JSON.parse(body.toString('utf8')));
      if (!response) {
        res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 'not_found' }));
        return;
      }
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 'internal_error' }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

test('protected-resource metadata answers on the canonical, root and legacy paths', async (t) => {
  const idp = await startFakeMcpIdp(t);
  // The metadata assertions below do not depend on the IdP keys; the injected
  // source only lets the same instance verify tokens in the tests that follow.
  const { publicKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const { mcp } = createPagesMcpAuth({ siteOrigin: SITE, oidcIssuer: idp.issuer, env: {},
    keySource: { resolveKey: async () => publicKey } });
  const metadata = mcp.metadata();
  assert.equal(metadata.resource, RESOURCE);
  assert.deepEqual(metadata.authorization_servers, [idp.issuer]);
  assert.deepEqual(new Set(metadata.scopes_supported), new Set([READ, WRITE]));
  assert.deepEqual(metadata.bearer_methods_supported, ['header']);

  const canonical = await mcp.handle(new Request(CANONICAL_PRM));
  assert.equal(canonical?.status, 200);
  assert.deepEqual((await canonical?.json()).resource, RESOURCE);

  // The core serves only the canonical path and the pre-RFC appended suffix:
  // the bare root well-known is served by the site router from the same
  // metadata document.
  assert.equal(await mcp.handle(new Request(SITE + '/.well-known/oauth-protected-resource')), null);
  assert.equal(await mcp.handle(new Request(SITE + '/api/other')), null);
  const legacy = await mcp.handle(new Request(RESOURCE + '/.well-known/oauth-protected-resource'));
  assert.equal(legacy?.status, 308);
  assert.equal(legacy?.headers.get('location'), CANONICAL_PRM);

  // Discovery chain: the PRM points at an authorization server whose metadata
  // describes the token endpoint, the JWKS and the Pages scopes.
  const authorizationServer = metadata.authorization_servers[0];
  const discovery = await (await fetch(authorizationServer + '/.well-known/oauth-authorization-server')).json();
  assert.equal(discovery.issuer, idp.issuer);
  assert.equal(discovery.token_endpoint, idp.tokenUrl);
  assert.equal(discovery.jwks_uri, idp.issuer + '/.well-known/jwks.json');
  assert.ok(discovery.scopes_supported.includes(READ));
  assert.ok(discovery.scopes_supported.includes(WRITE));
  const jwks = await (await fetch(discovery.jwks_uri)).json();
  assert.equal(jwks.keys.length, 1);
});

test('unauthenticated MCP calls are challenged with the resource metadata URL', async (t) => {
  const idp = await startFakeMcpIdp(t);
  const { publicKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const { mcp } = createPagesMcpAuth({ siteOrigin: SITE, oidcIssuer: idp.issuer, env: {},
    keySource: { resolveKey: async () => publicKey } });
  const route = createPagesArtifactRoutes(stubHost([]), false, false, mcp);
  const response = await route(new Request(RESOURCE, { method: 'POST',
    headers: { 'Content-Type': 'application/json' } }),
  async () => ({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }));
  assert.equal(response?.status, 401);
  const challenge = response?.headers.get('www-authenticate') ?? '';
  assert.match(challenge, /^Bearer /);
  assert.ok(challenge.includes('error="invalid_token"'));
  assert.ok(challenge.includes(`resource_metadata="${CANONICAL_PRM}"`));
});

async function connectClient(origin: string, token: string) {
  const transport = new StreamableHTTPClientTransport(new URL(origin + pagesMcpPath), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'pages-mcp-oauth-test', version: '0.0.0' });
  await client.connect(transport);
  return { client, transport };
}

test('an SDK client lists the tools and publishes a page, then refreshes after expiry', async (t) => {
  const idp = await startFakeMcpIdp(t);
  const { mcp } = createPagesMcpAuth({ siteOrigin: SITE, oidcIssuer: idp.issuer, env: {},
    keySource: { resolveKey: async () => idp.publicKey } });
  const calls: unknown[] = [];
  const artifactId = randomUUID();
  const route = createPagesArtifactRoutes(stubHost(calls, artifactId), false, false, mcp);
  const origin = await startRouteServer(t, route);
  const scope = `${READ} ${WRITE}`;

  const token = await idp.accessToken('owner', scope);
  const { client } = await connectClient(origin, token);
  const listed = await client.listTools();
  const names = listed.tools.map((tool) => tool.name);
  assert.ok(names.includes('artifacts_list_versions'));
  assert.ok(names.includes('artifacts_publish_bundle_v2'));

  const published = await client.callTool({ name: 'artifacts_publish_bundle_v2', arguments: {
    artifactId, idempotencyKey: randomUUID(), expectedCurrentReleaseId: null,
    files: [{ path: 'index.html', mimeType: 'text/html', text: '<h1>OAuth page</h1>' }],
  } });
  assert.equal((published as { isError?: boolean }).isError ?? false, false);
  const structured = (published as { structuredContent?: unknown }).structuredContent;
  assert.ok(structured && typeof structured === 'object');
  assert.ok(JSON.stringify(structured).includes(artifactId));
  assert.ok(calls.some((call) => (call as { tool?: string }).tool === 'artifacts_publish_bundle_v2'));
  assert.equal(SITE + '/p/' + artifactId, RESOURCE.replace(pagesMcpPath, '/p/' + artifactId));

  const foreign = await idp.accessToken('owner', scope, { aud: 'https://other.example/mcp' });
  const foreignResponse = await fetch(origin + pagesMcpPath, { method: 'POST',
    headers: { Authorization: `Bearer ${foreign}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }) });
  assert.equal(foreignResponse.status, 401);
  assert.ok((foreignResponse.headers.get('www-authenticate') ?? '').includes('error="invalid_token"'));

  const readOnly = await idp.accessToken('owner', READ);
  const denied = await fetch(origin + pagesMcpPath, { method: 'POST',
    headers: { Authorization: `Bearer ${readOnly}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/call',
      params: { name: 'artifacts_publish_bundle_v2', arguments: { artifactId } } }) });
  assert.equal(denied.status, 403);
  assert.ok((denied.headers.get('www-authenticate') ?? '').includes('insufficient_scope'));

  const refresh = idp.issueRefresh('owner', scope);
  const expired = await idp.accessToken('owner', scope, { expired: true });
  const stale = await fetch(origin + pagesMcpPath, { method: 'POST',
    headers: { Authorization: `Bearer ${expired}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list', params: {} }) });
  assert.equal(stale.status, 401);

  const refreshed = await (await fetch(idp.tokenUrl, { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh }) })).json() as {
    access_token?: unknown; refresh_token?: unknown };
  assert.equal(typeof refreshed.access_token, 'string');
  assert.equal(typeof refreshed.refresh_token, 'string');
  assert.notEqual(refreshed.refresh_token, refresh);
  const replayed = await fetch(idp.tokenUrl, { method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh }) });
  assert.equal(replayed.status, 400);

  const { client: restarted } = await connectClient(origin, refreshed.access_token as string);
  const relisted = await restarted.listTools();
  assert.ok(relisted.tools.some((tool) => tool.name === 'artifacts_publish_bundle_v2'));
});
