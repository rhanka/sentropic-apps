import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPagesLifecycle, parsePagesConfig } from '../server/handler.ts';
const env = { PUBLIC_URL: 'https://preprod.pages.sent-tech.ca', PAGES_RAW_BASE: 'preprod.pages.sent-tech.ca',
  OIDC_ISSUER: 'https://issuer.example.test' };
test('explicit config accepts a valid tier environment', () => {
  assert.deepEqual(parsePagesConfig(env), { origin: env.PUBLIC_URL, host: env.PAGES_RAW_BASE,
    rawBase: env.PAGES_RAW_BASE, oidcIssuer: env.OIDC_ISSUER });
});
test('explicit config refuses unknown tier, raw mismatch and OIDC drift', () => {
  assert.throws(() => parsePagesConfig({ ...env, PUBLIC_URL: 'https://other.example.test' }), /Invalid Pages tier origins/);
  assert.throws(() => parsePagesConfig({ ...env, PAGES_RAW_BASE: 'other.example.test' }), /Invalid Pages tier origins/);
  assert.throws(() => parsePagesConfig({ ...env, OIDC_CLIENT_ID: 'other' }), /Invalid Pages OIDC configuration/);
  assert.throws(() => parsePagesConfig({ ...env, SESSION_TTL_HOURS: '24' }), /Invalid Pages OIDC configuration/);
});
test('lifecycle close runs each adapter step exactly once', async () => {
  const calls: string[] = [];
  const lifecycle = createPagesLifecycle([
    async () => { calls.push('comments'); }, () => { calls.push('sessions'); }, async () => { calls.push('artifacts'); }]);
  await lifecycle.close();
  await lifecycle.close();
  assert.deepEqual(calls, ['comments', 'sessions', 'artifacts']);
});
