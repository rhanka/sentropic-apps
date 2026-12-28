import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubRead } from '../scripts/publish.mjs';

const api = 'https://api.github.com/repos/rhanka/stp-games/releases/assets/42';
const token = 'fake-runner-token';
const signed = 'https://release.example/file?sig=opaque';
const redirect = (location, status = 302) => new Response(null, { status, headers: { location } });

test('only the original GitHub API request receives the read token, even after a redirect back', async () => {
  const calls = [];
  const request = async (url, init) => {
    calls.push([url, init.redirect, init.headers.get('authorization'), init.headers.get('accept')]);
    if (calls.length === 1) return redirect(signed);
    if (calls.length === 2) return redirect(api, 307);
    return new Response('release');
  };
  const accept = 'application/octet-stream';
  const answer = await githubRead(request, token)(api, { headers: { accept } });
  assert.equal(await answer.text(), 'release');
  assert.deepEqual(calls, [
    [api, 'manual', 'Bearer ' + token, accept], [signed, 'manual', null, accept], [api, 'manual', null, accept],
  ]);
});

test('anonymous and non-API requests carry no authorization', async () => {
  const headers = { Authorization: 'must-be-removed' };
  const request = async (_, options) => new Response(String(options.headers.has('authorization')));
  for (const url of ['https://api.github.com.example.org/', 'https://api.github.com:1234/', signed])
    assert.equal(await (await githubRead(request, token)(url, { headers })).text(), 'false');
  assert.equal(await (await githubRead(request)(api, { headers })).text(), 'false');
});

test('refuses insecure destinations, embedded credentials and redirect loops without logging URLs', async () => {
  for (const target of ['http://api.github.com/', 'https://user:password@api.github.com/', 'file:///tmp/file']) {
    let calls = 0;
    const read = githubRead(async () => { calls++; return redirect(target); }, token);
    await assert.rejects(read(target), { message: 'GitHub download redirect refused' });
    await assert.rejects(read(api), { message: 'GitHub download redirect refused' });
    assert.equal(calls, 1);
  }
  let hops = 0;
  await assert.rejects(githubRead(async () => { hops++; return redirect(signed); }, token)(api), { message: 'GitHub download redirect refused' });
  assert.equal(hops, 6);
  const request = async (url) => {
    if (url === api) return redirect(signed);
    throw new Error(token + ' ' + url);
  };
  await assert.rejects(githubRead(request, token)(api), { message: 'GitHub request failed' });
});
