// FOCUS-CSP-PAGES I3: per-response document token (§4.1) — mint/verify, the
// mint predicate, the splice unit, and the conditional startup secret.
// Called by the router only when PAGES_FOCUS_IDENTITY=on; dormant otherwise.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const documentTokenMetaName = 'sentropic-reader-document';
export const documentTokenPattern = /^v1\.[A-Za-z0-9_-]{43}$/;
// Activation-generation component of the tuple. I3 holds it constant: the
// release id already changes on every activation change, and secret rotation
// (a new HMAC key) invalidates every outstanding token on its own. A
// persistent per-release epoch counter lands as prep (I3a refinement).
export const documentTokenGeneration = '1';

export type DocumentTokenTuple = {
  artifactId: string; releaseId: string; storedPath: string; bytesDigest: Uint8Array;
};

const canonical = (tuple: DocumentTokenTuple): Buffer => {
  const digest = Buffer.from(tuple.bytesDigest);
  if (digest.length !== 32) throw new Error('document token requires a 32-byte stored-bytes digest');
  const parts: Buffer[] = [];
  for (const part of [Buffer.from(tuple.artifactId, 'utf8'), Buffer.from(tuple.releaseId, 'utf8'),
    Buffer.from(tuple.storedPath, 'utf8'), digest, Buffer.from(documentTokenGeneration, 'utf8')]) {
    parts.push(Buffer.from(`${part.length}:`, 'ascii'), part);
  }
  return Buffer.concat(parts);
};

/** HMAC-SHA256 over the length-prefixed tuple, returned as `v1.` + base64url. */
export function mintDocumentToken(secret: Uint8Array, tuple: DocumentTokenTuple): string {
  return 'v1.' + createHmac('sha256', secret).update(canonical(tuple)).digest('base64url');
}

/** Constant-time recomputation check; malformed values verify false. */
export function verifyDocumentToken(secret: Uint8Array, tuple: DocumentTokenTuple, token: string): boolean {
  if (typeof token !== 'string' || !documentTokenPattern.test(token)) return false;
  const expected = Buffer.from(mintDocumentToken(secret, tuple), 'utf8');
  const presented = Buffer.from(token, 'utf8');
  return expected.length === presented.length && timingSafeEqual(expected, presented);
}

/**
 * Mint eligibility (§4.1): only a `GET` browser-stamped navigation into the
 * artifact iframe from outside the artifact origin. `Sec-Fetch-Site` names the
 * original initiator, so a shell assignment followed by a server redirect
 * keeps its outside value (XR-N document: micro-task heuristic not applied).
 */
export function isTokenMintNavigation(input: { method?: string; secFetchMode?: string; secFetchDest?: string; secFetchSite?: string }): boolean {
  return input.method === 'GET' && input.secFetchMode === 'navigate' && input.secFetchDest === 'iframe' &&
    (input.secFetchSite === 'same-site' || input.secFetchSite === 'cross-site');
}

export const documentTokenMeta = (token: string): string =>
  `<meta name="${documentTokenMetaName}" content="${token}">`;

/** The splice unit: token meta immediately before the agent tag, or the tag alone. */
export function spliceUnit(token: string | undefined, agentTag: string): string {
  return token === undefined ? agentTag : documentTokenMeta(token) + agentTag;
}

/** The identity feature is active only on the explicit opt-in. */
export function focusIdentityEnabled(env: Record<string, string | undefined>): boolean {
  return env.PAGES_FOCUS_IDENTITY === 'on';
}

const decodeSecret = (value: string): Buffer => {
  const decoded = /^[0-9a-f]{64}$/i.test(value) ? Buffer.from(value, 'hex')
    : /^[A-Za-z0-9_-]{43}$/.test(value) || /^[A-Za-z0-9+/]{43}=$/.test(value) ? Buffer.from(value, 'base64')
    : Buffer.alloc(0);
  return decoded.length === 32 ? decoded : Buffer.alloc(0);
};

/**
 * Startup secret, conditional on the feature: dormant by default so live
 * preprod/prod pods stay up, and a hard startup failure when active without
 * (or with a short) secret — never a silent token-less serving.
 */
export function loadDocumentTokenSecret(env: Record<string, string | undefined>): Buffer | undefined {
  if (!focusIdentityEnabled(env)) return undefined;
  const secret = decodeSecret(env.PAGES_DOCUMENT_TOKEN_SECRET ?? '');
  if (secret.length !== 32) {
    throw new Error('PAGES_DOCUMENT_TOKEN_SECRET must encode 32 bytes (64 hex or 43-char base64url) when PAGES_FOCUS_IDENTITY=on');
  }
  return secret;
}

/** SHA-256 of stored bytes as the raw 32-byte tuple component. */
export const bytesDigestOf = (bytes: Uint8Array): Buffer => createHash('sha256').update(bytes).digest();
