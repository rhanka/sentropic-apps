import { execFileSync } from 'node:child_process';
import { chmodSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Matches apps/sentropic-legacy/deploy/k8s/base/70-pgbackup-cronjob.yaml:
//   image: peakcom/s5cmd:v2.2.2@sha256:6e551552f7c6ffde461e3cfe6fab82cd3345b574bd256193194081fd9022da4a
//   upload key: s3://$S3_BUCKET/<db>/<YYYYMMDDTHHMMSSZ>.sql.gz (schedule "45 3 * * *", America/Toronto)
export const S5CMD_IMAGE =
  'peakcom/s5cmd:v2.2.2@sha256:6e551552f7c6ffde461e3cfe6fab82cd3345b574bd256193194081fd9022da4a';
export const DEFAULT_MAX_AGE_HOURS = 36;
export const BACKUP_OBJECT_RE = /^(?:.+\/)?(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.(sql\.gz|dump)$/;

/**
 * Parse a timestamp embedded in a 70-pgbackup-cronjob.yaml object key (YYYYMMDDTHHMMSSZ).
 */
export function parseBackupTimestamp(key) {
  const match = BACKUP_OBJECT_RE.exec(key);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, format] = match;
  const iso = `${year}-${month}-${day}T${hour}:${minute}:${second}Z`;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return { ms, iso, format };
}

/**
 * Parse `s5cmd ls` text output lines:
 *   2026/12/19 02:15:12            123456  app/20261219T021500Z.sql.gz
 */
export function parseS5cmdListing(output) {
  const entries = [];
  for (const rawLine of String(output ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('DIR ')) continue;
    const match = /^(\d{4})\/(\d{2})\/(\d{2})\s+(\d{2}:\d{2}:\d{2})\s+(\d+)\s+(\S+)$/.exec(line);
    if (!match) continue;
    const [, year, month, day, time, sizeText, key] = match;
    const size = Number(sizeText);
    const listedIso = `${year}-${month}-${day}T${time}Z`;
    const listedMs = Date.parse(listedIso);
    const keyInfo = parseBackupTimestamp(key);
    if (!keyInfo || !Number.isFinite(listedMs)) continue;
    entries.push({
      key,
      size,
      format: keyInfo.format,
      timestampMs: keyInfo.ms,
      timestampIso: keyInfo.iso,
      lastModifiedMs: listedMs,
      lastModifiedIso: listedIso,
    });
  }
  return entries;
}

/**
 * Pick the newest valid backup object and enforce non-zero size and freshness SLA.
 */
export function selectLatestBackup(entries, options = {}) {
  const { nowMs = Date.now(), maxAgeHours = DEFAULT_MAX_AGE_HOURS, rawListing = '' } = options;
  if (!Array.isArray(entries) || entries.length === 0) {
    const sample = String(rawListing)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 3)
      .join(' | ');
    const detail = sample ? ` (unmatched s5cmd output sample: ${sample})` : '';
    throw new Error(`No matching backup objects found${detail}`);
  }
  if (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0) {
    throw new Error(`Invalid maxAgeHours: ${String(maxAgeHours)}`);
  }

  const sorted = [...entries].sort((a, b) => b.timestampMs - a.timestampMs);
  const newest = sorted[0];

  if (!Number.isFinite(newest.size) || newest.size <= 0) {
    throw new Error(`Latest backup ${newest.key} is empty (size=${newest.size})`);
  }

  const ageHours = (nowMs - newest.timestampMs) / 3_600_000;
  if (ageHours < -1) {
    throw new Error(`Latest backup ${newest.key} is in the future (${newest.timestampIso})`);
  }
  if (ageHours > maxAgeHours) {
    throw new Error(
      `Latest backup ${newest.key} is stale: ${ageHours.toFixed(1)}h old (max ${maxAgeHours}h)`,
    );
  }

  return {
    ...newest,
    ageHours: Number(ageHours.toFixed(2)),
    maxAgeHours,
  };
}

function normalizePrefix(prefix) {
  const clean = String(prefix ?? 'app/').replace(/^\/+/, '');
  return clean.endsWith('/') ? clean : `${clean}/`;
}

function runS5cmd(args, env, mountDir = null) {
  const memory = env.TEST_TOOL_MEMORY || '1g';
  const pidsLimit = env.TEST_PIDS_LIMIT || '512';
  const dockerArgs = [
    'run', '--rm',
    '--memory', memory,
    '--memory-swap', memory,
    '--pids-limit', pidsLimit,
    '--entrypoint', '/s5cmd',
    '-e', 'AWS_ACCESS_KEY_ID',
    '-e', 'AWS_SECRET_ACCESS_KEY',
    '-e', 'AWS_REGION',
  ];
  if (mountDir) {
    dockerArgs.push('--user', `${process.getuid()}:${process.getgid()}`);
    dockerArgs.push('--mount', `type=bind,source=${mountDir},target=/work`);
  }
  dockerArgs.push(
    S5CMD_IMAGE,
    '--endpoint-url', env.QUALIFY_BACKUP_S3_ENDPOINT,
    ...args,
  );
  return execFileSync('docker', dockerArgs, {
    encoding: 'utf8',
    env: {
      PATH: env.PATH,
      DOCKER_CONTEXT: env.DOCKER_CONTEXT,
      DOCKER_HOST: env.DOCKER_HOST,
      AWS_ACCESS_KEY_ID: env.QUALIFY_BACKUP_S3_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: env.QUALIFY_BACKUP_S3_SECRET_ACCESS_KEY,
      AWS_REGION: env.QUALIFY_BACKUP_S3_REGION || 'fr-par',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function cli(argv) {
  const outIdx = argv.indexOf('--out');
  const maxAgeIdx = argv.indexOf('--max-age-hours');
  const outFile = outIdx >= 0 ? argv[outIdx + 1] : null;
  const maxAgeHours = maxAgeIdx >= 0 ? Number(argv[maxAgeIdx + 1]) : DEFAULT_MAX_AGE_HOURS;

  const required = [
    'QUALIFY_BACKUP_S3_ENDPOINT',
    'QUALIFY_BACKUP_S3_BUCKET',
    'QUALIFY_BACKUP_S3_ACCESS_KEY_ID',
    'QUALIFY_BACKUP_S3_SECRET_ACCESS_KEY',
  ];
  for (const name of required) {
    if (!process.env[name]) {
      throw new Error(`Missing required environment variable: ${name}`);
    }
  }

  const bucket = process.env.QUALIFY_BACKUP_S3_BUCKET;
  const prefix = normalizePrefix(process.env.QUALIFY_BACKUP_S3_PREFIX || 'app/');
  const listing = runS5cmd(['ls', `s3://${bucket}/${prefix}*`], process.env);
  const selected = selectLatestBackup(parseS5cmdListing(listing), { maxAgeHours, rawListing: listing });

  if (outFile) {
    const absOut = resolve(outFile);
    const dir = dirname(absOut);
    const base = absOut.slice(dir.length + 1);
    runS5cmd(['cp', `s3://${bucket}/${selected.key}`, `/work/${base}`], process.env, dir);
    chmodSync(absOut, 0o600);
    const actualSize = statSync(absOut).size;
    if (actualSize <= 0) {
      throw new Error(`Downloaded backup ${absOut} is empty`);
    }
    selected.downloadedBytes = actualSize;
  }

  process.stdout.write(`${JSON.stringify(selected, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli(process.argv.slice(2));
}
