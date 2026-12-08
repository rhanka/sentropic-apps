// Each fixture changes one field or adds one object to an otherwise valid render.
export const negativeFixtures = [
  {
    violation: 'replicas must equal 1',
    change: ({ deployment }) => { deployment.spec.replicas = 2; },
  },
  {
    violation: 'HPA is forbidden',
    change: ({ resources, deployment }) => {
      resources.push({
        apiVersion: 'autoscaling/v2',
        kind: 'HorizontalPodAutoscaler',
        metadata: { name: 'remote', namespace: deployment.metadata.namespace },
        spec: {
          scaleTargetRef: { apiVersion: 'apps/v1', kind: 'Deployment', name: 'remote' },
          minReplicas: 1,
          maxReplicas: 2,
        },
      });
    },
  },
  {
    violation: 'Service cannot expose port 9090',
    change: ({ service }) => { service.spec.ports.push({ name: 'admin', port: 80, targetPort: 'health' }); },
  },
  {
    violation: 'the site-login allowlist must include the tier owner',
    change: ({ config }) => { config.data.REMOTE_AUTH_ALLOWED_USER_IDS = 'someone-else'; },
  },
  {
    violation: 'the step-up return paths must include the done page',
    change: ({ config }) => { config.data.REMOTE_AUTH_ALLOWED_STEP_UP_RETURN_PATHS = '/elsewhere'; },
  },
  {
    violation: 'the OIDC redirect must equal the tier origin callback',
    change: ({ config }) => { config.data.REMOTE_OIDC_REDIRECT_URI = 'https://remote.sent-tech.ca/auth/callback'; },
  },
  {
    violation: 'MMDB is forbidden',
    change: ({ config }) => { config.data.REMOTE_GEOIP_FILE = '/opt/remote/asn.mmdb'; },
  },
  {
    violation: 'anomaly salt is forbidden',
    change: ({ config }) => { config.data.REMOTE_ANOMALY_HASH_SALT_REF = 'forbidden-salt'; },
  },
  {
    violation: 'missing REMOTE_REFRESH_NONCE_KEY binding',
    change: ({ deployment }) => {
      const sources = deployment.spec.template.spec.volumes[0].projected.sources;
      deployment.spec.template.spec.volumes[0].projected.sources =
        sources.filter(({ secret }) => secret.name !== 'remote-refresh');
    },
  },
  {
    violation: 'the schema-owning migration credential must not be mounted on the app pod',
    change: ({ deployment }) => {
      const pod = deployment.spec.template.spec;
      pod.volumes[0].projected.sources.push({
        secret: {
          name: 'remote-db-migration',
          items: [{ key: 'REMOTE_DB_MIGRATION_URL', path: 'REMOTE_DB_MIGRATION_URL' }],
        },
      });
      pod.containers[0].env.push({ name: 'REMOTE_DB_MIGRATION_URL_REF', value: 'remote-db-migration' });
    },
  },
  {
    // Any key, optional or not: the migration Secret name alone is rejected.
    violation: 'the schema-owning migration credential must not be mounted on the app pod',
    change: ({ deployment }) => {
      deployment.spec.template.spec.volumes[0].projected.sources.push({
        secret: {
          name: 'remote-db-migration',
          optional: true,
          items: [{ key: 'OTHER_KEY', path: 'other' }],
        },
      });
    },
  },
  {
    // The postgres DSN projection must not be optional.
    violation: 'missing REMOTE_AUDIT_DB_URL binding',
    change: ({ deployment }) => {
      const sources = deployment.spec.template.spec.volumes[0].projected.sources;
      const audit = sources.find(({ secret }) => secret.name === 'remote-audit');
      audit.secret.items.find(({ key }) => key === 'REMOTE_AUDIT_DB_URL').optional = true;
    },
  },
  {
    // The postgres DSN must come from the Secret the env reference names.
    violation: 'missing REMOTE_AUDIT_DB_URL binding',
    change: ({ deployment }) => {
      const sources = deployment.spec.template.spec.volumes[0].projected.sources;
      const audit = sources.find(({ secret }) => secret.name === 'remote-audit');
      const index = audit.secret.items.findIndex(({ key }) => key === 'REMOTE_AUDIT_DB_URL');
      sources.push({ secret: { name: 'remote-audit-dsn', items: audit.secret.items.splice(index, 1) } });
    },
  },
  {
    violation: 'forbidden namespace sentropic',
    change: ({ service }) => { service.metadata.namespace = 'sentropic'; },
  },
  {
    violation: 'image must use the staged digest placeholder',
    change: ({ deployment }) => {
      deployment.spec.template.spec.containers[0].image =
        'ghcr.io/rhanka/sentropic-apps-remote@sha256:' + '1'.repeat(64);
    },
  },
  {
    violation: 'enrolment age must be 90 days',
    change: ({ deployment }) => {
      deployment.spec.template.spec.containers[0].env
        .find(({ name }) => name === 'REMOTE_MAX_ENROLMENT_AGE_DAYS').value = '91';
    },
  },
  {
    violation: 'termination grace must be between 1 and 30 seconds',
    change: ({ deployment }) => { deployment.spec.template.spec.terminationGracePeriodSeconds = 3600; },
  },
  {
    violation: 'resource budget must match the platform request',
    change: ({ deployment }) => { deployment.spec.template.spec.containers[0].resources.limits.memory = '8Gi'; },
  },
];
