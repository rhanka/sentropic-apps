import { isDeepStrictEqual as equal } from 'node:util';
import { podSpec } from './kube.mjs';
import { requireRelease as need } from './verify.mjs';

const name = 'OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON';
const preprod = new URL('legacy-allowlist-preprod.json', import.meta.url);

export function allowlistEntry(read) {
  const value = read(preprod, 'utf8').replace(/\r?\n$/, '');
  let parsed;
  try { parsed = JSON.parse(value); } catch { /* Refuse invalid JSON without printing it. */ }
  need(Array.isArray(parsed), name + ' must be a JSON array.');
  return { name, value };
}

export function allowlistOf(deployment) {
  const { env } = podSpec(deployment).containers[0];
  const entries = env?.filter(entry => entry.name === name) ?? [];
  need(entries.length <= 1, 'The api Deployment has duplicate ' + name + ' entries.');
  return entries[0];
}

export function allowlistPatch(deployment, from, to) {
  const current = allowlistOf(deployment);
  need(equal(current, from), 'The allowlist of api changed before the patch.');
  const { env } = podSpec(deployment).containers[0];
  const path = '/spec/template/spec/containers/0/env';
  if (current) {
    const entry = path + '/' + env.indexOf(current);
    return [{ op: 'test', path: entry, value: from }, to ? { op: 'replace', path: entry, value: to } : { op: 'remove', path: entry }];
  }
  if (env) return [{ op: 'test', path, value: env }, { op: 'add', path: path + '/-', value: to }];
  // JSON Patch cannot test that the env field is absent.
  const { resourceVersion } = deployment.metadata;
  need(resourceVersion, 'The api Deployment has no resource version.');
  return [{ op: 'test', path: '/metadata/resourceVersion', value: resourceVersion }, { op: 'add', path, value: [to] }];
}
