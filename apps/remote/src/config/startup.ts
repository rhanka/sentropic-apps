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
] as const;

const configKeys = new Set([
  'REMOTE_PUBLIC_ORIGIN',
  'REMOTE_MESH_ID',
  'REMOTE_OIDC_ISSUER',
  'REMOTE_OIDC_CLIENT_ID',
  'REMOTE_OIDC_REDIRECT_URI',
  'REMOTE_MAX_ENROLMENT_AGE_DAYS',
  'REMOTE_EDGE_CLIENT_IP_MODE',
  'REMOTE_AUDIT_BACKEND',
  ...secretReferenceKeys,
]);

/**
 * Only the active backend's audit references are optional. The five other
 * references are always required and always populated below.
 */
const auditSecretReferenceKeys = [
  'REMOTE_AUDIT_APPEND_URL_REF',
  'REMOTE_AUDIT_APPEND_CREDENTIAL_REF',
  'REMOTE_AUDIT_DB_URL_REF',
] as const;

type SecretReferences = Readonly<
  Required<Record<Exclude<(typeof secretReferenceKeys)[number], (typeof auditSecretReferenceKeys)[number]>, string>>
  & Partial<Record<(typeof auditSecretReferenceKeys)[number], string>>
>;

/** The deployment uses PostgreSQL; the code supports both append transports. */
export type AuditBackend = 'postgres' | 'http';

/**
 * Every credential is read from its own file under the mounted credentials
 * directory. The file is named by the env key (the projected Secret item
 * `path`), not by the `*_REF` value, which is the Secret name and may be
 * shared across several credentials (see `credentialPath`).
 */
export const credentialDirectory = '/run/remote/credentials';

export interface RemoteAuthorityBinding {
  readonly serviceId: 'remote';
  readonly meshId: 'remote-preprod' | 'remote-prod';
  readonly endpoint: string;
}

interface AuditBindingBase {
  /** Absolute path of the file holding the credential (projected item `path`). */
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
  readonly publicOrigin: string;
  readonly oidcIssuer: string;
  readonly oidcClientId: string;
  readonly oidcRedirectUri: string;
  readonly maxEnrolmentAgeDays: number;
  readonly edgeClientIpMode: 'unavailable';
  readonly audit: AuditBinding;
  readonly secretRefs: SecretReferences;
}

const secretReferenceName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

/** Only the active backend's references are required; see `readAuditBinding`. */
const auditBackendKeys = new Set<string>(auditSecretReferenceKeys);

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

/**
 * The file a reference points at is named by the env key (strip `_REF`),
 * matching the projected Secret item `path` in the manifests. The `*_REF`
 * value is the Secret name: several credentials may share one Secret, so the
 * file name must never be the value. The two HTTP paths are therefore
 * distinct (`REMOTE_AUDIT_APPEND_URL` vs `REMOTE_AUDIT_APPEND_CREDENTIAL`)
 * even when both references name the same Secret.
 */
function credentialPath(env: Environment, key: (typeof secretReferenceKeys)[number]): string {
  requiredName(env, key);
  return credentialDirectory + '/' + (key.endsWith('_REF') ? key.slice(0, -4) : key);
}

export function readRemoteConfig(env: Environment): RemoteConfig {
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

  const ownKeys = audit.backend === 'postgres'
    ? new Set<string>(['REMOTE_AUDIT_DB_URL_REF'])
    : new Set<string>(['REMOTE_AUDIT_APPEND_URL_REF', 'REMOTE_AUDIT_APPEND_CREDENTIAL_REF']);
  const secretRefs: Record<string, string> = {};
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
    publicOrigin,
    oidcIssuer,
    oidcClientId: required(env, 'REMOTE_OIDC_CLIENT_ID'),
    oidcRedirectUri,
    maxEnrolmentAgeDays,
    edgeClientIpMode,
    audit,
    secretRefs: Object.freeze(secretRefs) as SecretReferences,
  });
}
