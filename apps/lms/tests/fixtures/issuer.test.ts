import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import type { JsonWebKey } from 'node:crypto';
import { test } from 'node:test';
import { createTestIssuer } from './issuer.ts';

const authTime = 1_800_000_000;

function decode(part: string) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

function verifies(token: string, jwk: JsonWebKey): boolean {
  const [header, payload, signature] = token.split('.');
  return verify(null, Buffer.from(`${header}.${payload}`), createPublicKey({ key: jwk, format: 'jwk' }),
    Buffer.from(signature, 'base64url'));
}

test('should reproduce issuer data, signing keys and tokens across instances', () => {
  const a = createTestIssuer();
  const b = createTestIssuer();
  const request = { sessionId: 'previous', nonce: 'ceremony-a' };
  const login = { sessionId: 'fresh', authTime };
  const token = a.resume(request, login);
  assert.equal(token, b.resume(request, login));
  assert.deepEqual(a.jwks(), b.jwks());

  const [header, payload] = token.split('.');
  const [key] = a.jwks().keys;
  assert.deepEqual(decode(header), { alg: 'EdDSA', kid: key.kid, typ: 'JWT' });
  assert.equal(key.d, undefined);
  assert.equal(verifies(token, key), true);
  assert.deepEqual(decode(payload), {
    iss: a.issuer, aud: 'lms-local', sub: a.owner, iat: authTime, exp: authTime + 300,
    auth_time: authTime, nonce: 'ceremony-a', acr: 'urn:sentropic:loa:passkey-fresh',
    amr: ['hwk', 'user', 'mfa'],
  });
});

test('should rotate the advertised kid and reject an invalid signature', () => {
  const issuer = createTestIssuer();
  const login = { sessionId: 'fresh', authTime };
  const request = { sessionId: 'previous', nonce: 'ceremony-a' };
  const oldToken = issuer.resume(request, login);
  const [oldKey] = issuer.jwks().keys;
  issuer.rotateKey();
  const [key] = issuer.jwks().keys;
  const token = issuer.resume(request, login);
  assert.notEqual(key.kid, oldKey.kid);
  assert.equal(decode(token.split('.')[0]).kid, key.kid);
  assert.equal(verifies(token, key), true);
  assert.equal(verifies(oldToken, oldKey), true);
  assert.equal(verifies(token, oldKey), false);
  assert.equal(verifies(oldToken, key), false);

  const [header, payload, signature] = token.split('.');
  const changed = Buffer.from(JSON.stringify({ ...decode(payload), nonce: 'changed' })).toString('base64url');
  for (const invalid of [
    `${header}.${changed}.${signature}`,
    `${payload}.${header}.${signature}`,
    token.slice(0, -4),
  ]) assert.equal(verifies(invalid, key), false);
});

test('should require a changed session and bind two continuations to their own nonce', () => {
  const issuer = createTestIssuer();
  const login = { sessionId: 'fresh', authTime };
  assert.throws(() => issuer.resume({ sessionId: 'fresh', nonce: 'ceremony-a' }, login),
    /session did not change/);

  const claims = ['ceremony-a', 'ceremony-b'].map((nonce) => {
    const token = issuer.resume({ sessionId: 'previous', nonce }, login);
    assert.equal(verifies(token, issuer.jwks().keys[0]), true);
    return decode(token.split('.')[1]);
  });
  assert.deepEqual(claims.map((claim) => [claim.nonce, claim.auth_time]), [
    ['ceremony-a', authTime], ['ceremony-b', authTime],
  ]);
});
