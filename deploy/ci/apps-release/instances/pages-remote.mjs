import { readFileSync } from 'node:fs';
import { isDeepStrictEqual as equal } from 'node:util';
import { fromExistingForms } from '../move.mjs';
import { filesCpu } from '../pages-files.mjs';
import { digestPattern, requireRelease as need, serverImage } from '../verify.mjs';

const week = 7 * 86400000;
const expiryKey = 'REMOTE_V1_EXPIRES_AT';
const workstationKey = 'REMOTE_WORKSTATION_CLIENT_ID';
export function activationValues({ writeExpiry, writeWorkstationClient }, now) {
  return {
    ...(writeExpiry ? { [expiryKey]: new Date(now + week).toISOString() } : {}),
    ...(writeWorkstationClient ? { [workstationKey]: 'remote-workstation' } : {}),
  };
}

const activation = /^remote-config-[a-z0-9]+$/;
const homeCheck = new URL('../../../../apps/pages/deploy/check-home.mjs', import.meta.url);
const sqlImage = 'postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73';
const secretKey = (name, key) => ({ secret: { name, items: [{ key, path: key }] } });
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
    const secretKeys = ['DATABASE_URL', 'PAGES_V1_S3_BUCKET', 'PAGES_V1_S3_ENDPOINT', 'PAGES_V1_S3_REGION'];
    const keys = [...secretKeys, 'S3_PREFIX', 'PUBLIC_URL', 'PAGES_ARTIFACTS'];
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
      !secretKeys.some(k => k in source), 'Unknown or ambiguous writer configuration.');
    return { db: imports[3] + '/DATABASE_URL', session: ref.name + '/' + ref.key,
      bucket: imports[2] + '/PAGES_V1_S3_BUCKET', prefix: source.S3_PREFIX, origin: source.PUBLIC_URL };
  },
  next({ modules, files: { site } }) {
    const { options, hosts } = modules.find(m => m.id === 'site');
    need(options.PAGES_ARTIFACTS === 'on', 'Unreadable target writer settings.');
    // Pages v1 derives its storage scope from the site origin. The worker
    // reuses the database binding for its session registry.
    const origin = 'https://' + hosts[0];
    const prefix = options.S3_PREFIX;
    need(prefix && generic[prefix]?.origin === origin, 'Unexpected writer storage scope.');
    return { db: site.DATABASE_URL, session: site.DATABASE_URL, bucket: site.PAGES_V1_S3_BUCKET, prefix, origin };
  },
};

// Stp apps sets the anonymous public reads policy for both tiers.
const publicReads = {
  version: 1,
  route: 'pages-public-content',
  addressSource: 'off',
  paused: false,
  all: { perSecond: 120, burst: 300, inFlight: 48 },
  page: { perSecond: 40, burst: 150, inFlight: 36 },
  visitor: { perSecond: 20, burst: 100, inFlight: 40 },
  visitorPauseSeconds: 2,
  retrySeconds: 5,
  maxKeysPerMap: 4096,
  lookupTimeoutMs: 2000,
};

function tier(name) {
  const prefix = name === 'preprod' ? 'preprod.' : '';
  const site = prefix + 'pages.sent-tech.ca';
  const origin = 'https://' + site;
  const publicBase = prefix + 'pages-sent-tech.ca';
  const publicRoutes = [
    ['pages-public-root', 'Host(`' + publicBase + '`)'],
    ['pages-public-content', 'HostRegexp(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.' +
      publicBase.replaceAll('.', '\\.') + '$`)'],
  ].map(([name, match]) => ({ name, match, service: 'pages', port: 8081, priority: 1000 }));
  return {
    namespace: 'sentropic-apps-remote-' + name, environment: 'remote-' + name,
    space: name === 'preprod' ? 'preproduction' : 'production',
    hosts: { control: [prefix + 'remote.sent-tech.ca'], site: [site, '{uuid}.' + site] },
    origin, health: origin + '/healthz', readiness: origin + '/readyz',
    options: name === 'preprod' ? { site: ['PAGES_PUBLIC_BASE'] } : {},
    publicPages: {
      hosts: [site, '{uuid}.' + site, publicBase, '{uuid}.' + publicBase],
      options: { PAGES_PUBLIC_BASE: publicBase, PAGES_REPORT_CONTACT: 'admin@sent-tech.ca' },
      publicReads,
      routes: publicRoutes, url: 'https://' + publicBase + '/',
    },
  };
}

const preprod = tier('preprod');
const home = 'https://' + preprod.hosts.control[0] + '/';
const remote = { url: home, accept: 'text/html', ok: r => r.status === 302 &&
  new URL(r.headers.get('location'), home).href === home + 'auth/login' };
export const generic = {
  preprod: { ...preprod,
    // Keep accepting undated live activations once a tier has written one.
    writeExpiry: false, allowUndatedLive: true,
    writeWorkstationClient: false,
    ownDomains: 'pages-domains-preprod', remote, samples: [
      { url: preprod.health, ok: r => r.status === 200 && !/text\/html/i.test(r.headers.get('content-type')) },
      remote,
    ],
  },
  prod: { ...tier('prod'),
    writeExpiry: true, allowUndatedLive: false,
    writeWorkstationClient: false,
    backupMinute: 4 * 60,
    async publicCheck(get) {
      const response = await get('https://remote.sent-tech.ca/api/v1/enrollment/site-connection');
      need(response.status === 401 && (await response.json()).code === 'session-required',
        'Remote did not answer the unauthenticated connection check.');
    },
  },
  deployment: 'remote',
  services: ['remote', 'pages'],
  policies: ['remote', 'remote-migration'],
  pagesFiles: true,
  routes: ['pages-site', 'pages-content'].map(name => ({ name, service: 'pages', port: 8081, priority: 1000 })),
  backup: {
    name: 'remote-pgbackup', container: 'backup',
    verify(log) {
      // The uploader counts the final listing. A new prefix can still be filling up.
      const keep = 14;
      const line = /^backup .+ complete: (.*)$/m.exec(log)?.[1];
      const count = /(?:^| )(\d+) dump\(s\) under the prefix/.exec(line)?.[1] ?? 'unknown';
      const check = (ok, field) => need(ok, `Backup proof failed ${field} check (dumps ${count}).`);
      check(line, 'completion line');
      const [, size, rest] = /^(\d+) bytes(.*)$/.exec(line) ?? [];
      check(/^[1-9]\d*$/.test(size), 'size');
      const [, digest, retention] = /^, sha256 ([^;]+);(.*)$/.exec(rest) ?? [];
      check(digestPattern.test('sha256:' + digest), 'digest');
      check(/^[1-9]\d*$/.test(count) && Number(count) <= keep, 'dump count');
      check(retention === ` ${count} dump(s) under the prefix (keep ${keep})`, `retention (keep ${keep})`);
    },
  },
  migrations: [{
    id: 'control', name: 'remote-migration', command: ['sh', '-ec'], image: sqlImage,
    validate({ volumes, containers: [c] }) {
      const sql = volumes.find(v => v.name === 'sql')?.configMap?.name;
      need(/^remote-sql-[a-z0-9]+$/.test(sql) && c.args?.length === 1 && /\bpsql\b/.test(c.args[0]),
        'Expected the existing Remote SQL Job.');
    },
  }, {
    // Optional: an image older than this Job has neither the Job nor its entry in the configuration.
    id: 'site', name: 'pages-migration', optional: true, command: ['sh', '-ec'], image: sqlImage,
    validate({ volumes, containers: [c] }) {
      const volume = name => volumes.find(v => v.name === name);
      need(volumes.length === 2 && /^pages-sql-[a-z0-9]+$/.test(volume('sql')?.configMap?.name) &&
        equal(volume('credentials')?.projected?.sources, [secretKey('pages-db', 'DATABASE_URL')]) &&
        c.args?.length === 1 && /\bpsql\b/.test(c.args[0]),
      'Expected the Pages SQL Job, with the login of the server.');
    },
  }],
  move: fromExistingForms({
    name: 'pages', repository: 'ghcr.io/rhanka/sentropic-apps-pages', copyJob: 'pages-data-copy',
    previous, storage, combined, plain: spec => !functions(spec),
  }),

  async settings(get, refs, mask, tier, now = Date.now()) {
    const names = refs.filter(name => activation.test(name));
    need(names.length === 1, 'Expected one live activation.');
    const config = await get('configmap/' + names[0]);
    const text = config?.data?.['config.json'];
    const data = text ? JSON.parse(text).modules.find(m => m.id === 'control')?.options : config?.data;
    const owner = data?.REMOTE_OWNER_USER_ID;
    const node = data?.REMOTE_PINNED_NODE_ID;
    const hasExpiry = Object.hasOwn(data ?? {}, expiryKey);
    const expiry = hasExpiry ? Date.parse(data[expiryKey]) : undefined;
    need(config?.immutable === true && !config.metadata.deletionTimestamp && /^[\w][\w.:@-]{0,63}$/.test(owner ?? '') &&
      /^[\w.-]{1,36}$/.test(node ?? '') && data.REMOTE_AUTH_ALLOWED_USER_IDS === owner &&
      [owner, node].every(value => !/^(staged-|gate-)|-from-the-receipt$/.test(value)),
    'Expected an immutable activation with one allowed owner and pinned node.');
    const { allowUndatedLive } = this[tier];
    need((!hasExpiry && allowUndatedLive) || Number.isFinite(expiry), 'Expected a valid activation expiry.');
    mask(owner);
    mask(node);
    return { expiry, values: {
      REMOTE_OWNER_USER_ID: owner, REMOTE_AUTH_ALLOWED_USER_IDS: owner, REMOTE_PINNED_NODE_ID: node,
      REMOTE_UTC_ERROR_BOUND_MS: tier === 'preprod' ? '100' : '200',
      ...activationValues(this[tier], now),
    } };
  },

  validateCpu({ modules, filesSidecar }) {
    const cpu = modules.reduce((sum, m) => sum + m.limits.cpuMilli, 0);
    need(filesSidecar ? cpu + filesCpu <= 1000 : cpu < 1000,
      filesSidecar ? 'The combined CPU limit with pages-files must stay at or below one core.' :
        'The combined application CPU limit must stay below one core.');
  },

  validate({ host }, values, now, tier) {
    const options = host.modules.find(m => m.id === 'control').options;
    const lifetime = Date.parse(options[expiryKey]) - now;
    const validExpiry = this[tier].writeExpiry ? lifetime > week - 3600000 && lifetime <= week :
      !Object.hasOwn(options, expiryKey);
    const validWorkstation = this[tier].writeWorkstationClient ? options[workstationKey] === 'remote-workstation' :
      !Object.hasOwn(options, workstationKey);
    need(Object.entries(values).every(([k, v]) =>
      k === expiryKey || k === 'PAGES_REPORT_CONTACT' || options[k] === v) && validExpiry && validWorkstation,
    'Unexpected owner, workstation, clock bound or activation.');
  },

  // Only the joint form uses the legacy health port and environment.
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
  image: { ...serverImage, production: true },
  host: {
    logFormatConfirmed: true, entry: '/workspace/host/main.mjs', health: 9090, configPrefix: 'remote-config-',
    modules: [
      { id: 'control', service: 'remote', use: 'remote', port: 8080, allowLocked: true,
        bindings: { oidc: 'remote-oidc', session: 'remote-session', refresh: 'remote-refresh',
          database: 'remote-db-app', audit: 'remote-audit', node: 'remote-pinned-node' },
        keys: { oidc: ['REMOTE_OIDC_CLIENT_SECRET'], session: ['REMOTE_SESSION_KEY'], refresh: ['REMOTE_REFRESH_NONCE_KEY'],
          database: ['REMOTE_DB_URL'], audit: ['REMOTE_AUDIT_DB_URL'], node: ['REMOTE_PINNED_NODE_PUBLIC_KEY'] },
        options: ['REMOTE_CLUSTER_PROFILE', 'REMOTE_MESH_ID', 'REMOTE_TENANT_ID', 'REMOTE_UTC_ERROR_BOUND_MS',
          'REMOTE_OIDC_ISSUER', 'REMOTE_OIDC_CLIENT_ID', 'REMOTE_MAX_ENROLMENT_AGE_DAYS', 'REMOTE_ENROLMENT_USAGES_ENABLED',
          'REMOTE_MAX_STEP_UP_PROOF_AGE', 'REMOTE_TRUNK_LINK_QUERY', 'REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS',
          'REMOTE_OWNER_USER_ID', 'REMOTE_AUTH_ALLOWED_USER_IDS', 'REMOTE_PINNED_NODE_ID', expiryKey, workstationKey],
      },
      { id: 'site', service: 'pages', use: 'pages', port: 8081,
        bindings: { database: 'pages-db', storage: 'pages-v1-s3', session: 'pages-session',
          admin: 'pages-admin', comments: 'pages-comments' },
        keys: {
          database: ['DATABASE_URL', 'PAGES_V0_IMPORT_DIGEST', 'PAGES_V0_IMPORT_COMPLETION_ID'],
          storage: ['ENDPOINT', 'REGION', 'BUCKET', 'WRITER_ACCESS_KEY', 'WRITER_SECRET_KEY',
            'READER_ACCESS_KEY', 'READER_SECRET_KEY'].map(s => 'PAGES_V1_S3_' + s),
          session: ['SESSION_ENCRYPTION_KEY', 'READER_TICKET_HMAC_KEY'],
          admin: ['ADMIN_EMAILS'], comments: ['COMMENTS_CURSOR_KEY'],
        },
        options: ['OIDC_ISSUER', 'PAGES_ARTIFACTS', 'S3_PREFIX', 'PAGES_ARTIFACTS_BROWSER_UPLOAD', 'PAGES_MCP_ISSUER',
          'PAGES_MCP_RESOURCE', 'PAGES_MCP_JWKS_URI', 'PAGES_MAX_PAGES_PER_USER',
          'PAGES_UPLOAD_ATTEMPTS_PER_HOUR', 'PAGES_LOOKUP_ATTEMPTS_PER_HOUR'],
      },
    ],
  },
};

export default generic;
