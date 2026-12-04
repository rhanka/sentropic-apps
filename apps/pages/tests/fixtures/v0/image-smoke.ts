import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { startFakeIdp } from './oidc.ts';
import { userKeyFor } from '../../../server/adapters/s3.ts';
import { seedV0Page } from './page.ts';
import { createFakeS3Fetch, FakeS3Store } from './s3.ts';
import { client, readPublishedPage, signIn, site, testHtml } from './server-http.ts';

test('the default Pages image serves health, storage readiness and existing v0 pages', async (t) => {
  const idp = await startFakeIdp(t, site, 18081);
  const endpoint = 'http://127.0.0.1:18082';
  const data = new FakeS3Store();
  const pageId = '11111111-1111-4111-8111-111111111111';
  const edition = '22222222-2222-4222-8222-222222222222';
  const ownerSub = 'account-42';
  const file = { path: 'index.html', mime: 'text/html', size: Buffer.byteLength(testHtml), bytes: Buffer.from(testHtml) };
  await seedV0Page(data, 'preprod', { id: pageId, releaseId: edition, ownerIss: idp.issuer, ownerSub,
    title: 'Fixture', createdAt: '2026-12-03T00:00:00Z', ownerEmail: 'admin@example.test', ownerName: 'Owner',
    files: [{ path: file.path, mime: file.mime, size: file.size }],
  }, [file]);
  await data.put('preprod/pages/' + pageId + '/consents/' + edition + '/' + userKeyFor(idp.issuer, ownerSub) + '.json',
    { contentType: 'application/json', bytes: Buffer.from('{}') });
  const s3 = createFakeS3Fetch(data, { endpoint, bucket: 'pages', writerKey: 'writer', readerKey: 'reader' });
  const storage = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(name, value);
      }
      const reply = await s3(endpoint + req.url, { method: req.method, headers, body: Buffer.concat(chunks) });
      res.writeHead(reply.status, Object.fromEntries(reply.headers)).end(Buffer.from(await reply.arrayBuffer()));
    } catch {
      res.writeHead(500).end();
    }
  });
  storage.listen(18082, '127.0.0.1');
  await once(storage, 'listening');
  t.after(() => new Promise<void>((resolve, reject) => {
    storage.close((error) => error ? reject(error) : resolve());
    storage.closeAllConnections();
  }));

  const call = client(8080);
  let health;
  for (let attempt = 0; attempt < 40; attempt++) {
    health = await call('/healthz').catch(() => undefined);
    if (health?.status === 200) break;
    await setTimeout(250);
  }
  assert.equal(health?.status, 200, 'The application did not listen on 8080');
  assert.equal((await call('/readyz')).status, 200);
  assert.equal((await call('/favicon.ico')).headers['content-type'], 'image/x-icon');
  assert.deepEqual(s3.requests, [{ op: 'LIST', key: 'preprod/pages/.readiness/', accessKey: 'writer' }]);
  const session = await signIn(call, idp.authorize);
  const { artifactId, releaseId } = await readPublishedPage(call, session, pageId, { documentStatus: 403 });
  assert.deepEqual(s3.requests.filter(({ accessKey }) => accessKey === 'reader'), [
    { op: 'GET', key: `preprod/pages/${artifactId}/releases/${releaseId}/files/index.html`, accessKey: 'reader' },
  ]);
});
