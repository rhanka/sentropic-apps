import { createPublicKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Hono } from 'hono';
import { BrokerAudit } from './audit/broker.ts';
import type { BrokerReceipt } from './audit/broker.ts';
import { AuditHttpSink } from './audit/http-sink.ts';
import { AuditPgSink } from './audit/pg-sink.ts';
import type { BrokerClock } from './broker/protocol.ts';
import { systemClock } from './broker/protocol.ts';
import { credentialDirectory, readRemoteConfig } from './config/startup.ts';
import type { RemoteConfig } from './config/startup.ts';
import { createRemoteHealth } from './health/probes.ts';
import type { AuditSinkPort, StepUpGatePort } from './ports/remote.ts';
import { mountControlRoutes } from './server/control-routes.ts';
import { PgControlStateStore } from './server/control-state-store.ts';
import type { ControlStateStore } from './server/control-state-store.ts';
import { createRemoteListeners, healthPort as defaultHealthPort, publicPort as defaultPublicPort } from './server/listeners.ts';
import type { RemoteListeners } from './server/listeners.ts';
import { createRemoteServer } from './server/remote.ts';
import { createSiteLoginAdapter } from './server/site-login-adapter.ts';
import type { SiteLoginBackend } from './server/site-login-adapter.ts';
import {
  createStepUpGate,
  createUnavailableStepUpProofSource,
  PgStepUpJtiStore,
} from './server/step-up.ts';
import type { StepUpJtiStore, StepUpProofSource } from './server/step-up.ts';
import { createStaticTrunkAdapter } from './server/trunk-v1-static.ts';
import type { StaticTrunkAdapter } from './server/trunk-v1-static.ts';

type Environment = Readonly<Record<string, string | undefined>>;

const maxTimeboxMs = 14 * 24 * 60 * 60 * 1000;
const pruneIntervalMs = 15 * 60 * 1000;
const shutdownTimeoutMs = 15_000;
const isoUtcPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u;
const secretRefPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const cookieNamePattern = /^__Host-[A-Za-z0-9_-]+$/u;

const mondayKeys = new Set([
  'REMOTE_TENANT_ID',
  'REMOTE_OWNER_USER_ID',
  'REMOTE_PINNED_NODE_ID',
  'REMOTE_PINNED_NODE_PUBLIC_KEY_REF',
  'REMOTE_ENROLMENT_REF',
  'REMOTE_V1_EXPIRES_AT',
  'REMOTE_COOKIE_NAME',
  'REMOTE_PUBLIC_PORT',
  'REMOTE_HEALTH_PORT',
  'REMOTE_UI_DIST_DIR',
]);

const contentTypes: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

export interface MondayServerConfig {
  readonly base: RemoteConfig;
  readonly tenantId: 'sentropic';
  readonly ownerUserId: string;
  readonly nodeId: string;
  readonly enrolmentRef: string;
  readonly publicKeyRef: string;
  readonly publicKeyPath: string;
  readonly publicKey: KeyObject;
  readonly v1ExpiresAtMs: number;
  readonly cookieName: string;
  readonly publicPort: number;
  readonly healthPort: number;
  readonly uiDistDir: string;
}

export interface ReadMondayConfigOptions {
  readonly readCredential?: (path: string) => string;
  readonly now?: () => number;
}

function invalid(key: string, reason: string): never {
  throw new Error('Invalid Remote Monday configuration: ' + key + ' ' + reason);
}

function requiredValue(env: Environment, key: string): string {
  const value = env[key];
  if (!value || /[\s\x00-\x1f\x7f]/u.test(value)) {
    invalid(key, 'must be nonempty and contain no whitespace or control characters');
  }
  return value;
}

function parsePort(env: Environment, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined) return fallback;
  if (!/^[0-9]+$/u.test(raw)) invalid(key, 'must be a valid TCP port');
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) invalid(key, 'must be between 0 and 65535');
  return port;
}

function readSecretFile(path: string, reader: (file: string) => string): string {
  return reader(path).trim();
}

export function readMondayServerConfig(
  env: Environment,
  options: ReadMondayConfigOptions = {},
): MondayServerConfig {
  const readCredential = options.readCredential ?? ((file: string) => readFileSync(file, 'utf8'));
  const now = options.now ?? Date.now;

  // Strip only the declared Monday keys before invoking the strict base parser.
  const baseEnv: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!mondayKeys.has(key)) baseEnv[key] = value;
  }
  const base = readRemoteConfig(baseEnv);

  // Review #9: Monday deployment requires probing PostgreSQL audit sink.
  if (base.audit.backend !== 'postgres') {
    invalid('REMOTE_AUDIT_BACKEND', 'must be postgres for Monday deployment');
  }

  const tenantId = env.REMOTE_TENANT_ID ?? 'sentropic';
  if (tenantId !== 'sentropic') invalid('REMOTE_TENANT_ID', 'must be sentropic');

  const ownerUserId = requiredValue(env, 'REMOTE_OWNER_USER_ID');
  const nodeId = requiredValue(env, 'REMOTE_PINNED_NODE_ID');
  const enrolmentRef = env.REMOTE_ENROLMENT_REF === undefined
    ? 'remote-pinned-node'
    : requiredValue(env, 'REMOTE_ENROLMENT_REF');

  const publicKeyRef = requiredValue(env, 'REMOTE_PINNED_NODE_PUBLIC_KEY_REF');
  if (!secretRefPattern.test(publicKeyRef)) {
    invalid('REMOTE_PINNED_NODE_PUBLIC_KEY_REF', 'must be a lowercase secret reference name');
  }
  const publicKeyPath = credentialDirectory + '/' + publicKeyRef;
  let publicKey: KeyObject;
  try {
    publicKey = createPublicKey(readSecretFile(publicKeyPath, readCredential));
  } catch {
    invalid('REMOTE_PINNED_NODE_PUBLIC_KEY_REF', 'must reference a valid Ed25519 public key');
  }
  if (publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') {
    invalid('REMOTE_PINNED_NODE_PUBLIC_KEY_REF', 'must be an Ed25519 public key');
  }

  const expiresRaw = requiredValue(env, 'REMOTE_V1_EXPIRES_AT');
  if (!isoUtcPattern.test(expiresRaw)) {
    invalid('REMOTE_V1_EXPIRES_AT', 'must be a canonical UTC ISO-8601 timestamp');
  }
  const v1ExpiresAtMs = Date.parse(expiresRaw);
  const normalizedRaw = expiresRaw.includes('.') ? expiresRaw : expiresRaw.replace(/Z$/u, '.000Z');
  if (!Number.isFinite(v1ExpiresAtMs) || new Date(v1ExpiresAtMs).toISOString() !== normalizedRaw) {
    invalid('REMOTE_V1_EXPIRES_AT', 'must be a valid calendar UTC ISO-8601 timestamp');
  }
  const deltaMs = v1ExpiresAtMs - now();
  if (deltaMs <= 0 || deltaMs > maxTimeboxMs) {
    invalid('REMOTE_V1_EXPIRES_AT', 'must be within the mandatory 14-day timebox');
  }

  const cookieName = env.REMOTE_COOKIE_NAME ?? '__Host-remote_session';
  if (!cookieNamePattern.test(cookieName)) {
    invalid('REMOTE_COOKIE_NAME', 'must be a __Host- cookie name');
  }

  return Object.freeze({
    base,
    tenantId: 'sentropic',
    ownerUserId,
    nodeId,
    enrolmentRef,
    publicKeyRef,
    publicKeyPath,
    publicKey,
    v1ExpiresAtMs,
    cookieName,
    publicPort: parsePort(env, 'REMOTE_PUBLIC_PORT', defaultPublicPort),
    healthPort: parsePort(env, 'REMOTE_HEALTH_PORT', defaultHealthPort),
    uiDistDir: env.REMOTE_UI_DIST_DIR ?? resolve(process.cwd(), 'dist/ui'),
  });
}

export function buildContentSecurityPolicy(publicOrigin: string): string {
  const host = new URL(publicOrigin).host;
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    `connect-src 'self' wss://${host}`,
    "frame-ancestors 'none'",
  ].join('; ');
}

function mountStaticUi(app: Hono, uiDistDir: string, publicOrigin: string): void {
  const rootDir = resolve(uiDistDir);
  const csp = buildContentSecurityPolicy(publicOrigin);

  app.get('*', async (context) => {
    const pathname = new URL(context.req.url).pathname;
    if (pathname.startsWith('/auth/') || pathname === '/auth' || pathname.startsWith('/api/')) {
      return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/u, '');
    const target = resolve(rootDir, relativePath);
    if (target !== rootDir && !target.startsWith(rootDir + sep)) {
      return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    let body: Buffer;
    try {
      body = await readFile(target);
    } catch {
      return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
    }
    const ext = extname(target).toLowerCase();
    return new Response(new Uint8Array(body), {
      status: 200,
      headers: {
        'Content-Type': contentTypes[ext] ?? 'application/octet-stream',
        'Content-Security-Policy': csp,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=300',
      },
    });
  });
}

export interface MondayRuntimeDeps {
  readonly readCredential?: (path: string) => string;
  readonly clock?: BrokerClock;
  readonly siteLoginBackend?: SiteLoginBackend;
  readonly stepUpProofSource?: StepUpProofSource;
  readonly stepUpJtiStore?: StepUpJtiStore;
  readonly stepUpGate?: StepUpGatePort;
  readonly controlStateStore?: ControlStateStore;
  readonly auditSink?: AuditSinkPort<BrokerReceipt> & { close?(): Promise<void> };
  readonly host?: string;
  readonly log?: (message: string) => void;
  readonly termInBatchMs?: number;
  readonly auditTimeoutMs?: number;
}

export interface MondayRemoteRuntime {
  readonly config: MondayServerConfig;
  readonly listeners: RemoteListeners;
  readonly trunk: StaticTrunkAdapter;
  readonly audit: BrokerAudit;
  readonly controlState: ControlStateStore;
  start(): Promise<{ readonly publicPort: number; readonly healthPort: number }>;
  stop(): Promise<void>;
}

function createAuditSink(
  config: RemoteConfig,
  readCredential: (file: string) => string,
  clock: BrokerClock,
  log: (message: string) => void,
): AuditSinkPort<BrokerReceipt> & { close?(): Promise<void> } {
  if (config.audit.backend === 'postgres') {
    const connectionString = readSecretFile(config.audit.credentialPath, readCredential);
    return new AuditPgSink<BrokerReceipt>({ connectionString, now: () => clock.now(), log });
  }
  const url = readSecretFile(config.audit.endpointPath, readCredential);
  const credential = readSecretFile(config.audit.credentialPath, readCredential);
  return new AuditHttpSink<BrokerReceipt>({ url, credential });
}

export function createMondayRemoteRuntime(
  config: MondayServerConfig,
  deps: MondayRuntimeDeps = {},
): MondayRemoteRuntime {
  const clock = deps.clock ?? systemClock;
  const readCredential = deps.readCredential ?? ((file: string) => readFileSync(file, 'utf8'));
  const log = deps.log ?? ((message: string) => { process.stderr.write(message + '\n'); });

  const auditSink = deps.auditSink ?? createAuditSink(config.base, readCredential, clock, log);
  const audit = new BrokerAudit({
    log: () => {},
    metric: () => {},
    audit: auditSink,
  });

  const dbConnectionString = !deps.stepUpJtiStore || !deps.controlStateStore
    ? readSecretFile(credentialDirectory + '/' + config.base.secretRefs.REMOTE_DB_URL_REF!, readCredential)
    : undefined;

  const jtiStore = deps.stepUpJtiStore ?? new PgStepUpJtiStore({
    connectionString: dbConnectionString,
    now: () => clock.now(),
    log,
  });
  const controlState = deps.controlStateStore ?? new PgControlStateStore({
    connectionString: dbConnectionString,
    now: () => clock.now(),
    log,
  });
  const stepUpGate = deps.stepUpGate ?? createStepUpGate({
    proofSource: deps.stepUpProofSource ?? createUnavailableStepUpProofSource(),
    jtiStore,
    clock,
  });

  const app = new Hono();
  const csp = buildContentSecurityPolicy(config.base.publicOrigin);
  let server!: ReturnType<typeof createRemoteServer>;

  const trunk = createStaticTrunkAdapter({
    meshId: config.base.meshId,
    endpoint: config.base.endpoint,
    tenantId: config.tenantId,
    userId: config.ownerUserId,
    nodeId: config.nodeId,
    enrolmentRef: config.enrolmentRef,
    publicKey: config.publicKey,
    v1ExpiresAtMs: config.v1ExpiresAtMs,
    clock,
    audit,
    controlState,
  });

  const siteLogin = createSiteLoginAdapter({
    backend: deps.siteLoginBackend,
    origin: config.base.publicOrigin,
    cookieName: config.cookieName,
    meshId: config.base.meshId,
    tenantId: config.tenantId,
    ownerUserId: config.ownerUserId,
    audit,
    onLogout: (siteSessionId) => {
      server.logout(siteSessionId);
    },
    kill: async ({ revokeKey }) => {
      server.killAll();
      await trunk.killAll({ reason: 'owner-kill', revokeKey });
      listeners.closeBrowsers(1000);
    },
  });

  const health = createRemoteHealth(config.base, {
    authority: {
      bindingCompatible: (binding) =>
        binding.meshId === config.base.meshId && binding.endpoint === config.base.endpoint,
      // Review #9: fail closed (503) when timebox expired or placeholder auth/step-up backends are active.
      isReady: async () => {
        if (clock.now() >= config.v1ExpiresAtMs) return false;
        const [loginOk, stepUpOk] = await Promise.all([
          Promise.resolve(siteLogin.isAvailable()),
          Promise.resolve(stepUpGate.isAvailable?.() ?? true),
        ]);
        return loginOk === true && stepUpOk === true;
      },
    },
    database: {
      // Review #8: verify real table presence via to_regclass(), not SELECT 1.
      schemaCompatible: async () => {
        const [jtiOk, ctlOk] = await Promise.all([
          Promise.resolve(jtiStore.schemaCompatible ? jtiStore.schemaCompatible() : jtiStore.isReady()),
          Promise.resolve(controlState.schemaCompatible()),
        ]);
        return jtiOk === true && ctlOk === true;
      },
      isReady: async () => {
        const [jtiOk, ctlOk] = await Promise.all([
          Promise.resolve(jtiStore.isReady()),
          Promise.resolve(controlState.isReady()),
        ]);
        return jtiOk === true && ctlOk === true;
      },
    },
    audit: {
      // Review #9: refuse non-probing AuditHttpSink; reflect live write-ahead audit health
      // and allow clean recovery once a fresh sink readiness probe succeeds.
      isReady: async () => {
        if (auditSink instanceof AuditHttpSink) return false;
        const sinkReady = (await auditSink.isReady()) === true;
        if (!sinkReady) return false;
        if (!server.isAuditHealthy()) server.resetAuditHealthy();
        return true;
      },
    },
    broker: {
      isAccepting: () => server.isAccepting(),
    },
  });

  const listeners = createRemoteListeners({
    app,
    audit,
    origin: config.base.publicOrigin,
    cookieName: config.cookieName,
    trunk,
    health: (request) => health.probe(request),
    host: deps.host,
  });

  // Mount popup step-up HTML and 2FA-gated recovery routes before auth wildcard fallback.
  mountControlRoutes(app, {
    origin: config.base.publicOrigin,
    meshId: config.base.meshId,
    tenantId: config.tenantId,
    keyFingerprint: trunk.keyFingerprint,
    uiDistDir: config.uiDistDir,
    csp,
    audit,
    controlState,
    stepUpGate,
    verifyOwnerSession: (request) => siteLogin.verifyOwnerSession(request),
    clock,
    auditTimeoutMs: deps.auditTimeoutMs,
  });

  server = createRemoteServer({
    root: app,
    origin: config.base.publicOrigin,
    cookieName: config.cookieName,
    siteLogin,
    browser: listeners.browserPort,
    trunk,
    audit,
    clock,
    stepUpGate,
    durableAudit: true,
    termInBatchMs: deps.termInBatchMs ?? 5,
    auditTimeoutMs: deps.auditTimeoutMs ?? 500,
    v1ExpiresAtMs: config.v1ExpiresAtMs,
    controlState,
    onAuditUnavailable: () => {
      if (auditSink instanceof AuditPgSink) auditSink.invalidateReadiness();
    },
    canMutate: async () => {
      try {
        await health.runMutation(() => true);
        return true;
      } catch {
        return false;
      }
    },
  });

  mountStaticUi(app, config.uiDistDir, config.base.publicOrigin);

  let pruneTimer: ReturnType<typeof setInterval> | undefined;
  let stopped: Promise<void> | undefined;

  return {
    config,
    listeners,
    trunk,
    audit,
    controlState,
    async start() {
      // Load persisted kill/quarantine/revoked-key state before opening listeners.
      await controlState.load().catch(() => false);
      if (jtiStore.pruneExpired) {
        pruneTimer = setInterval(() => {
          void jtiStore.pruneExpired?.().catch(() => undefined);
        }, pruneIntervalMs);
        pruneTimer.unref();
      }
      const boundHealthPort = await listeners.listenHealth(config.healthPort);
      const boundPublicPort = await listeners.listenPublic(config.publicPort);
      return { publicPort: boundPublicPort, healthPort: boundHealthPort };
    },
    stop() {
      stopped ??= (async () => {
        if (pruneTimer) {
          clearInterval(pruneTimer);
          pruneTimer = undefined;
        }
        // Review #13: stop accepting new HTTP/WS upgrades before draining active sessions.
        listeners.stopAccepting();
        await server.drain();
        trunk.close();
        await listeners.close();
        await auditSink.close?.();
        await jtiStore.close?.();
        await controlState.close?.();
      })();
      return stopped;
    },
  };
}

async function runCli(): Promise<void> {
  const config = readMondayServerConfig(process.env);
  const runtime = createMondayRemoteRuntime(config);
  const shutdown = () => {
    const hardStop = setTimeout(() => { process.exit(1); }, shutdownTimeoutMs);
    hardStop.unref();
    void runtime.stop().finally(() => {
      clearTimeout(hardStop);
      process.exit(0);
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
  await runtime.start();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void runCli().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Remote server startup failed';
    process.stderr.write(message + '\n');
    process.exit(1);
  });
}
