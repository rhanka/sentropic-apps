import assert from 'node:assert/strict';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { bytesDigestOf, documentTokenPattern, verifyDocumentToken } from '../server/focus-token.ts';
import { createRawRouter } from '../server/router.ts';

// I3 T2/T11 router units (DESIGN §4.1): the token is spliced only into
// mint-eligible SRC navigations: no token on fetch/subresource, no token
// without the opt-in secret, and the served token verifies for the tuple.
const candidate = 'b0000000-0000-4000-8000-000000000001';
const stored = Buffer.from('<!doctype html><html><head><title>t</title></head><body>x</body></html>');
const secret = Buffer.alloc(32, 5);
const NAV = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-site' };

function route(secretOption?: Buffer, channel: 'stable' | 'pinned' = 'stable') {
  return createRawRouter('https://site.example.test', {
    commentsEnabled: true,
    ...(secretOption ? { documentTokenSecret: secretOption } : {}),
    artifactReader: {
      grantAge: 55,
      redeem: async () => undefined,
      resolve: async () => ({ artifactId: candidate, releaseId: 'b0000000-0000-4000-8000-000000000002', channel, targetOrigin: `https://${candidate}.example.test` }),
      raw: async () => ({ status: 200, bytes: stored, headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
    },
  });
}
async function fetchAs(router: ReturnType<typeof route>, headers: Record<string, string>) {
  const req = new IncomingMessage(new Socket());
  req.method = 'GET';
  req.headers = { cookie: '__Host-artifacts_grant=test-grant', ...headers };
  req.headersDistinct = { 'sec-fetch-dest': [headers['sec-fetch-dest'] ?? 'iframe'] };
  return router({ req, target: '/index.html', path: '/index.html', origin: `https://${candidate}.example.test` }, candidate);
}
const tokenOf = async (router: ReturnType<typeof route>, headers: Record<string, string>) => {
  const res = await fetchAs(router, headers);
  const body = await res.text();
  const hit = body.match(/<meta name="sentropic-reader-document" content="(v1\.[A-Za-z0-9_-]{43})">/);
  return { res, body, token: hit?.[1] };
};

test('mint-eligible navigation gets the unit plus no-store, and the token verifies', async () => {
  const { res, body, token } = await tokenOf(route(secret), NAV);
  assert.ok(token, 'the splice unit carries the token');
  assert.match(token, documentTokenPattern);
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.ok(body.includes('<script defer src="/_reader/agent.js"></script>'));
  assert.equal(verifyDocumentToken(secret, {
    artifactId: candidate, releaseId: 'b0000000-0000-4000-8000-000000000002',
    storedPath: 'index.html', bytesDigest: bytesDigestOf(stored),
  }, token), true);
});

test('fetch-class requests get the SRC tag alone, mode unchanged, no token', async () => {
  const { body, token } = await tokenOf(route(secret), { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', 'sec-fetch-site': 'same-origin' });
  assert.equal(token, undefined);
  assert.ok(body.includes('<script defer src="/_reader/agent.js"></script>'));
});

test('artifact-initiated navigations and missing metadata keep the plain tag', async () => {
  for (const headers of [{ ...NAV, 'sec-fetch-site': 'same-origin' }, { ...NAV, 'sec-fetch-site': 'none' }, {}]) {
    const { token } = await tokenOf(route(secret), headers as Record<string, string>);
    assert.equal(token, undefined);
  }
});

test('without the gated secret even navigations keep the plain tag (dormant)', async () => {
  const { res, body, token } = await tokenOf(route(), NAV);
  assert.equal(token, undefined);
  assert.ok(body.includes('<script defer src="/_reader/agent.js"></script>'));
  assert.notEqual(res.headers.get('Cache-Control'), 'no-store');
});

test('a pinned (non-current) channel mints no token', async () => {
  const { token } = await tokenOf(route(secret, 'pinned'), NAV);
  assert.equal(token, undefined);
});

test('a non-candidate path mints no token (the verifier pins the candidate file)', async () => {
  const router = route(secret);
  const req = new IncomingMessage(new Socket());
  req.method = 'GET';
  req.headers = { cookie: '__Host-artifacts_grant=test-grant', ...NAV };
  req.headersDistinct = { 'sec-fetch-dest': ['iframe'] };
  const res = await router({ req, target: '/other.html', path: '/other.html', origin: `https://${candidate}.example.test` }, candidate);
  const body = await res.text();
  assert.equal(body.includes('sentropic-reader-document'), false);
  assert.ok(body.includes('<script defer src="/_reader/agent.js"></script>'));
});
