import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildAuthorizeUrl, isValidCodeVerifier, s256Challenge } from '../src/oidc/authorize-url.ts';

const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const input = { verifier, port: 49152, state: 'a b+c&d=e%f', nonce: 'nø/?:#~' };

test('should derive the RFC 7636 Appendix B S256 challenge', () => {
  assert.equal(s256Challenge(verifier), challenge);
});

test('should accept verifiers of 43 and 128 unreserved characters', () => {
  for (const length of [43, 128]) {
    const value = 'Az09-._~' + 'a'.repeat(length - 8);
    assert.equal(isValidCodeVerifier(value), true);
    assert.match(s256Challenge(value), /^[A-Za-z0-9_-]{43}$/u);
  }
});

test('should reject verifiers of 42 and 129 characters', () => {
  for (const length of [42, 129]) {
    const value = 'a'.repeat(length);
    assert.equal(isValidCodeVerifier(value), false);
    assert.throws(() => s256Challenge(value), TypeError);
  }
});

test('should reject reserved characters, padding, whitespace, and non-ASCII characters', () => {
  for (const invalid of ['+', '/', '=', '%', ' ', '\t', '\n', '\r', 'é']) {
    const value = 'a'.repeat(42) + invalid;
    assert.equal(isValidCodeVerifier(value), false, JSON.stringify(invalid));
    assert.throws(() => s256Challenge(value), TypeError);
  }
  assert.throws(() => buildAuthorizeUrl({ ...input, verifier: 'a'.repeat(42) }), TypeError);
});

test('should encode the authorize parameters in the order specified by the design', () => {
  assert.equal(buildAuthorizeUrl(input),
    'https://auth.sent-tech.ca/api/v1/auth/oauth/authorize?client_id=lms-local&response_type=code' +
    '&redirect_uri=http%3A%2F%2F127.0.0.1%3A49152%2Fcb&scope=openid' +
    '&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256' +
    '&state=a+b%2Bc%26d%3De%25f&nonce=n%C3%B8%2F%3F%3A%23%7E&prompt=login');
});

test('should accept the first and last usable loopback port numbers', () => {
  for (const port of [1, 65535]) {
    const url = new URL(buildAuthorizeUrl({ ...input, port }));
    assert.equal(url.searchParams.get('redirect_uri'), `http://127.0.0.1:${port}/cb`);
  }
});

test('should reject port numbers outside the integer range 1 through 65535', () => {
  for (const port of [-1, 0, 65536, 1.5, NaN, Infinity]) {
    assert.throws(() => buildAuthorizeUrl({ ...input, port }), RangeError);
  }
});
