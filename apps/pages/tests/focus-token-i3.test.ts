import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  documentTokenMetaName,
  documentTokenPattern,
  focusIdentityEnabled,
  isTokenMintNavigation,
  loadDocumentTokenSecret,
  mintDocumentToken,
  spliceUnit,
  verifyDocumentToken,
} from '../server/focus-token.ts';

// I3 T2/T11 server identity units (DESIGN §4.1): HMAC mint/verify over the
// length-prefixed canonical tuple, mint predicate over Fetch Metadata,
// splice-unit form, and the conditional startup secret requirement.
const secret = Buffer.alloc(32, 1);
const tuple = {
  artifactId: 'b0000000-0000-4000-8000-000000000001',
  releaseId: 'b0000000-0000-4000-8000-000000000002',
  storedPath: 'index.html',
  bytesDigest: createHash('sha256').update('stored bytes').digest(),
};

test('minted tokens match the closed v1 format and verify against the tuple', () => {
  const token = mintDocumentToken(secret, tuple);
  assert.match(token, documentTokenPattern);
  assert.equal(verifyDocumentToken(secret, tuple, token), true);
});

test('any tuple component mismatch fails verification', () => {
  const token = mintDocumentToken(secret, tuple);
  for (const change of [
    { ...tuple, artifactId: 'b0000000-0000-4000-8000-000000000009' },
    { ...tuple, releaseId: 'b0000000-0000-4000-8000-000000000009' },
    { ...tuple, storedPath: 'other.html' },
    { ...tuple, bytesDigest: createHash('sha256').update('other bytes').digest() },
  ]) assert.equal(verifyDocumentToken(secret, change, token), false);
  assert.equal(verifyDocumentToken(Buffer.alloc(32, 2), tuple, token), false);
  assert.equal(verifyDocumentToken(secret, tuple, 'v1.short'), false);
  assert.equal(verifyDocumentToken(secret, tuple, documentTokenMetaName), false);
});

test('length-prefixing stops re-segmentation of the same byte string', () => {
  const a = { artifactId: 'ab', releaseId: 'c', storedPath: 'p', bytesDigest: tuple.bytesDigest };
  const b = { artifactId: 'a', releaseId: 'bc', storedPath: 'p', bytesDigest: tuple.bytesDigest };
  assert.notEqual(mintDocumentToken(secret, a), mintDocumentToken(secret, b));
});

test('the mint predicate admits shell-assigned navigations only', () => {
  const nav = { method: 'GET', secFetchMode: 'navigate', secFetchDest: 'iframe' };
  assert.equal(isTokenMintNavigation({ ...nav, secFetchSite: 'same-site' }), true);
  // XR-N: a nested navigation through a cross-site redirect keeps cross-site.
  assert.equal(isTokenMintNavigation({ ...nav, secFetchSite: 'cross-site' }), true);
  assert.equal(isTokenMintNavigation({ ...nav, secFetchSite: 'same-origin' }), false);
  assert.equal(isTokenMintNavigation({ ...nav, secFetchSite: 'none' }), false);
  assert.equal(isTokenMintNavigation({ method: 'GET', secFetchMode: 'cors', secFetchDest: 'empty', secFetchSite: 'same-origin' }), false);
  assert.equal(isTokenMintNavigation({ ...nav, method: 'HEAD' }), false);
  assert.equal(isTokenMintNavigation({ ...nav, secFetchSite: undefined }), false);
});

test('the splice unit is the meta immediately before the SRC tag, or the tag alone', () => {
  const tag = '<script defer src="/_reader/agent.js"></script>';
  assert.equal(spliceUnit(undefined, tag), tag);
  const token = mintDocumentToken(secret, tuple);
  assert.equal(spliceUnit(token, tag), `<meta name="${documentTokenMetaName}" content="${token}">${tag}`);
});

test('the secret requirement is conditional on the feature being active', () => {
  assert.equal(focusIdentityEnabled({ PAGES_FOCUS_IDENTITY: 'on' }), true);
  assert.equal(focusIdentityEnabled({}), false);
  assert.equal(focusIdentityEnabled({ PAGES_FOCUS_IDENTITY: 'off' }), false);
  // Dormant by default: no secret, no startup failure (preprod/prod pods stay up).
  assert.equal(loadDocumentTokenSecret({}), undefined);
  assert.equal(loadDocumentTokenSecret({ PAGES_FOCUS_IDENTITY: 'off' }), undefined);
  // Active without a secret (or with a short one) fails startup.
  assert.throws(() => loadDocumentTokenSecret({ PAGES_FOCUS_IDENTITY: 'on' }), /PAGES_DOCUMENT_TOKEN_SECRET/);
  assert.throws(() => loadDocumentTokenSecret({ PAGES_FOCUS_IDENTITY: 'on', PAGES_DOCUMENT_TOKEN_SECRET: 'short' }), /must encode 32 bytes/);
  const value = Buffer.alloc(32, 7).toString('base64url');
  assert.deepEqual(loadDocumentTokenSecret({ PAGES_FOCUS_IDENTITY: 'on', PAGES_DOCUMENT_TOKEN_SECRET: value }), Buffer.alloc(32, 7));
  assert.deepEqual(loadDocumentTokenSecret({ PAGES_FOCUS_IDENTITY: 'on', PAGES_DOCUMENT_TOKEN_SECRET: Buffer.alloc(32, 7).toString('hex') }), Buffer.alloc(32, 7));
});
