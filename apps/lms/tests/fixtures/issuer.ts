import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';

type Continuation = { sessionId: string; nonce: string };
type Login = { sessionId: string; authTime: number };

function signingKey(kid: string) {
  // These public, test-only seeds make both the keys and signed tokens repeatable.
  const seed = createHash('sha256').update(`lms.test.issuer/${kid}`).digest();
  const prefix = Buffer.from('302e020100300506032b657004220420', 'hex'); // PKCS#8 Ed25519 seed
  const privateKey = createPrivateKey({ key: Buffer.concat([prefix, seed]), format: 'der', type: 'pkcs8' });
  return {
    privateKey,
    jwk: { ...createPublicKey(privateKey).export({ format: 'jwk' }), kid, alg: 'EdDSA', use: 'sig' },
  };
}

function encode(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

export function createTestIssuer() {
  const issuer = 'https://lms-issuer.test';
  const owner = 'fixture-owner';
  let key = signingKey('test-1');
  let keyNumber = 1;

  return {
    issuer,
    owner,
    jwks: () => ({ keys: [{ ...key.jwk }] }),
    rotateKey() {
      key = signingKey(`test-${++keyNumber}`);
    },
    resume(request: Continuation, login: Login): string {
      if (request.sessionId === login.sessionId) throw new Error('forced resume: session did not change');
      const header = encode({ alg: key.jwk.alg, kid: key.jwk.kid, typ: 'JWT' });
      const claims = encode({
        iss: issuer, aud: 'lms-local', sub: owner, iat: login.authTime, exp: login.authTime + 300,
        auth_time: login.authTime, nonce: request.nonce, acr: 'urn:sentropic:loa:passkey-fresh',
        amr: ['hwk', 'user', 'mfa'],
      });
      const input = `${header}.${claims}`;
      const signature = sign(null, Buffer.from(input), key.privateKey).toString('base64url');
      return `${input}.${signature}`;
    },
  };
}
