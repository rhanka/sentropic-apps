import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  PASSKEY_FRESH_ACR,
  STEP_UP_INITIATION_PROGRAMMATIC,
  STEP_UP_ROUTE_DISABLED_CODE,
  createAuthHonoStub,
  isPasskeyFreshAcr,
} from '../src/ui/step-up/auth-hono-adapter.ts';

function post(body: string, contentType: string): Request {
  return new Request('https://remote.example/auth/step-up', {
    method: 'POST',
    headers: { 'content-type': contentType, origin: 'https://remote.example' },
    body,
  });
}

test('should pin the exact PASSKEY_FRESH_ACR wire value and compare it by strict equality', () => {
  assert.equal(PASSKEY_FRESH_ACR, 'urn:sentropic:loa:passkey-fresh');
  assert.equal(isPasskeyFreshAcr('urn:sentropic:loa:passkey-fresh'), true);
  // SAT-03: the bare word is a prose nickname — never sent, stored or compared.
  assert.equal(isPasskeyFreshAcr('passkey-fresh'), false);
  assert.equal(isPasskeyFreshAcr('URN:SENTROPIC:LOA:PASSKEY-FRESH'), false);
  assert.equal(isPasskeyFreshAcr(undefined), false);
  assert.equal(isPasskeyFreshAcr(null), false);
});

test('should mark the pin site TODO(auth-hono-0.19.0) until the package is published', () => {
  const source = readFileSync(
    fileURLToPath(new URL('../src/ui/step-up/auth-hono-adapter.ts', import.meta.url)),
    'utf8',
  );
  assert.match(source, /TODO\(auth-hono-0\.19\.0\)/);
  assert.match(source, /@sentropic\/auth-hono/);
});

test('should answer 404 step_up_route_disabled on POST /auth/step-up for every content type', async () => {
  const stub = createAuthHonoStub();
  assert.equal(STEP_UP_INITIATION_PROGRAMMATIC, 'programmatic');
  for (const request of [
    post(JSON.stringify({ purpose: 'operate-acquire', targetId: 'x' }), 'application/json'),
    post('purpose=operate-acquire&targetId=x', 'application/x-www-form-urlencoded'),
    post('raw', 'text/plain'),
  ]) {
    const response = await stub.stepUpRoute(request);
    assert.equal(response.status, 404, request.headers.get('content-type')!);
    assert.deepEqual(await response.json(), { code: STEP_UP_ROUTE_DISABLED_CODE });
  }
  // No route accepts purpose or targetId from a client: nothing was recorded.
  assert.equal(stub.beginStepUpCalls.length, 0);
});

test('should start the ceremony through beginStepUp with server-derived values only', async () => {
  const stub = createAuthHonoStub();
  const request = new Request('https://remote.example/auth/step-up/start', {
    method: 'POST',
    headers: { origin: 'https://remote.example', 'content-type': 'application/x-www-form-urlencoded' },
    body: 'startTicket=tk_AAAAAAAAAAAAAAAAAAA',
  });
  const response = await stub.beginStepUp(request, {
    purpose: 'operate-acquire',
    targetId: 'remote-preprod:conn_AAAAAAAAAAAAAAAAAAAAAA:ch_AAAAAAAAAAAAAAAAAAA',
    returnTo: '/auth/step-up/done',
  });
  assert.equal(response.status, 303);
  assert.match(response.headers.get('location')!, /^https:\/\/auth\.sent-tech\.ca\/.*prompt=login/);
  assert.match(response.headers.get('set-cookie')!, /__Host-remote_session_stepup=.*Max-Age=600/);
  assert.deepEqual(stub.beginStepUpCalls, [{
    purpose: 'operate-acquire',
    targetId: 'remote-preprod:conn_AAAAAAAAAAAAAAAAAAAAAA:ch_AAAAAAAAAAAAAAAAAAA',
    returnTo: '/auth/step-up/done',
  }]);

  // A client-shaped call (empty or relative target) is refused generically.
  const bad = await stub.beginStepUp(request, { purpose: '', targetId: '', returnTo: 'https://evil.example' });
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), { code: 'step-up-start-refused' });

  // The return path allowlist is exactly the single done path: any other '/…' shape,
  // including protocol-relative ones, is refused.
  for (const returnTo of ['/step-up-return.html', '//evil.example/auth/step-up/done', '/auth/step-up/done/extra']) {
    const refused = await stub.beginStepUp(request, { purpose: 'operate-acquire', targetId: 'remote-preprod:conn_AAAAAAAAAAAAAAAAAAAAAA:ch_AAAAAAAAAAAAAAAAAAA', returnTo });
    assert.equal(refused.status, 400, `returnTo ${returnTo} is refused`);
    assert.deepEqual(await refused.json(), { code: 'step-up-start-refused' });
  }
});

test('should record revokeStepUpAuthorizations calls with the exact binding', async () => {
  const stub = createAuthHonoStub();
  // kill / revocation / `h2a remote off` all funnel through here.
  await stub.revokeStepUpAuthorizations('site-sess-1', { kind: 'connection', value: 'conn_AAAAAAAAAAAAAAAAAAAAAA' });
  await stub.revokeStepUpAuthorizations('site-sess-1');
  assert.deepEqual(stub.revocations, [
    { siteSessionId: 'site-sess-1', binding: { kind: 'connection', value: 'conn_AAAAAAAAAAAAAAAAAAAAAA' } },
    { siteSessionId: 'site-sess-1' },
  ]);
});
