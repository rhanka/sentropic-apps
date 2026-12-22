import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { send } from '../server/app.ts';
import { KiB, MiB, rawFixture, type StoredFile } from './fixtures/counting-store.ts';

const tag = '<script defer src="/_reader/agent.js"></script>';
const top = '<!doctype html><head><title>t</title>';
const html = (size: number, sent?: (bytes: Buffer) => Buffer): StoredFile => {
  const bytes = Buffer.alloc(size, '<p>published text</p>\n');
  bytes.write(`${top}</head><body>`);
  return { path: 'index.html', mimeType: 'text/html', bytes, sent: sent?.(bytes) };
};
const sha256 = (...parts: Uint8Array[]) => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest('hex');
};
const tagged = (bytes: Buffer) => sha256(bytes.subarray(0, top.length), Buffer.from(tag), bytes.subarray(top.length));
const settle = async (turns = 20) => { for (let i = 0; i < turns; i++) await new Promise(setImmediate); };

/** Reads an answer as a browser does and keeps only its size, its digest and how it ended. */
async function read(response: Response, onChunk?: (bytes: number) => void) {
  const hash = createHash('sha256');
  let length = 0;
  let complete = true;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      hash.update(chunk);
      length += chunk.byteLength;
      onChunk?.(chunk.byteLength);
    }
  } catch { complete = false; }
  return { length, complete, digest: hash.digest('hex') };
}

test('memory and work of one event-loop turn stay bounded and equal for 1, 8 and 32 MiB', async (t) => {
  const rows = [];
  for (const size of [1, 8, 32]) {
    const file = html(size * MiB);
    const f = rawFixture([file]);
    let accepted = 0;
    let held = 0;
    f.hooks.onTake = () => { held = Math.max(held, f.counts.taken - accepted); };
    const received = await read(await f.get('/index.html'), (bytes) => { accepted += bytes; });
    assert.deepEqual([received.complete, received.digest], [true, tagged(file.bytes)]);
    rows.push({ size, heldKiB: held / KiB, turnKiB: f.counts.maxTurn / KiB, wholeReads: f.wholeReads() });
    assert.equal(f.counts.open, 0);
  }
  t.diagnostic(JSON.stringify(rows));
  for (const row of rows) {
    assert.ok(row.heldKiB <= 512 && row.turnKiB <= 128 && row.wholeReads === 0, JSON.stringify(rows));
    assert.deepEqual({ ...row, size: 1 }, rows[0]);
  }
});

test('the second opening of a release sends the same bytes', async () => {
  const file = html(MiB);
  const f = rawFixture([file]);
  for (let i = 0; i < 2; i++) assert.equal((await read(await f.get('/index.html'))).digest, tagged(file.bytes));
  assert.equal(f.wholeReads(), 0);
});

test('a reader who stops reading stops S3, and one who leaves closes it', async () => {
  const f = rawFixture([html(8 * MiB)]);
  const paused = await f.get('/index.html');
  await settle();
  assert.ok(f.counts.taken <= 512 * KiB, `${f.counts.taken} bytes taken for a reader who reads nothing`);
  await paused.body!.cancel();
  assert.equal(f.counts.open, 0, 'left before the first byte');
  for (let i = 0; i < 60; i++) {
    const reader = (await f.get('/index.html')).body!.getReader();
    if (i % 2) await reader.read();
    await reader.cancel();
  }
  await settle();
  assert.deepEqual([f.counts.opened, f.counts.open], [61, 0]);
});

test('a damaged object never gives a complete answer', async () => {
  const damages = {
    digest: (bytes: Buffer) => { const copy = Buffer.from(bytes); copy[copy.length - 1] ^= 1; return copy; },
    short: (bytes: Buffer) => bytes.subarray(0, bytes.length - 1),
    long: (bytes: Buffer) => Buffer.concat([bytes, Buffer.from('x')]),
  };
  for (const [name, damage] of Object.entries(damages)) {
    const file = html(MiB, damage);
    const f = rawFixture([file]);
    const response = await f.get('/index.html');
    assert.equal(response.status, 200, name);
    const received = await read(response);
    assert.equal(received.complete, false, name);
    assert.ok(received.length < file.bytes.length, `${name}: ${received.length} bytes sent`);
    assert.equal(f.counts.open, 0, name);
  }
});

test('a right withdrawn while S3 opens answers 404 and closes S3 unread', async () => {
  const f = rawFixture([html(MiB)]);
  f.hooks.onOpen = f.withdraw;
  assert.equal((await f.get('/index.html')).status, 404);
  assert.deepEqual([f.counts.opened, f.counts.open], [1, 0]);
  assert.ok(f.counts.taken <= 64 * KiB, `${f.counts.taken} bytes taken after a refusal`);
});

test('a right withdrawn during a download cuts it at the next check', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const f = rawFixture([html(8 * MiB)]);
  let sent = 0;
  const received = await read(await f.get('/index.html'), (bytes) => {
    sent += bytes;
    if (sent === bytes) f.withdraw();
    // The clock reaches the next check once a mebibyte has left.
    if (sent >= MiB && sent - bytes < MiB) t.mock.timers.tick(30_000);
  });
  assert.equal(received.complete, false);
  assert.ok(received.length >= MiB && received.length <= MiB + 256 * KiB, `${received.length} bytes sent`);
  assert.equal(f.counts.open, 0);
});

test('an S3 failure answers 503, a missing object 404, and neither leaves a body open', async () => {
  const file = html(MiB);
  const f = rawFixture([file]);
  f.hooks.fail = Object.assign(new Error('storage detail'), { name: 'TimeoutError' });
  const failed = await f.get('/index.html');
  assert.deepEqual([failed.status, await failed.json()], [503, { code: 'storage_unavailable' }]);
  f.hooks.fail = Object.assign(new Error('missing'), { name: 'NoSuchKey' });
  assert.equal((await f.get('/index.html')).status, 404);
  assert.equal((await f.get('/absent.html')).status, 404);
  assert.equal(f.counts.open, 0);
});

test('HEAD reads no byte and keeps the headers of the page', async () => {
  const f = rawFixture([html(MiB)]);
  const head = await f.get('/index.html', { method: 'HEAD' });
  const page = await f.get('/index.html');
  assert.deepEqual([head.status, [...head.headers]], [200, [...page.headers]]);
  assert.equal(head.headers.get('content-length'), null);
  await page.body!.cancel();
  assert.equal(f.counts.open, 0);
  assert.ok(f.counts.taken <= 128 * KiB, `${f.counts.taken} bytes taken for two answers without a read`);
});

test('a range of a page goes to S3 as a range and carries no tag', async () => {
  const file = html(8 * MiB);
  const f = rawFixture([file]);
  const response = await f.get('/index.html', { range: 'bytes=100-300' });
  assert.deepEqual([response.status, response.headers.get('content-range')], [206, `bytes 100-300/${8 * MiB}`]);
  assert.equal((await read(response)).digest, sha256(file.bytes.subarray(100, 301)));
  assert.deepEqual([f.counts.ranges, f.counts.taken], [['bytes=100-300'], 201]);
});

test('a file that is not a page keeps its bytes and its length', async () => {
  const f = rawFixture([{ path: 'data.json', mimeType: 'application/json', bytes: Buffer.alloc(2 * MiB, '[]') }]);
  const response = await f.get('/data.json');
  assert.equal(response.headers.get('content-length'), String(2 * MiB));
  assert.equal((await read(response)).digest, sha256(Buffer.alloc(2 * MiB, '[]')));
  assert.equal(f.wholeReads(), 0);
});

/** The same reader behind a real HTTP server and the server's own `send`. */
async function listen(t: TestContext, f: ReturnType<typeof rawFixture>, idleMs?: number) {
  const failures: string[] = [];
  let left = 0;
  const server = createServer((req, res) => {
    res.once('close', () => { if (!res.writableFinished) left += 1; });
    f.route(req, req.url!).then((response) => send(req, res, response, idleMs))
      .catch((error) => { failures.push(String(error)); res.destroy(); });
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const { port } = server.address() as AddressInfo;
  const call = () => {
    const req = request({ port, path: '/index.html', agent: false, headers: { cookie: f.cookie, 'sec-fetch-dest': 'iframe' } });
    req.on('error', () => undefined).end();
    return req;
  };
  const open = async () => {
    const [res] = await once(call(), 'response') as [IncomingMessage];
    return res.on('error', () => undefined);
  };
  return { call, open, failures, left: () => left };
}

async function until(done: () => boolean, what: string) {
  for (let i = 0; i < 1000 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(done(), what);
}

test('a reader over HTTP gets the whole page; one who stops or leaves stops or closes S3', async (t) => {
  const file = html(32 * MiB);
  const f = rawFixture([file]);
  const server = await listen(t, f);
  const hash = createHash('sha256');
  for await (const chunk of await server.open()) hash.update(chunk);
  assert.equal(hash.digest('hex'), tagged(file.bytes));

  const before = f.counts.taken;
  const paused = await server.open();
  let last = -1;
  let same = 0;
  // Nobody reads: the socket buffers of the system fill, then S3 is no longer read.
  await until(() => {
    same = f.counts.taken === last ? same + 1 : 0;
    last = f.counts.taken;
    return same === 40;
  }, 'S3 is still read for a reader who reads nothing');
  assert.ok(last - before < 24 * MiB, `${last - before} bytes taken for a reader who reads nothing`);
  assert.equal(f.counts.open, 1);
  paused.destroy();
  await until(() => f.counts.open === 0, 'S3 stays open after the reader left');

  for (let i = 0; i < 60; i++) {
    const aborted = await server.open();
    if (i % 2) await once(aborted, 'readable');
    aborted.destroy();
  }
  await until(() => server.left() === 61 && f.counts.open === 0, `${f.counts.open} S3 bodies open after 60 aborted downloads`);
  assert.deepEqual(server.failures, []);
});

test('a reader who leaves while S3 opens closes it unread', async (t) => {
  const f = rawFixture([html(MiB)]);
  const server = await listen(t, f);
  let release!: () => void;
  f.hooks.gate = new Promise((resolve) => { release = resolve; });
  const req = server.call();
  await until(() => f.counts.ranges.length === 1, 'S3 was not asked');
  req.destroy();
  await until(() => server.left() === 1, 'the server did not see the reader leave');
  release();
  await until(() => f.counts.opened === 1 && f.counts.open === 0, 'S3 stays open for a reader who left');
  assert.deepEqual([f.counts.taken, server.failures], [0, []]);
});

test('a damaged file and a silent S3 cut the connection', async (t) => {
  const damaged = rawFixture([html(MiB, (bytes) => bytes.subarray(0, bytes.length - 1))]);
  const server = await listen(t, damaged);
  const res = await server.open();
  res.resume();
  await once(res, 'close');
  assert.equal(res.complete, false);
  assert.equal(server.failures.length, 1);
  assert.doesNotMatch(server.failures[0], /https?:|index\.html|viewer|[0-9a-f]{8}-/);

  const silent = rawFixture([html(MiB)]);
  silent.hooks.stall = true;
  const stalled = (await listen(t, silent, 50)).call();
  await once(stalled, 'close');
  await until(() => silent.counts.open === 0, 'a silent S3 body stays open');
});
