import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { fromExistingForms } from '../move.mjs';
import { requireRelease as need, serverImage } from '../verify.mjs';

const week = 7 * 86400000;
const activation = /^remote-config-[a-z0-9]+$/;
const homeCheck = new URL('../../../../apps/pages/deploy/check-home.mjs', import.meta.url);
const functions = spec => spec.containers[0].env?.find(e => e.name === 'JOINT_FUNCTIONS');
const combined = spec => functions(spec)?.value === 'pages,remote';
const previous = 'ghcr.io/rhanka/sentropic-apps-remote';
export const answers = ['settings', 'database', 'import record', 'comments tables', 'published file',
  'storage, writer key', 'storage, reader key', 'login service', 'home'].map(name => name + ': yes').join('\n');

// The old overlays import whole Secrets. Only the reviewed v1 inventory
// (apps/pages/deploy/v0.env.example) identifies their implicit keys.
const storage = {
  async current({ env = [], envFrom = [] }, get) {
    const imports = envFrom.filter(e => e.secretRef).map(e => e.secretRef.name);
    const session = env.filter(e => e.name === 'PAGES_SESSION_DATABASE_URL');
    const ref = session[0]?.valueFrom?.secretKeyRef;
    const keys = ['DATABASE_URL', 'PAGES_V1_S3_BUCKET', 'S3_PREFIX', 'PUBLIC_URL', 'PAGES_ARTIFACTS'];
    need(equal(imports, ['pages-session', 'pages-admin', 'pages-v1-s3', 'pages-db', 'pages-comments']) &&
      !envFrom.some(e => e.prefix) && session.length === 1 && ref?.name && ref.key &&
      !env.some(e => keys.includes(e.name)), 'Unrecognized writer Secret imports or overrides.');
    const maps = [];
    for (const { configMapRef } of envFrom.filter(e => e.configMapRef)) {
      const config = await get('configmap/' + configMapRef.name);
      need(config?.data && !config.metadata.deletionTimestamp, 'Unreadable writer configuration.');
      maps.push(config.data);
    }
    const source = maps.find(m => m.S3_PREFIX);
    need(source?.PAGES_ARTIFACTS === 'on' && maps.every(m => m === source || !keys.some(k => k in m)) &&
      !keys.slice(0, 2).some(k => k in source), 'Unknown or ambiguous writer configuration.');
    return { db: imports[3] + '/DATABASE_URL', session: ref.name + '/' + ref.key,
      bucket: imports[2] + '/PAGES_V1_S3_BUCKET', prefix: source.S3_PREFIX, origin: source.PUBLIC_URL };
  },
  next({ modules, files: { site } }) {
    const { options, hosts } = modules.find(m => m.id === 'site');
    need(options?.artifacts === 'on' && !('bucket' in options) && hosts?.[0], 'Unreadable target writer settings.');
    return { db: site.DATABASE_URL, session: site.PAGES_SESSION_DATABASE_URL, bucket: site.PAGES_V1_S3_BUCKET,
      prefix: options.prefix, origin: 'https://' + hosts[0] };
  },
};

function tier(name, host) {
  return {
    namespace: 'sentropic-apps-remote-' + name, environment: 'remote-' + name,
    health: host + '/healthz', readiness: host + '/readyz',
  };
}

const common = {
  preprod: tier('preprod', 'https://preprod.pages.sent-tech.ca'),
  prod: { ...tier('prod', 'https://pages.sent-tech.ca'),
    async publicCheck(get) {
      const response = await get('https://remote.sent-tech.ca/api/v1/enrollment/site-connection');
      need(response.status === 401 && (await response.json()).code === 'session-required',
        'Remote did not answer the unauthenticated connection check.');
    },
  },
  deployment: 'remote',
  services: ['remote', 'pages'],
  policies: ['remote', 'remote-migration'],
  routes: ['pages-site', 'pages-content'].map(name => ({ name, service: 'pages', priority: 1000 })),
  backup: { name: 'remote-pgbackup', container: 'backup',
    proof: /^backup [^\r\n]+ complete: [1-9]\d* bytes, sha256 (?!0{64};)[0-9a-f]{64}; 14 dump\(s\) under the prefix \(keep 14\)$/m },
  migrations: [{
    id: 'control', name: 'remote-migration', command: ['sh', '-ec'],
    image: 'postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73',
    validate({ volumes, containers: [c] }) {
      const sql = volumes.find(v => v.name === 'sql')?.configMap?.name;
      need(/^remote-sql-[a-z0-9]+$/.test(sql) && c.args?.length === 1 && /\bpsql\b/.test(c.args[0]),
        'Expected the existing Remote SQL Job.');
    },
  }],
  move: fromExistingForms({
    name: 'pages', repository: 'ghcr.io/rhanka/sentropic-apps-pages', copyJob: 'pages-data-copy',
    previous, storage, combined, plain: spec => !functions(spec),
  }),

  async settings(get, refs, mask, tier) {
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
      ...(tier === 'preprod' && { REMOTE_UTC_ERROR_BOUND_MS: '100' }),
    } };
  },

  // Also used when restoring the previous joint pod.
  async checkPreprod([pod], exec, wait, print, fresh) {
    const probe = "fetch('http://127.0.0.1:9091/functions',{signal:AbortSignal.timeout(5000)})" +
      ".then(async r=>{if(!r.ok)throw Error();console.log(await r.text())})";
    await wait(30, async () => {
      const { functions: { pages, remote } } = JSON.parse(await exec(pod, ['node', '-e', probe]));
      need(!fresh || (pages.restarts === 0 && remote.restarts === 0), 'A backend function restarted.');
      if (pages.state !== 'serving' || !['serving', 'locked'].includes(remote.state)) return false;
      if (remote.state === 'locked') print('Remote is locked. Owner unlock is available.');
      return true;
    }, 'Backend functions did not start.');
    const output = await exec(pod, ['node', '--input-type=module', '-', 'on', 'remote'], readFileSync(homeCheck));
    need(output.trim() === answers, 'Backend storage checks failed.');
  },
};

// Keep only this adapter dispatchable until the shared image and renderer ship.
export default {
  ...common,
  image: { source: 'apps/joint', repository: previous, tag: 'joint-', production: false },
  render({ source, values, digest, env, tier, run = execFileSync }) {
    need(tier === 'preprod', 'The apps/joint image is preprod only.');
    run('make', ['-f', 'packages/remote/Makefile', 'render-remote-preprod', 'TIER=joint-preprod',
      'API_PORT=8768', 'UI_PORT=5168', 'MAILDEV_UI_PORT=1068', 'ENV=test-remote-joint'], {
      cwd: source, stdio: 'ignore', env: { ...env, ...values, REMOTE_DIGEST: digest,
        REMOTE_V1_EXPIRES_AT: new Date(Date.now() + week).toISOString().replace(/\.\d{3}Z$/, 'Z') },
    });
    const tmp = join(source, 'tmp');
    const dirs = readdirSync(tmp).filter(s => /^remote-preprod\.\w{8}$/.test(s));
    need(dirs.length === 1, 'Expected one private render.');
    return join('tmp', dirs[0]);
  },

  validate({ deployment, configs }, values, now) {
    const spec = deployment.spec.template.spec;
    const [config, pages] = spec.containers[0].envFrom.filter(e => e.configMapRef).map(e => e.configMapRef.name);
    const map = configs.find(o => o.metadata.name === config);
    const lifetime = Date.parse(map?.data.REMOTE_V1_EXPIRES_AT) - now;
    need(spec.containers.length === 1 && combined(spec) && configs.length === 3 && activation.test(config) && /^pages-v0-[a-z0-9]+$/.test(pages) &&
      map.immutable && Object.entries(values).every(([k, v]) => map.data[k] === v) &&
      lifetime > week - 3600000 && lifetime <= week, 'Unexpected functions, migration, configuration or activation.');
  },
};

// Provisional first cutover, exercised only with fixtures until upstream ships.
const keys = (name, ...names) => Object.fromEntries(names.map(key => [key, name + '/' + key]));
const control = { db: 'remote-db-app', audit: 'remote-audit', oidc: 'remote-oidc', session: 'remote-session',
  refresh: 'remote-refresh', node: 'remote-pinned-node' };
const site = { db: 'pages-db', storage: 'pages-v1-s3', session: 'pages-session', admin: 'pages-admin', comments: 'pages-comments' };
export const generic = {
  ...common,
  image: { ...serverImage, production: false },
  host: {
    logFormatConfirmed: false, entry: '/workspace/apps/instance/dist/main.mjs', health: 9091, socket: '/run/slots/site',
    modules: [
      { id: 'control', service: 'remote', use: 'remote', port: 8080, allowLocked: true, refs: control, secrets: {
        ...keys(control.db, 'REMOTE_DB_URL'), ...keys(control.audit, 'REMOTE_AUDIT_DB_URL'),
        ...keys(control.oidc, 'REMOTE_OIDC_CLIENT_SECRET'), ...keys(control.session, 'REMOTE_SESSION_KEY'),
        ...keys(control.refresh, 'REMOTE_REFRESH_NONCE_KEY'), ...keys(control.node, 'REMOTE_PINNED_NODE_PUBLIC_KEY'),
      } },
      { id: 'site', service: 'pages', use: 'pages', port: 8081, refs: site, secrets: {
        ...keys(site.db, 'DATABASE_URL', 'PAGES_V0_IMPORT_DIGEST', 'PAGES_V0_IMPORT_COMPLETION_ID'),
        PAGES_SESSION_DATABASE_URL: site.db + '/DATABASE_URL',
        ...keys(site.storage, ...['ENDPOINT', 'REGION', 'BUCKET', 'WRITER_ACCESS_KEY', 'WRITER_SECRET_KEY',
          'READER_ACCESS_KEY', 'READER_SECRET_KEY'].map(s => 'PAGES_V1_S3_' + s)),
        ...keys(site.session, 'SESSION_ENCRYPTION_KEY', 'READER_TICKET_HMAC_KEY'),
        ...keys(site.admin, 'ADMIN_EMAILS'), ...keys(site.comments, 'COMMENTS_CURSOR_KEY'),
      } },
    ],
  },
};
