import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const REQUEST_CAP = 8 * 1024;
const CONNECTION_INTERVAL = 2_000;
const LIFETIME = 300_000;
type Refusal = 'state_mismatch' | 'issuer_mismatch' | 'oauth_error' | 'invalid_code';
export async function listenForCallback(state: string, issuer: string,
  auditRefusal: (reason: Refusal) => void | Promise<void>) {
  const expectedState = Buffer.from(state);
  const deadline = performance.now() + LIFETIME;
  let nextConnection = -Infinity;
  let consumed = false;
  let code: string | undefined;
  const server = createServer({ maxHeaderSize: REQUEST_CAP }, async (request, response) => {
    response.setHeader('Connection', 'close');
    response.setHeader('Cache-Control', 'no-store');
    const reply = (status: number) => { response.writeHead(status).end(); };
    if (consumed || performance.now() >= deadline) return reply(410);
    // Only one bodyless request is allowed per connection. Include framing bytes in the cap.
    if (request.socket.bytesRead > REQUEST_CAP) return reply(431);
    if (request.method !== 'GET' || request.headers['transfer-encoding'] !== undefined ||
        (request.headers['content-length'] ?? '0') !== '0') return reply(400);
    const target = /^\/cb(?:\?([^#]*))?$/u.exec(request.url ?? '');
    if (!target) return reply(404);
    const params = new URLSearchParams(target[1]);
    const states = params.getAll('state');
    const actual = Buffer.from(states[0] ?? '');
    let refusal: Refusal;
    if (states.length !== 1 || actual.length !== expectedState.length || !timingSafeEqual(actual, expectedState)) {
      refusal = 'state_mismatch';
    } else {
      consumed = true;
      server.close();
      response.once('close', () => server.closeAllConnections());
      const issuers = params.getAll('iss');
      const codes = params.getAll('code');
      if (issuers.length !== 1 || issuers[0] !== issuer) refusal = 'issuer_mismatch';
      else if (params.has('error')) refusal = 'oauth_error';
      else if (codes.length !== 1 || !codes[0]) refusal = 'invalid_code';
      else {
        code = codes[0];
        return reply(200);
      }
    }
    try {
      await auditRefusal(refusal);
      return reply(403);
    } catch {
      return reply(503);
    }
  });
  server.maxRequestsPerSocket = 1;
  server.setTimeout(CONNECTION_INTERVAL, socket => socket.destroy());
  server.on('connection', socket => {
    const now = performance.now();
    if (now < nextConnection || now >= deadline) socket.destroy();
    else nextConnection = now + CONNECTION_INTERVAL;
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const close = () => {
    if (server.listening) server.close();
    server.closeAllConnections();
  };
  const timer = setTimeout(close, Math.max(0, deadline - performance.now()));
  const result = once(server, 'close').then(() => {
    clearTimeout(timer);
    return code;
  });
  return { port: (server.address() as AddressInfo).port, result, close };
}
