// Temporary backend contract for the existing installation. Replace this file
// when Sentropic publishes the production image and its configuration format.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fromExistingForms } from '../move.mjs';
import { requireRelease as need } from '../verify.mjs';

const week = 7 * 86400000;
const activation = /^remote-config-[a-z0-9]+$/;
const homeCheck = new URL('../../../../apps/pages/deploy/check-home.mjs', import.meta.url);
const functions = spec => spec.containers[0].env?.find(e => e.name === 'JOINT_FUNCTIONS');
const combined = spec => functions(spec)?.value === 'pages,remote';

function tier(name, host) {
  return {
    namespace: 'sentropic-apps-remote-' + name, environment: 'remote-' + name,
    health: host + '/healthz', readiness: host + '/readyz',
  };
}

export default {
  image: { source: 'apps/joint', repository: 'ghcr.io/rhanka/sentropic-apps-remote', tag: 'joint-', production: false },
  preprod: tier('preprod', 'https://preprod.pages.sent-tech.ca'),
  prod: tier('prod', 'https://pages.sent-tech.ca'),
  deployment: 'remote',
  services: ['remote', 'pages'],
  policies: ['remote', 'remote-migration'],
  routes: ['pages-site', 'pages-content'].map(name => ({ name, service: 'pages', priority: 1000 })),
  backup: 'remote-pgbackup',
  migration: {
    name: 'remote-migration', command: ['sh', '-ec'],
    image: 'postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73',
  },
  move: fromExistingForms({
    name: 'pages', repository: 'ghcr.io/rhanka/sentropic-apps-pages', copyJob: 'pages-data-copy',
    combined, plain: spec => !functions(spec),
  }),

  async settings(get, refs, mask) {
    const names = refs.filter(name => activation.test(name));
    need(names.length === 1, 'Expected one live activation.');
    const config = await get('configmap/' + names[0]);
    const data = config?.data;
    const owner = data?.REMOTE_OWNER_USER_ID;
    const node = data?.REMOTE_PINNED_NODE_ID;
    const expiry = Date.parse(data?.REMOTE_V1_EXPIRES_AT);
    need(config?.immutable === true && /^[\w][\w.:@-]{0,63}$/.test(owner ?? '') &&
      /^[\w.-]{1,36}$/.test(node ?? '') && data.REMOTE_AUTH_ALLOWED_USER_IDS === owner &&
      [owner, node].every(value => !/^(staged-|gate-)|-from-the-receipt$/.test(value)) && Number.isFinite(expiry),
    'Expected an immutable activation with one allowed owner, pinned node and expiry.');
    mask(owner);
    mask(node);
    return { expiry, values: {
      REMOTE_OWNER_USER_ID: owner, REMOTE_AUTH_ALLOWED_USER_IDS: owner, REMOTE_PINNED_NODE_ID: node,
      REMOTE_UTC_ERROR_BOUND_MS: '100',
    } };
  },

  render({ source, values, digest, env, tier }) {
    need(tier === 'preprod', 'The apps/joint image is preprod only.');
    execFileSync('make', ['-f', 'packages/remote/Makefile', 'render-remote-preprod', 'TIER=joint-preprod',
      'API_PORT=8768', 'UI_PORT=5168', 'MAILDEV_UI_PORT=1068', 'ENV=test-remote-joint'], {
      cwd: source, stdio: 'ignore', env: { ...env, ...values, REMOTE_DIGEST: digest,
        REMOTE_V1_EXPIRES_AT: new Date(Date.now() + week).toISOString().replace(/\.\d{3}Z$/, 'Z') },
    });
    const tmp = join(source, 'tmp');
    const dirs = readdirSync(tmp).filter(s => /^remote-preprod\.\w{8}$/.test(s));
    need(dirs.length === 1, 'Expected one private render.');
    return join('tmp', dirs[0]);
  },

  validate({ deployment, job, configs }, values, now) {
    const spec = deployment.spec.template.spec;
    const [config, pages] = spec.containers[0].envFrom.filter(e => e.configMapRef).map(e => e.configMapRef.name);
    const sql = job.spec.template.spec.volumes.find(v => v.name === 'sql')?.configMap?.name;
    const map = configs.find(o => o.metadata.name === config);
    const lifetime = Date.parse(map?.data.REMOTE_V1_EXPIRES_AT) - now;
    need(combined(spec) && configs.length === 3 && activation.test(config) && /^pages-v0-[a-z0-9]+$/.test(pages) &&
      /^remote-sql-[a-z0-9]+$/.test(sql) && job.spec.template.spec.containers[0].args?.length === 1 &&
      job.spec.template.spec.containers[0].args[0].trim() &&
      map.immutable && Object.entries(values).every(([k, v]) => map.data[k] === v) &&
      lifetime > week - 3600000 && lifetime <= week, 'Unexpected functions, migration, configuration or activation.');
  },

  async checkPreprod([pod, extra], exec, wait, print) {
    if (!extra) {
      const probe = "fetch('http://127.0.0.1:9091/functions',{signal:AbortSignal.timeout(5000)})" +
        ".then(async r=>{if(!r.ok)throw Error();console.log(await r.text())})";
      await wait(30, async () => {
        const { functions: { pages, remote } } = JSON.parse(await exec(pod, ['node', '-e', probe]));
        need(pages.restarts === 0 && remote.restarts === 0, 'A backend function restarted.');
        if (pages.state !== 'serving' || !['serving', 'locked'].includes(remote.state)) return false;
        if (remote.state === 'locked') print('Remote is locked. Owner unlock is available.');
        return true;
      }, 'Backend functions did not start.');
    }
    const output = await exec(extra ?? pod, ['node', '--input-type=module', '-', 'on', 'remote'], readFileSync(homeCheck));
    const names = ['settings', 'database', 'import record', 'comments tables', 'published file',
      'storage, writer key', 'storage, reader key', 'login service', 'home'];
    need(output.trim() === names.map(name => name + ': yes').join('\n'), 'Backend storage checks failed.');
  },
};
