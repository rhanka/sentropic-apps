import { createHash } from 'node:crypto';

const AUTHORIZE_ENDPOINT = 'https://auth.sent-tech.ca/api/v1/auth/oauth/authorize';

export function isValidCodeVerifier(verifier: string): boolean {
  return verifier.length >= 43 && verifier.length <= 128 && !/[^A-Za-z0-9._~-]/u.test(verifier);
}

export function s256Challenge(verifier: string): string {
  if (!isValidCodeVerifier(verifier)) {
    throw new TypeError('PKCE verifier must contain 43 to 128 RFC 7636 unreserved characters');
  }
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

export function buildAuthorizeUrl({ port, verifier, state, nonce }: {
  port: number;
  verifier: string;
  state: string;
  nonce: string;
}): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError('Loopback port must be an integer from 1 to 65535');
  }

  const params = new URLSearchParams({
    client_id: 'lms-local',
    response_type: 'code',
    redirect_uri: `http://127.0.0.1:${port}/cb`,
    scope: 'openid',
    code_challenge: s256Challenge(verifier),
    code_challenge_method: 'S256',
    state,
    nonce,
    prompt: 'login',
  });
  return `${AUTHORIZE_ENDPOINT}?${params}`;
}
