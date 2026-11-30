export const tiers = {
  preprod: {
    namespace: 'sentropic-preprod',
    workload: 'pages',
    servicePort: 8080,
    site: 'preprod.pages.sent-tech.ca',
    raw: 'preprod.pages-raw.sent-tech.ca',
    issuer: 'https://preprod.auth.sent-tech.ca',
    siteTls: 'pages-preprod-site-tls',
    rawTls: 'pages-preprod-raw-tls',
  },
  prod: {
    namespace: 'sentropic',
    workload: 'pages-static',
    servicePort: 80,
    site: 'pages.sent-tech.ca',
    raw: 'pages-raw.sent-tech.ca',
    issuer: 'https://auth.sent-tech.ca',
    siteTls: 'pages-static-tls',
    rawTls: 'pages-raw-tls',
  },
};

export const secretKeys = {
  'pages-session': ['SESSION_ENCRYPTION_KEY', 'READER_TICKET_HMAC_KEY'],
  'pages-s3-writer': ['S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET', 'S3_WRITER_ACCESS_KEY', 'S3_WRITER_SECRET_KEY'],
  'pages-s3-reader': ['S3_READER_ACCESS_KEY', 'S3_READER_SECRET_KEY'],
  'pages-admin': ['ADMIN_EMAILS'],
};

export const uuid = '8c852bd1-1468-4de4-bbde-b35b09f89bd1';
export const rawPermissions = 'publickey-credentials-get=(), publickey-credentials-create=()';
