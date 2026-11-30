import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:https';
import type { Duplex } from 'node:stream';
import type { TestContext } from 'node:test';
import selfsigned from 'selfsigned';
import { createPagesServer } from '../../../server/app.ts';
import { startFakeIdp } from './oidc.ts';
import { createFakeS3Fetch, FakeS3Store } from './s3.ts';
import { client, rawBase, signIn, site } from './server-http.ts';

export async function startBrowserServer(t: TestContext) {
  const idp = await startFakeIdp(t, site);
  const storage = new FakeS3Store();
  const s3Fetch = createFakeS3Fetch(storage, {
    endpoint: 'https://s3.example.test', bucket: 'pages', writerKey: 'writer', readerKey: 'reader',
  });
  const pages = createPagesServer({ s3Fetch, env: {
    PUBLIC_URL: site, PAGES_RAW_BASE: rawBase, OIDC_ISSUER: idp.issuer,
    S3_ENDPOINT: 'https://s3.example.test', S3_REGION: 'test', S3_BUCKET: 'pages', S3_PREFIX: 'preprod',
    S3_WRITER_ACCESS_KEY: 'writer', S3_READER_ACCESS_KEY: 'reader',
    S3_WRITER_SECRET_KEY: 'writer-signing-test-value', S3_READER_SECRET_KEY: 'reader-signing-test-value',
    SESSION_ENCRYPTION_KEY: '01'.repeat(32), READER_TICKET_HMAC_KEY: '02'.repeat(32),
    ADMIN_EMAILS: 'admin@example.test', PAGES_MAX_PAGES_PER_USER: '3', PAGES_UPLOAD_ATTEMPTS_PER_HOUR: '4',
  } });

  const cert = await selfsigned.generate([{ name: 'commonName', value: new URL(site).hostname }], { keySize: 2048 });
  // Keep HTTPS and the exact production-style Host values in the browser. The TLS
  // listener hands off directly to the same request handler as the HTTP listener.
  const tls = createServer({ key: cert.private, cert: cert.cert }, (req, res) => {
    pages.emit('request', req, res);
  });
  const sockets = new Set<Duplex>();
  tls.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  for (const server of [pages, tls]) {
    t.after(() => new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
      if (server === tls) for (const socket of sockets) socket.destroy();
    }));
  }
  t.signal.throwIfAborted();
  await Promise.all([pages, tls].map(async (server) => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }));
  const httpAddress = pages.address();
  const tlsAddress = tls.address();
  assert.ok(httpAddress && typeof httpAddress !== 'string');
  assert.ok(tlsAddress && typeof tlsAddress !== 'string');
  const call = client(httpAddress.port);
  return {
    call, idp, s3Fetch, tlsPort: tlsAddress.port,
    signInPublisher: () => signIn(call, (url) => idp.authorize(url, {
      claims: { sub: 'publisher-01', email: 'publisher@example.test', name: 'Camille' },
    })),
  };
}
