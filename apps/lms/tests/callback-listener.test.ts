import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { test, type TestContext } from 'node:test';
import { listenForCallback } from '../src/oidc/callback-listener.ts';

const issuer = 'https://issuer.example';
const valid = '/cb?state=expected&iss=https%3A%2F%2Fissuer.example&code=literal';
async function fixture(t: TestContext) {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const refusals: string[] = [];
  const listener = await listenForCallback('expected', issuer, reason => { refusals.push(reason); });
  t.after(listener.close);
  return { ...listener, refusals, advance: (ms: number) => { now += ms; } };
}
function request(port: number, target: string, bytes?: number): Promise<number> {
  const head = `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n`;
  const padding = bytes === undefined ? '' : `X-Pad: ${'x'.repeat(bytes - head.length - 11)}\r\n`;
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(`${head}${padding}\r\n`));
    let response = '';
    socket.setEncoding('utf8').on('data', chunk => { response += chunk; });
    socket.on('end', () => resolve(Number(response.slice(9, 12))));
    socket.on('error', error => {
      if ((error as NodeJS.ErrnoException).code === 'ECONNRESET') resolve(0);
      else reject(error);
    });
  });
}

test('should preserve the callback on wrong state and gate new connections for two seconds', async t => {
  const listener = await fixture(t);
  assert.equal(await request(listener.port, valid.replace('expected', 'wrong')), 403);
  assert.deepEqual(listener.refusals, ['state_mismatch']);
  listener.advance(1_999);
  assert.equal(await request(listener.port, valid), 0);
  listener.advance(1);
  assert.equal(await request(listener.port, valid, 8_192), 200);
  assert.equal(await listener.result, 'literal');
  await assert.rejects(request(listener.port, valid), { code: 'ECONNREFUSED' });
});

test('should reject oversized requests and other paths without consuming state', async t => {
  const listener = await fixture(t);
  assert.equal(await request(listener.port, valid, 8_193), 431);
  listener.advance(2_000);
  assert.equal(await request(listener.port, `/other/..${valid}`), 404);
  listener.advance(2_000);
  assert.equal(await request(listener.port, `${valid}&state=wrong`), 403);
  listener.advance(2_000);
  assert.equal(await request(listener.port, valid), 200);
  assert.equal(await listener.result, 'literal');
});

for (const [query, reason] of [
  ['code=literal', 'issuer_mismatch'],
  ['iss=https://issuer.example/&code=literal', 'issuer_mismatch'],
  [`iss=${issuer}&iss=${issuer}&code=literal`, 'issuer_mismatch'],
  [`iss=${issuer}&error=access_denied&code=literal`, 'oauth_error'],
  [`iss=${issuer}&code=one&code=two`, 'invalid_code'],
] as const) {
  test(`should burn state on ${query}`, async t => {
    const listener = await fixture(t);
    assert.equal(await request(listener.port, `/cb?state=expected&${query}`), 403);
    assert.deepEqual(listener.refusals, [reason]);
    assert.equal(await listener.result, undefined);
    await assert.rejects(request(listener.port, valid), { code: 'ECONNREFUSED' });
  });
}

test('should close an unused listener at 300 seconds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const listener = await fixture(t);
  t.mock.timers.tick(300_000);
  assert.equal(await listener.result, undefined);
  await assert.rejects(request(listener.port, valid), { code: 'ECONNREFUSED' });
});
