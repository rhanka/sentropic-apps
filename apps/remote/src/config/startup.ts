import { remoteMounts } from '../ports/remote.ts';

type Environment = Readonly<Record<string, string | undefined>>;

const secretReferenceKeys = [
  'REMOTE_OIDC_CLIENT_SECRET_REF',
  'REMOTE_SESSION_KEY_REF',
  'REMOTE_REFRESH_NONCE_KEY_REF',
  'REMOTE_DB_URL_REF',
  'REMOTE_DB_MIGRATION_URL_REF',
  'REMOTE_AUDIT_APPEND_URL_REF',
  'REMOTE_AUDIT_APPEND_CREDENTIAL_REF',
  'REMOTE_AUDIT_DB_URL_REF',
  'REMOTE_PINNED_NODE_PUBLIC_KEY_REF',
] as const;

const configKeys = new Set([
  'REMOTE_PUBLIC_ORIGIN',
  'REMOTE_MESH_ID',
  'REMOTE_TENANT_ID',
  'REMOTE_OWNER_USER_ID',
  'REMOTE_PINNED_NODE_ID',
  'REMOTE_V1_EXPIRES_AT',
  'REMOTE_OIDC_ISSUER',
  'REMOTE_OIDC_CLIENT_ID',
  'REMOTE_OIDC_REDIRECT_URI',
  'REMOTE_MAX_ENROLMENT_AGE_DAYS',
  'REMOTE_MAX_STEP_UP_PROOF_AGE',
  'REMOTE_EDGE_CLIENT_IP_MODE',
  'REMOTE_AUDIT_BACKEND',
  ...secretReferenceKeys,
]);

/**
 * Only the active backend's references are required. The other backend's
 * references stay optional and are ignored when supplied, so a deployment can
 * carry both without the inactive one failing startup.
 */
type SecretReferences = Readonly<Partial<Record<(typeof secretReferenceKeys)[number], string>>>;

/** The deployment uses PostgreSQL; the code supports both append transports. */
export type AuditBackend = 'postgres' | 'http';

/**
 * Every credential is read from its own file under the mounted credentials
 * directory, addressed by the secret reference name.
 */
export const credentialDirectory = '/run/remote/credentials';

export interface RemoteAuthorityBinding {
  readonly serviceId: 'remote';
  readonly meshId: 'remote-preprod' | 'remote-prod';
  readonly endpoint: string;
}

interface AuditBindingBase {
  /** Absolute path of the file holding the credential named by the `*_REF`. */
  readonly credentialPath: string;
}

export interface AuditPostgresBinding extends AuditBindingBase {
  readonly backend: 'postgres';
  /** File holding the DSN of the append-only writer role. */
  readonly credentialRef: 'REMOTE_AUDIT_DB_URL_REF';
}

export interface AuditHttpBinding extends AuditBindingBase {
  readonly backend: 'http';
  readonly endpointRef: 'REMOTE_AUDIT_APPEND_URL_REF';
  readonly endpointPath: string;
  readonly credentialRef: 'REMOTE_AUDIT_APPEND_CREDENTIAL_REF';
}

export type AuditBinding = AuditPostgresBinding | AuditHttpBinding;

export interface RemoteConfig extends RemoteAuthorityBinding {
  readonly tenantId: 'sentropic';
  readonly publicOrigin: string;
  readonly oidcIssuer: string;
  readonly oidcClientId: string;
  readonly oidcRedirectUri: string;
  readonly ownerUserId: string;
  readonly pinnedNodeId: string;
  readonly v1ExpiresAt: string;
  readonly v1ExpiresAtMs: number;
  readonly maxEnrolmentAgeDays: number;
  readonly maxStepUpProofAge: number;
  readonly edgeClientIpMode: 'unavailable';
  readonly audit: AuditBinding;
  readonly secretRefs: SecretReferences;
}

const secretReferenceName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

/** Only the active backend's references are required; see `readAuditBinding`. */
const auditBackendKeys = new Set([
  'REMOTE_AUDIT_DB_URL_REF',
  'REMOTE_AUDIT_APPEND_URL_REF',
  'REMOTE_AUDIT_APPEND_CREDENTIAL_REF',
]);

function invalid(key: string, reason: string): never {
  throw new Error('Invalid Remote configuration: ' + key + ' ' + reason);
}

function required(env: Environment, key: string): string {
  const value = env[key];
  if (!value || /[\s\x00-\x1f\x7f]/u.test(value)) {
    invalid(key, 'must be nonempty and contain no whitespace or control characters');
  }
  return value;
}

function httpsUrl(value: string, key: string): URL {
  const url = URL.parse(value);
  if (!value.startsWith('https://') || /[\\?#]/u.test(value) ||
      !url || url.username || url.password ||
      (value !== url.href && value + '/' !== url.href)) {
    invalid(key, 'must be a canonical HTTPS URL without credentials, query, or fragment');
  }
  return url;
}

/**
 * The audit backend is required and has no default: an absent or unknown value
 * fails closed at startup rather than falling back to a weaker trail. Only the
 * refs of the selected backend are read, so the inactive backend's refs cannot
 * fail an otherwise valid startup.
 */
function readAuditBinding(env: Environment): AuditBinding {
  const backend = required(env, 'REMOTE_AUDIT_BACKEND');
  if (backend === 'postgres') {
    return Object.freeze({
      backend: 'postgres',
      credentialRef: 'REMOTE_AUDIT_DB_URL_REF',
      credentialPath: credentialPath(env, 'REMOTE_AUDIT_DB_URL_REF'),
    });
  }
  if (backend === 'http') {
    return Object.freeze({
      backend: 'http',
      endpointRef: 'REMOTE_AUDIT_APPEND_URL_REF',
      endpointPath: credentialPath(env, 'REMOTE_AUDIT_APPEND_URL_REF'),
      credentialRef: 'REMOTE_AUDIT_APPEND_CREDENTIAL_REF',
      credentialPath: credentialPath(env, 'REMOTE_AUDIT_APPEND_CREDENTIAL_REF'),
    });
  }
  invalid('REMOTE_AUDIT_BACKEND', 'must be postgres or http');
}

/** A reference name resolves to one file under the credentials directory. */
function requiredName(env: Environment, key: (typeof secretReferenceKeys)[number]): string {
  const name = required(env, key);
  if (!secretReferenceName.test(name)) {
    invalid(key, 'must be a lowercase secret reference name');
  }
  return name;
}

function credentialPath(env: Environment, key: (typeof secretReferenceKeys)[number]): string {
  return credentialDirectory + '/' + requiredName(env, key);
}

/** The platform tenant. The app never reuses its own name or the owner's. */
const tenantId = 'sentropic';

/** Monday Option A compensation: the v1 deadline never exceeds 14 days. */
const maxTimeboxMs = 14 * 86_400_000;

const pinnedNodeId = /^[A-Za-z0-9._-]{1,36}$/u;
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/u;
const uuidSubject = /^[0-9A-Za-z][0-9A-Za-z._:@-]{0,63}$/u;

/**
 * Option B: a step-up proof is accepted for a bounded window. The table
 * `remote.step_up_jti` records each consumed proof until it expires.
 */
function readMaxStepUpProofAge(env: Environment): number {
  const age = env.REMOTE_MAX_STEP_UP_PROOF_AGE ?? '300';
  const seconds = Number(age);
  if (!/^[0-9]+$/u.test(age) || seconds < 60 || seconds > 600) {
    invalid('REMOTE_MAX_STEP_UP_PROOF_AGE', 'must be a whole number of seconds from 60 to 600');
  }
  return seconds;
}

/**
 * The single owner allowlist and the pinned node the lot is scoped to. Both are
 * configuration, never credentials: the public key itself stays a secret file.
 */
function readMondayScope(env: Environment): { ownerUserId: string; pinnedNodeId: string } {
  const tenant = env.REMOTE_TENANT_ID ?? tenantId;
  if (tenant !== tenantId) {
    invalid('REMOTE_TENANT_ID', 'must be ' + tenantId);
  }
  const owner = required(env, 'REMOTE_OWNER_USER_ID');
  if (!uuidSubject.test(owner)) {
    invalid('REMOTE_OWNER_USER_ID', 'must be a subject identifier');
  }
  const node = required(env, 'REMOTE_PINNED_NODE_ID');
  if (!pinnedNodeId.test(node)) {
    invalid('REMOTE_PINNED_NODE_ID', 'must be 1 to 36 ASCII letters, digits, dots, dashes or underscores');
  }
  return { ownerUserId: owner, pinnedNodeId: node };
}

/**
 * The v1 deadline is read once, at startup, and fails closed: a missing,
 * malformed, already-passed or too-distant deadline refuses to boot rather than
 * extending the timebox at runtime.
 */
function readV1Timebox(env: Environment, now: number): { v1ExpiresAt: string; v1ExpiresAtMs: number } {
  const value = required(env, 'REMOTE_V1_EXPIRES_AT');
  const expiresAt = utcTimestamp.test(value) ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(expiresAt)) {
    invalid('REMOTE_V1_EXPIRES_AT', 'must be a UTC ISO-8601 timestamp');
  }
  const remaining = expiresAt - now;
  if (remaining <= 0 || remaining > maxTimeboxMs) {
    invalid('REMOTE_V1_EXPIRES_AT', 'must be in the future and at most 14 days ahead');
  }
  return { v1ExpiresAt: value, v1ExpiresAtMs: expiresAt };
}

export interface StartupOptions {
  /** Injectable only for tests; production reads the system clock. */
  readonly now?: number;
}

export function readRemoteConfig(env: Environment, options: StartupOptions = {}): RemoteConfig {
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined &&
        (key === 'TRUSTED_PROXY_CIDRS' || (key.startsWith('REMOTE_') && !configKeys.has(key)))) {
      invalid(key, 'is unsupported');
    }
  }

  const meshId = required(env, 'REMOTE_MESH_ID');
  if (meshId !== 'remote-preprod' && meshId !== 'remote-prod') {
    invalid('REMOTE_MESH_ID', 'must identify the preprod or prod mesh');
  }
  const publicOrigin = required(env, 'REMOTE_PUBLIC_ORIGIN');
  const expectedOrigin = meshId === 'remote-preprod'
    ? 'https://preprod.remote.sent-tech.ca'
    : 'https://remote.sent-tech.ca';
  if (publicOrigin !== expectedOrigin) {
    invalid('REMOTE_PUBLIC_ORIGIN', 'must match the origin for REMOTE_MESH_ID');
  }

  const oidcIssuer = required(env, 'REMOTE_OIDC_ISSUER');
  httpsUrl(oidcIssuer, 'REMOTE_OIDC_ISSUER');
  const oidcRedirectUri = required(env, 'REMOTE_OIDC_REDIRECT_URI');
  const redirect = httpsUrl(oidcRedirectUri, 'REMOTE_OIDC_REDIRECT_URI');
  if (redirect.href !== oidcRedirectUri || redirect.origin !== publicOrigin ||
      !redirect.pathname.startsWith(remoteMounts.siteLogin.path + '/') ||
      redirect.pathname === remoteMounts.siteLogin.stepUp.path) {
    invalid('REMOTE_OIDC_REDIRECT_URI', 'must identify a canonical callback under the tier login mount');
  }

  const age = env.REMOTE_MAX_ENROLMENT_AGE_DAYS ?? '90';
  const maxEnrolmentAgeDays = Number(age);
  if (!/^[0-9]+$/u.test(age) || maxEnrolmentAgeDays < 7 || maxEnrolmentAgeDays > 365) {
    invalid('REMOTE_MAX_ENROLMENT_AGE_DAYS', 'must be a whole number from 7 to 365');
  }
  const edgeClientIpMode = env.REMOTE_EDGE_CLIENT_IP_MODE ?? 'unavailable';
  if (edgeClientIpMode !== 'unavailable') {
    invalid('REMOTE_EDGE_CLIENT_IP_MODE', 'must be unavailable');
  }

  const audit = readAuditBinding(env);

  // Monday v1 scope: one tenant, one owner, one pinned node and a bounded
  // deadline, all validated before any credential reference is resolved.
  const { ownerUserId, pinnedNodeId: pinnedNode } = readMondayScope(env);
  const { v1ExpiresAt, v1ExpiresAtMs } = readV1Timebox(env, options.now ?? Date.now());
  const maxStepUpProofAge = readMaxStepUpProofAge(env);

  const ownKeys = audit.backend === 'postgres'
    ? new Set<string>(['REMOTE_AUDIT_DB_URL_REF'])
    : new Set<string>(['REMOTE_AUDIT_APPEND_URL_REF', 'REMOTE_AUDIT_APPEND_CREDENTIAL_REF']);
  const secretRefs: Partial<Record<(typeof secretReferenceKeys)[number], string>> = {};
  for (const key of secretReferenceKeys) {
    if (auditBackendKeys.has(key) && !ownKeys.has(key)) {
      // The inactive backend's refs are optional and enter no binding.
      const ignored = env[key];
      if (ignored !== undefined && !secretReferenceName.test(ignored)) {
        invalid(key, 'must be a lowercase secret reference name when supplied');
      }
      continue;
    }
    secretRefs[key] = requiredName(env, key);
  }

  return Object.freeze({
    serviceId: 'remote',
    meshId,
    endpoint: 'wss://' + new URL(publicOrigin).host + remoteMounts.trunk,
    tenantId,
    publicOrigin,
    oidcIssuer,
    oidcClientId: required(env, 'REMOTE_OIDC_CLIENT_ID'),
    oidcRedirectUri,
    ownerUserId,
    pinnedNodeId: pinnedNode,
    v1ExpiresAt,
    v1ExpiresAtMs,
    maxEnrolmentAgeDays,
    maxStepUpProofAge,
    edgeClientIpMode,
    audit,
    secretRefs: Object.freeze(secretRefs),
  });
}
