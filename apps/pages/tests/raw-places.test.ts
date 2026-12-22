// A download holds a place while its S3 body is open. These tests follow the places.
import assert from 'node:assert/strict';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { html, KiB, manyFiles, MiB, rawFixture, type StoredFile } from './fixtures/counting-store.ts';

const data = (path: string, size: number): StoredFile => ({ path, mimeType: 'application/json', bytes: Buffer.alloc(size, '[]') });
const small = data('small.json', 4 * KiB);
const settle = async (turns = 50) => { for (let i = 0; i < turns; i++) await new Promise(setImmediate); };
/** Says whether an answer has come yet. */
function watch(answer: Promise<Response>) {
  const seen: { status?: number } = {};
  void answer.then(({ status }) => { seen.status = status; });
  return seen;
}

test('a page of 120 files opened twice at once gets every file', async (t) => {
  const files = manyFiles();
  const f = rawFixture(files, { commentsEnabled: false });
  const answers = await Promise.all([...files, ...files].map(async ({ path, bytes }) => {
    const response = await f.get(`/${path}`);
    return { status: response.status, whole: bytes.equals(Buffer.from(await response.arrayBuffer())) };
  }));
  t.diagnostic(`${answers.filter(({ status }) => status === 503).length} of 240 files refused with 503, ${f.counts.peak} S3 bodies open at most`);
  assert.ok(answers.every(({ status, whole }) => status === 200 && whole));
  assert.ok(f.counts.peak <= 40);
  assert.equal(f.counts.open, 0);
});

test('a file of at most 256 KiB frees its place before it is sent, a longer one holds it', async () => {
  const f = rawFixture([data('limit.json', 256 * KiB), data('over.json', 256 * KiB + 1)]);
  const unread = await Promise.all(Array.from({ length: 100 }, () => f.get('/limit.json')));
  assert.ok(unread.every(({ status }) => status === 200));
  assert.deepEqual([f.counts.opened, f.counts.open], [100, 0]);
  const over = await f.get('/over.json');
  assert.equal(f.counts.open, 1);
  await over.body!.cancel();
  assert.equal(f.counts.open, 0);
});

test('40 stalled large downloads: a small file waits, then 503; it is served as soon as one of them leaves', async () => {
  const f = rawFixture([html(MiB), small], { downloads: { waitMs: 200 } });
  const held = await Promise.all(Array.from({ length: 40 }, () => f.get('/index.html')));
  assert.ok(held.every(({ status }) => status === 200));
  const answer = f.get('/small.json');
  const seen = watch(answer);
  await settle();
  assert.equal(seen.status, undefined, 'answered without waiting');
  const refused = await answer;
  assert.deepEqual([refused.status, refused.headers.get('retry-after'), await refused.json()],
    [503, '5', { code: 'too_many_downloads' }]);
  assert.equal(f.counts.opened, 40, 'S3 was opened without a place');
  const next = f.get('/small.json');
  await settle();
  await held.pop()!.body!.cancel();
  assert.equal((await next).status, 200);
  await Promise.all(held.map(({ body }) => body!.cancel()));
  assert.equal(f.counts.open, 0);
});

test('places are given in the order of arrival, and a full queue refuses at once', async () => {
  const f = rawFixture([html(MiB)], { downloads: { max: 1, queue: 2 } });
  const first = await f.get('/index.html');
  const waiting = [f.get('/index.html'), f.get('/index.html')];
  const seen = waiting.map(watch);
  await settle();
  assert.equal((await f.get('/index.html')).status, 503);
  assert.deepEqual(seen, [{}, {}]);
  await first.body!.cancel();
  const second = await waiting[0];
  await settle();
  assert.deepEqual(seen, [{ status: 200 }, {}]);
  await second.body!.cancel();
  await (await waiting[1]).body!.cancel();
  assert.deepEqual([f.counts.opened, f.counts.peak, f.counts.open], [3, 1, 0]);
});

test('a client who leaves the queue frees it at once and opens nothing', async () => {
  const f = rawFixture([html(MiB)], { downloads: { max: 1, queue: 1 } });
  const held = await f.get('/index.html');
  const socket = new Socket();
  const gone = f.get('/index.html', { socket });
  await settle();
  socket.destroy();
  await gone;
  const next = f.get('/index.html');
  await settle();
  await held.body!.cancel();
  const served = await next;
  assert.deepEqual([served.status, f.counts.opened], [200, 2]);
  await served.body!.cancel();
  assert.equal(f.counts.open, 0);
});

test('a right withdrawn in the queue opens nothing and gives the place back', async () => {
  const f = rawFixture([html(MiB)], { downloads: { max: 1, waitMs: 300 } });
  const held = await f.get('/index.html');
  const waiting = f.get('/index.html');
  await settle();
  f.withdraw();
  await held.body!.cancel();
  assert.deepEqual([(await waiting).status, f.counts.opened], [404, 1]);
  f.restore();
  const next = await f.get('/index.html');
  assert.equal(next.status, 200);
  await next.body!.cancel();
});
