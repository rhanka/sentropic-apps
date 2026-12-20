import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SHA256_DIGEST } from './parse-receipt.mjs';

export const ALLOWED_PROFILES = Object.freeze(['upstream', 'sentropic-patched']);
export const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
export const REPOSITORY_REF = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/;
export const PLATFORM_REF = /^[a-z0-9]+\/[a-z0-9]+(?:\/[a-z0-9]+)?$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key.startsWith('--')) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args[key.slice(2)] = next;
        i += 1;
      } else {
        args[key.slice(2)] = 'true';
      }
    }
  }
  return args;
}

function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const match = SEMVER.exec(value);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    throw new Error(`Invalid semver comparison: ${String(a)} vs ${String(b)}`);
  }
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

/**
 * Parse and validate rhanka/sentropic `.security/trivy-toolchain.json` (schema 1).
 * Fails closed on missing/malformed fields, unknown profile, unsupported schema,
 * version below minimumVersion, unadmitted sentropic-patched candidates, or
 * missing/invalid digests for the selected profile.
 *
 * Uses `${repository}@${manifestDigest}` with `--platform ${platform}` to mirror
 * rhanka/sentropic `scripts/security/daily/trivy.mjs`.
 */
export function parseTrivyToolchain(raw) {
  if (!isPlainObject(raw)) {
    throw new Error('trivy-toolchain.json must be a JSON object');
  }

  if (raw.schema !== 1) {
    throw new Error(`Unsupported trivy-toolchain schema: expected 1, got ${JSON.stringify(raw.schema)}`);
  }

  const profile = raw.profile;
  if (!ALLOWED_PROFILES.includes(profile)) {
    throw new Error(`Invalid trivy-toolchain profile: ${JSON.stringify(profile)}`);
  }

  const version = raw.version;
  const minimumVersion = raw.minimumVersion;
  if (!parseSemver(version)) {
    throw new Error(`Invalid or missing trivy-toolchain version: ${JSON.stringify(version)}`);
  }
  if (!parseSemver(minimumVersion)) {
    throw new Error(`Invalid or missing trivy-toolchain minimumVersion: ${JSON.stringify(minimumVersion)}`);
  }
  if (compareSemver(version, minimumVersion) < 0) {
    throw new Error(`Trivy version ${version} is below minimumVersion ${minimumVersion}`);
  }

  const platform = raw.platform;
  if (typeof platform !== 'string' || !PLATFORM_REF.test(platform)) {
    throw new Error(`Invalid or missing trivy-toolchain platform: ${JSON.stringify(platform)}`);
  }

  if (!isPlainObject(raw.publishers)) {
    throw new Error('Missing trivy-toolchain publishers object');
  }
  const publisher = raw.publishers[profile];
  if (!isPlainObject(publisher)) {
    throw new Error(`Missing publisher entry for selected profile: ${profile}`);
  }

  const repository = raw.repository;
  if (typeof repository !== 'string' || !REPOSITORY_REF.test(repository)) {
    throw new Error(`Invalid or missing trivy-toolchain repository: ${JSON.stringify(repository)}`);
  }
  if (typeof publisher.repository !== 'string' || !REPOSITORY_REF.test(publisher.repository)) {
    throw new Error(`Invalid or missing publisher repository for profile ${profile}: ${JSON.stringify(publisher.repository)}`);
  }
  if (repository !== publisher.repository) {
    throw new Error(
      `trivy-toolchain repository mismatch for profile ${profile}: top-level ${repository} !== publisher ${publisher.repository}`,
    );
  }

  if (!isPlainObject(raw.signature)) {
    throw new Error('Missing trivy-toolchain signature object');
  }
  if (!isPlainObject(publisher.signature)) {
    throw new Error(`Missing publisher signature object for profile ${profile}`);
  }
  if (!isNonEmptyString(raw.signature.issuer) || !isNonEmptyString(raw.signature.identity)) {
    throw new Error('trivy-toolchain signature must define non-empty issuer and identity');
  }
  if (
    raw.signature.issuer !== publisher.signature.issuer
    || raw.signature.identity !== publisher.signature.identity
  ) {
    throw new Error(`trivy-toolchain signature mismatch for profile ${profile}`);
  }

  const digestFields = ['indexDigest', 'manifestDigest', 'configDigest'];
  const digests = {};

  if (profile === 'sentropic-patched') {
    if (publisher.qualified !== true) {
      throw new Error('sentropic-patched scanner profile is not qualified');
    }
    for (const field of digestFields) {
      const pubDigest = publisher[field];
      if (typeof pubDigest !== 'string' || !SHA256_DIGEST.test(pubDigest)) {
        throw new Error(`Missing or invalid ${field} for profile ${profile}: ${JSON.stringify(pubDigest)}`);
      }
      if (raw[field] !== undefined && raw[field] !== pubDigest) {
        throw new Error(
          `trivy-toolchain ${field} mismatch for profile ${profile}: top-level ${String(raw[field])} !== publisher ${pubDigest}`,
        );
      }
      digests[field] = pubDigest;
    }
  } else {
    for (const field of digestFields) {
      const topDigest = raw[field];
      if (typeof topDigest !== 'string' || !SHA256_DIGEST.test(topDigest)) {
        throw new Error(`Missing or invalid ${field} for profile ${profile}: ${JSON.stringify(topDigest)}`);
      }
      if (publisher[field] !== undefined && publisher[field] !== topDigest) {
        throw new Error(
          `trivy-toolchain ${field} mismatch for profile ${profile}: top-level ${topDigest} !== publisher ${String(publisher[field])}`,
        );
      }
      digests[field] = topDigest;
    }
  }

  if (raw.signature.requirePlatformSignature !== undefined && typeof raw.signature.requirePlatformSignature !== 'boolean') {
    throw new Error('trivy-toolchain signature.requirePlatformSignature must be a boolean');
  }

  const scannerImage = `${repository}@${digests.manifestDigest}`;
  const indexImage = `${repository}@${digests.indexDigest}`;

  return {
    schema: 1,
    profile,
    version,
    minimumVersion,
    repository,
    platform,
    indexDigest: digests.indexDigest,
    manifestDigest: digests.manifestDigest,
    configDigest: digests.configDigest,
    scannerImage,
    indexImage,
    signature: {
      issuer: raw.signature.issuer,
      identity: raw.signature.identity,
      requirePlatformSignature: raw.signature.requirePlatformSignature === true,
      verifierAdmitted: raw.signature.verifierAdmitted === true,
      contentAdmitted: raw.signature.contentAdmitted === true,
    },
  };
}

export function loadTrivyToolchain(filePath) {
  if (!isNonEmptyString(filePath) || !existsSync(filePath)) {
    throw new Error(`trivy-toolchain.json not found: ${String(filePath)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    throw new Error(`Failed to parse trivy-toolchain.json (${filePath}): ${error.message}`);
  }
  return parseTrivyToolchain(parsed);
}

function main(argv) {
  const args = parseArgs(argv);
  if (!args.toolchain) {
    process.stderr.write(
      'Usage: parse-trivy-toolchain.mjs --toolchain <trivy-toolchain.json> [--out <resolved.json>] [--github-output <path>]\n',
    );
    process.exit(2);
  }

  const result = loadTrivyToolchain(args.toolchain);
  const json = `${JSON.stringify(result, null, 2)}\n`;
  if (args.out) {
    mkdirSync(dirname(args.out), { recursive: true });
    writeFileSync(args.out, json);
  }
  if (args['github-output']) {
    const lines = [
      `scanner_image=${result.scannerImage}`,
      `index_image=${result.indexImage}`,
      `platform=${result.platform}`,
      `profile=${result.profile}`,
      `version=${result.version}`,
      `index_digest=${result.indexDigest}`,
      `manifest_digest=${result.manifestDigest}`,
      `verifier_admitted=${String(result.signature.verifierAdmitted)}`,
    ];
    appendFileSync(args['github-output'], `${lines.join('\n')}\n`);
  }
  process.stdout.write(json);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
