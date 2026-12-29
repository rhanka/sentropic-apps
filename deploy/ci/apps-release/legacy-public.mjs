import { isDeepStrictEqual as equal } from 'node:util';
import { requireRelease as need } from './verify.mjs';

const pageEntry = /"(\/_app\/immutable\/entry\/start\.[\w-]+\.js)"/;

// One reading of the public addresses, without an account. GET only.
// Every check is tried. A failed one is named in failed and has no value.
export async function readPublic({ app, issuer }, request = fetch) {
  const failed = [];
  const step = async (name, read) => {
    try { return await read(); } catch { failed.push(name); }
  };
  const get = async (url, type) => {
    const response = await request(url, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10000) });
    need(response.status === 200 && type.test(response.headers.get('content-type') ?? ''), 'Unexpected reply.');
    return response;
  };
  const json = async url => (await get(url, /^application\/json\b/)).json();
  await step('api health', async () => {
    const { status, services } = await json(app + '/api/v1/health');
    need(status === 'ok' && services?.database === 'ok', 'Unhealthy.');
  });
  await step('auth-idp health', () => json(issuer + '/healthz'));
  const jwks = issuer + '/.well-known/jwks.json';
  await step('openid-configuration', async () => {
    const config = await json(issuer + '/.well-known/openid-configuration');
    need(config.issuer === issuer && config.jwks_uri === jwks, 'Unexpected issuer.');
  });
  const keys = await step('key ids', async () => {
    const ids = (await json(jwks)).keys.map(k => k.kid).sort();
    need(ids.length && ids.every(id => typeof id === 'string' && id), 'Missing key ids.');
    return ids;
  });
  // An image without this route answers with the page of the screens: null.
  // Any other page, such as a maintenance page, is a failed check.
  const providers = await step('federation providers', async () => {
    const response = await get(issuer + '/api/v1/auth/federation/providers', /^(application\/json|text\/html)\b/);
    if (/^text\/html/.test(response.headers.get('content-type'))) {
      need(pageEntry.test(await response.text()), 'Unexpected page.');
      return null;
    }
    const ids = (await response.json()).providers.map(p => p.id).sort();
    need(ids.every(id => typeof id === 'string' && id), 'Missing provider ids.');
    return ids;
  });
  await step('sign-in page', async () => {
    const html = await (await get(issuer + '/auth/login', /^text\/html\b/)).text();
    const entry = pageEntry.exec(html)?.[1];
    need(entry, 'Missing page entry.');
    await get(issuer + entry, /javascript/);
  });
  return { keys, providers, failed };
}

// Refuse a new failure or a changed value. Return the names of the values that
// could not be compared, because one of the two readings does not have them.
export function comparePublic(before, after) {
  const broken = after.failed.filter(name => !before.failed.includes(name));
  need(!broken.length, 'Public check failed: ' + broken.join(', ') + '.');
  need(!before.keys || !after.keys || equal(after.keys, before.keys), 'The key ids changed.');
  need(!before.providers || !after.providers || equal(after.providers, before.providers), 'The federation providers changed.');
  // null on both sides is a match: neither image serves the route.
  return [['key ids', 'keys'], ['federation providers', 'providers']]
    .filter(([, key]) => !equal(before[key], after[key]) || before[key] === undefined).map(([name]) => name);
}
