import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SHA256_DIGEST } from './parse-receipt.mjs';

export const TRIVY_IMAGE =
  'aquasec/trivy@sha256:2e6c00d711ab4ae41d8a30c2c1fd3bd3b62704c177bb120f95012e939edfb3df';

const SCAN_TARGETS = [
  ['api', 'container-api.json'],
  ['apiTool', 'container-api-tool.json'],
  ['ui', 'container-ui.json'],
];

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

export function validatePinnedRef(ref) {
  if (typeof ref !== 'string' || !/^ghcr\.io\/rhanka\/[a-z0-9._-]+@sha256:[a-f0-9]{64}$/.test(ref)) {
    throw new Error(`Refusing non-digest or unexpected image reference: ${String(ref)}`);
  }
  const digest = ref.slice(ref.indexOf('@') + 1);
  if (!SHA256_DIGEST.test(digest)) {
    throw new Error(`Invalid sha256 digest in image reference: ${ref}`);
  }
  return ref;
}

function pullImage(ref) {
  validatePinnedRef(ref);
  execFileSync('docker', ['pull', '--quiet', ref], { stdio: 'inherit' });
}

function scanImages(args) {
  const resolved = JSON.parse(readFileSync(args.resolved, 'utf8'));
  const outDir = resolve(args['out-dir'] || '.security');
  const ignoreFile = args['ignore-file'] ? resolve(args['ignore-file']) : null;
  const memory = process.env.TEST_TOOL_MEMORY || '2g';
  const pidsLimit = process.env.TEST_PIDS_LIMIT || '512';
  mkdirSync(outDir, { recursive: true });

  let failed = false;
  for (const [slot, filename] of SCAN_TARGETS) {
    const entry = resolved.images?.[slot];
    if (!entry?.pinned) continue;
    pullImage(entry.pinned);

    const dockerArgs = [
      'run', '--rm',
      '--memory', memory,
      '--memory-swap', memory,
      '--pids-limit', pidsLimit,
      '-v', '/var/run/docker.sock:/var/run/docker.sock',
    ];
    if (ignoreFile && existsSync(ignoreFile)) {
      dockerArgs.push('-v', `${ignoreFile}:/work/.trivyignore:ro`);
    }
    dockerArgs.push(
      TRIVY_IMAGE,
      'image',
      '--severity', 'HIGH,CRITICAL',
      '--exit-code', '1',
      '--format', 'json',
      '--quiet',
    );
    if (ignoreFile && existsSync(ignoreFile)) {
      dockerArgs.push('--ignorefile', '/work/.trivyignore');
    }
    dockerArgs.push(entry.pinned);

    let report = '';
    let exitCode = 0;
    try {
      report = execFileSync('docker', dockerArgs, {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'inherit'],
      });
    } catch (error) {
      report = error.stdout ? String(error.stdout) : '';
      exitCode = typeof error.status === 'number' ? error.status : 1;
    }

    if (!report.trim()) {
      throw new Error(`Trivy emitted an empty report for ${slot} (exit=${exitCode})`);
    }
    writeFileSync(`${outDir}/${filename}`, report);
    if (exitCode !== 0) {
      failed = true;
    }
  }

  if (failed) {
    process.exitCode = 1;
  }
}

function pullAndTagRestore(args) {
  const resolved = JSON.parse(readFileSync(args.resolved, 'utf8'));
  if (!resolved.images?.api?.pinned) {
    throw new Error('resolved.json is missing images.api.pinned');
  }
  pullImage(resolved.images.api.pinned);
  if (args['api-tag']) {
    execFileSync('docker', ['tag', resolved.images.api.pinned, args['api-tag']], { stdio: 'inherit' });
  }
  if (resolved.images.apiTool?.pinned) {
    pullImage(resolved.images.apiTool.pinned);
    if (args['api-tool-tag']) {
      execFileSync('docker', ['tag', resolved.images.apiTool.pinned, args['api-tool-tag']], { stdio: 'inherit' });
    }
  }
}

export function findUncappedContainers(inspectRows) {
  const uncapped = [];
  for (const row of inspectRows) {
    const name = row?.Name ?? row?.Id ?? 'unknown';
    const mem = Number(row?.HostConfig?.Memory ?? 0);
    const swap = Number(row?.HostConfig?.MemorySwap ?? 0);
    const pids = Number(row?.HostConfig?.PidsLimit ?? 0);
    if (!Number.isFinite(mem) || mem <= 0 || swap !== mem || !Number.isFinite(pids) || pids <= 0) {
      uncapped.push({ name, memory: mem, memorySwap: swap, pidsLimit: pids });
    }
  }
  return uncapped;
}

function assertCaps() {
  const ids = execFileSync('docker', ['ps', '-q'], { encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(Boolean);
  if (ids.length === 0) return;
  const rows = JSON.parse(execFileSync('docker', ['inspect', ...ids], { encoding: 'utf8' }));
  const uncapped = findUncappedContainers(rows);
  if (uncapped.length > 0) {
    throw new Error(`Running containers missing hard resource caps: ${JSON.stringify(uncapped)}`);
  }
  process.stdout.write(`Verified hard memory, memory-swap, and pids-limit caps on ${ids.length} container(s)\n`);
}

function main(argv) {
  const [command, ...rest] = argv;
  const args = parseArgs(rest);
  if (command === 'scan') {
    scanImages(args);
  } else if (command === 'pull-restore') {
    pullAndTagRestore(args);
  } else if (command === 'assert-caps') {
    assertCaps();
  } else {
    process.stderr.write(
      'Usage: docker-ops.mjs scan --resolved <file> [--out-dir <dir>] [--ignore-file <file>]\n'
      + '       docker-ops.mjs pull-restore --resolved <file> [--api-tag <ref>] [--api-tool-tag <ref>]\n'
      + '       docker-ops.mjs assert-caps\n',
    );
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
