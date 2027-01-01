import { isDeepStrictEqual as equal } from 'node:util';
import { podSpec } from './kube.mjs';
import { order } from './legacy-inputs.mjs';
import { requireRelease as need } from './verify.mjs';

const products = 'OAUTH_ASSISTANT_PRODUCTS_JSON';
const assistants = 'OAUTH_ASSISTANTS';
const workstation = 'OAUTH_WORKSTATION_CLIENTS_JSON';
const names = [products, assistants, 'OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const https = value => typeof value === 'string' && URL.parse(value)?.protocol === 'https:';
const parse = text => {
  try { return JSON.parse(text); } catch { return undefined; }
};

export function reviewedEnv(read, tier) {
  const config = parse(read(new URL('legacy-env-' + tier + '.json', import.meta.url), 'utf8'));
  need(object(config), 'Expected a JSON object for the ' + tier + ' release environment.');
  for (const [service, values] of Object.entries(config)) {
    need(order.includes(service), 'Unknown service in the ' + tier + ' release environment.');
    need(object(values), 'Expected an environment object for ' + service + '.');
    for (const [name, value] of Object.entries(values)) {
      need(names.includes(name) || (service === 'auth-idp' && name === workstation),
        'Unknown variable in the release environment for ' + service + '.');
      need(value === null || typeof value === 'string', name + ' must be a string or null.');
      if (value === null) continue;
      if (name === assistants) need(['open', 'closed'].includes(value), name + ' must be open or closed.');
      if (name === products) {
        const entries = parse(value);
        need(Array.isArray(entries) && entries.length && entries.every(entry => object(entry) &&
          nonempty(entry.name) && https(entry.resource) && Array.isArray(entry.scopes) &&
          entry.scopes.length && entry.scopes.every(nonempty)),
        name + ' must be a non-empty JSON array of products with names, HTTPS resources and non-empty scopes.');
      }
      if (name === workstation) {
        const entries = parse(value);
        need(Array.isArray(entries) && entries.length && entries.every(entry => object(entry) &&
          nonempty(entry.clientId) && https(entry.resource)),
        name + ' must be a non-empty JSON array of client IDs and HTTPS resources.');
      }
    }
  }
  return config;
}

const envOf = deployment => podSpec(deployment).containers[0].env;
const path = '/spec/template/spec/containers/0/env';

export function envState(deployment, name) {
  const env = envOf(deployment) ?? [];
  const index = env.findIndex(entry => entry.name === name);
  need(index === env.findLastIndex(entry => entry.name === name),
    'Deployment/' + deployment.metadata.name + ' has duplicate ' + name + ' entries.');
  return { entry: env[index], index };
}

export function envPatch(deployment, changes) {
  const env = envOf(deployment);
  const edits = [], adds = [];
  for (const { name, from, to, index } of changes) {
    const current = envState(deployment, name);
    need(equal(current.entry, from), name + ' on ' + deployment.metadata.name + ' changed before the patch.');
    if (from) edits.push({ at: current.index, from, to });
    else adds.push({ at: index ?? Infinity, to });
  }
  if (!edits.length && !adds.length) return [];
  if (!env) {
    // JSON Patch cannot test that the env field is absent.
    const { resourceVersion } = deployment.metadata;
    need(resourceVersion, 'Deployment/' + deployment.metadata.name + ' has no resource version.');
    return [{ op: 'test', path: '/metadata/resourceVersion', value: resourceVersion },
      { op: 'add', path, value: adds.sort((a, b) => a.at - b.at).map(({ to }) => to) }];
  }
  // Adding a name requires guarding its absence. Indexed edits can guard just the entries they touch.
  const tests = adds.length ? [{ op: 'test', path, value: env }] :
    edits.map(({ at, from }) => ({ op: 'test', path: path + '/' + at, value: from }));
  let length = env.length;
  const operations = edits.sort((a, b) => b.at - a.at).map(({ at, to }) => {
    if (to) return { op: 'replace', path: path + '/' + at, value: to };
    length--;
    return { op: 'remove', path: path + '/' + at };
  });
  for (const { at, to } of adds.sort((a, b) => a.at - b.at)) {
    operations.push({ op: 'add', path: path + '/' + (at < length ? at : '-'), value: to });
    length++;
  }
  return [...tests, ...operations];
}
