import type { RemoteHealthChecks } from '../../../src/health/probes.ts';
import type { AuditSinkPort } from '../../../src/ports/remote.ts';

export const preprodConfig = {
  REMOTE_PUBLIC_ORIGIN: 'https://preprod.remote.sent-tech.ca',
  REMOTE_MESH_ID: 'remote-preprod',
  REMOTE_OIDC_ISSUER: 'https://identity.example.org/remote',
  REMOTE_OIDC_CLIENT_ID: 'remote-preprod',
  REMOTE_OIDC_REDIRECT_URI: 'https://preprod.remote.sent-tech.ca/auth/callback',
  REMOTE_OIDC_CLIENT_SECRET_REF: 'preprod-oidc',
  REMOTE_SESSION_KEY_REF: 'preprod-session',
  REMOTE_REFRESH_NONCE_KEY_REF: 'preprod-refresh',
  REMOTE_DB_URL_REF: 'preprod-app-db',
  REMOTE_DB_MIGRATION_URL_REF: 'preprod-migration-db',
  REMOTE_AUDIT_BACKEND: 'http',
  // One Secret name for every audit credential, as in the manifests: the
  // `*_REF` value is the Secret name, not the file name.
  REMOTE_AUDIT_APPEND_URL_REF: 'remote-audit',
  REMOTE_AUDIT_APPEND_CREDENTIAL_REF: 'remote-audit',
  REMOTE_AUDIT_DB_URL_REF: 'remote-audit',
};

export function activationFixture() {
  const state = {
    authorityEndpoint: 'wss://preprod.remote.sent-tech.ca/trunk/v1',
    schemaCompatible: true,
    authorityReady: true,
    databaseReady: true,
    accepting: true,
    audit: 'ready' as 'ready' | 'unavailable' | 'broken',
  };
  const receipts: string[] = [];
  const audit: AuditSinkPort<string> = {
    async isReady() {
      if (state.audit === 'broken') throw new Error('sink transport failure');
      return state.audit === 'ready';
    },
    async append(receipt) {
      if (state.audit !== 'ready') throw new Error('sink transport failure');
      receipts.push(receipt);
    },
  };
  return {
    state,
    receipts,
    checks: {
      authority: {
        bindingCompatible: ({ serviceId, meshId, endpoint }) =>
          serviceId === 'remote' && meshId === 'remote-preprod' && endpoint === state.authorityEndpoint,
        isReady: async () => state.authorityReady,
      },
      database: {
        schemaCompatible: async () => state.schemaCompatible,
        isReady: async () => state.databaseReady,
      },
      audit,
      broker: { isAccepting: () => state.accepting },
    } satisfies RemoteHealthChecks,
  };
}
