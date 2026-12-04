import { once } from 'node:events';
import { createServer } from 'node:http';
import type { TestContext } from 'node:test';
import { createFakeS3Fetch, FakeS3Store } from './s3.ts';

export async function startStorage(t: TestContext, store = new FakeS3Store(),
  keys = { bucket: 'pages', writerKey: 'writer', readerKey: 'reader' }) {
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers.set(name, value);
      }
      const reply = await fetchS3(endpoint + req.url, { method: req.method, headers, body: Buffer.concat(chunks) });
      const output = Object.fromEntries(reply.headers);
      if (reply.status === 404) output['content-type'] = 'application/xml';
      res.writeHead(reply.status, output).end(reply.status === 404
        ? '<Error><Code>NoSuchKey</Code></Error>' : Buffer.from(await reply.arrayBuffer()));
    } catch {
      res.writeHead(500).end();
    }
  }).listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing storage address');
  const endpoint = 'http://127.0.0.1:' + address.port;
  const fetchS3 = createFakeS3Fetch(store, { endpoint, ...keys });
  return { endpoint, store, requests: fetchS3.requests };
}
