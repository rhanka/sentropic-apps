import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SHA256_DIGEST } from './parse-receipt.mjs';
import { PLATFORM_REF, REPOSITORY_REF } from './parse-trivy-toolchain.mjs';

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

export function validateScannerRef(ref) {
  if (typeof ref !== 'string') {
    throw new Error(`Refusing missing or non-string scanner image reference: ${String(ref)}`);
  }
  const atIndex = ref.indexOf('@');
  if (atIndex <= 0 || ref.indexOf('@', atIndex + 1) !== -1) {
    throw new Error(`Refusing non-digest scanner image reference: ${ref}`);
  }
  const repo = ref.slice(0, atIndex);
  const digest = ref.slice(atIndex + 1);
  if (!REPOSITORY_REF.test(repo) || !SHA256_DIGEST.test(digest)) {
    throw new Error(`Invalid digest-pinned scanner image reference: ${ref}`);
  }
  return ref;
}

export function validatePlatform(platform) {
  if (typeof platform !== 'string' || !PLATFORM_REF.test(platform)) {
    throw new Error(`Invalid scanner platform: ${String(platform)}`);
  }
  return platform;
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

export function buildTrivyDockerArgs({ scannerRef, platform, pinnedRef, ignoreFile, memory, pidsLimit }) {
  validateScannerRef(scannerRef);
  if (platform !== undefined) {
    validatePlatform(platform);
  }
  validatePinnedRef(pinnedRef);
  const dockerArgs = [
    'run', '--rm',
    '--memory', memory,
    '--memory-swap', memory,
    '--pids-limit', pidsLimit,
  ];
  if (platform !== undefined) {
    dockerArgs.push('--platform', platform);
  }
  dockerArgs.push('-v', '/var/run/docker.sock:/var/run/docker.sock');
  if (ignoreFile) {
    dockerArgs.push('-v', `${ignoreFile}:/work/.trivyignore:ro`);
  }
  dockerArgs.push(
    scannerRef,
    'image',
    '--severity', 'HIGH,CRITICAL',
    '--exit-code', '1',
    '--format', 'json',
    '--quiet',
  );
  if (ignoreFile) {
    dockerArgs.push('--ignorefile', '/work/.trivyignore');
  }
  dockerArgs.push(pinnedRef);
  return dockerArgs;
}

function scanImages(args) {
  const scannerRef = validateScannerRef(args['scanner-image']);
  const platform = args['scanner-platform'] ? validatePlatform(args['scanner-platform']) : undefined;
  const resolved = JSON.parse(readFileSync(args.resolved, 'utf8'));
  const outDir = resolve(args['out-dir'] || '.security');
  const ignoreFile = args['ignore-file'] ? resolve(args['ignore-file']) : null;
  if (ignoreFile && !existsSync(ignoreFile)) {
    throw new Error(`Trivy ignore file not found: ${ignoreFile}`);
  }
  const memory = process.env.TEST_TOOL_MEMORY || '2g';
  const pidsLimit = process.env.TEST_PIDS_LIMIT || '512';
  mkdirSync(outDir, { recursive: true });

  let failed = false;
  for (const [slot, filename] of SCAN_TARGETS) {
    const entry = resolved.images?.[slot];
    if (!entry?.pinned) continue;
    pullImage(entry.pinned);

    const dockerArgs = buildTrivyDockerArgs({
      scannerRef,
      platform,
      pinnedRef: entry.pinned,
      ignoreFile,
      memory,
      pidsLimit,
    });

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
  const requireApiTool = args['require-api-tool'] === 'true';
  if (requireApiTool && !resolved.images?.apiTool?.pinned) {
    throw new Error('resolved.json is missing images.apiTool.pinned (required for restore verification)');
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

export function buildAssertCapsArgs(project) {
  const args = ['ps', '-q'];
  if (project) {
    if (!/^[a-z0-9][a-z0-9_.-]*$/i.test(project)) {
      throw new Error(`Invalid compose project name for assert-caps: ${project}`);
    }
    args.push('--filter', `label=com.docker.compose.project=${project}`);
  }
  return args;
}

function assertCaps(args) {
  const project = args.project || '';
  const ids = execFileSync('docker', buildAssertCapsArgs(project), { encoding: 'utf8' })
    .split(/\r?\n/)
    .filter(Boolean);
  if (ids.length === 0) return;
  const rows = JSON.parse(execFileSync('docker', ['inspect', ...ids], { encoding: 'utf8' }));
  const uncapped = findUncappedContainers(rows);
  if (uncapped.length > 0) {
    throw new Error(`Running containers missing hard resource caps: ${JSON.stringify(uncapped)}`);
  }
  const scope = project ? ` in project ${project}` : '';
  process.stdout.write(`Verified hard memory, memory-swap, and pids-limit caps on ${ids.length} container(s)${scope}\n`);
}

export function renderRestorePinsCompose({ apiPinned, apiToolPinned }) {
  validatePinnedRef(apiPinned);
  validatePinnedRef(apiToolPinned);
  return [
    '# Generated from resolved.json; pins restore services to exact scanned @sha256 digests',
    '# and resets inherited build sections so Compose cannot fall back to building.',
    'services:',
    '  api:',
    `    image: ${apiToolPinned}`,
    '    pull_policy: never',
    '    build: !reset null',
    '  api-sut:',
    `    image: ${apiPinned}`,
    '    pull_policy: never',
    '    build: !reset null',
    '  auth-idp:',
    `    image: ${apiPinned}`,
    '    pull_policy: never',
    '    build: !reset null',
    '',
  ].join('\n');
}

function writeRestorePins(args) {
  if (!args.resolved || !args.out) {
    throw new Error('Usage: docker-ops.mjs write-restore-pins --resolved <file> --out <file>');
  }
  const resolved = JSON.parse(readFileSync(args.resolved, 'utf8'));
  const apiPinned = resolved.images?.api?.pinned;
  const apiToolPinned = resolved.images?.apiTool?.pinned;
  if (!apiPinned) {
    throw new Error('resolved.json is missing images.api.pinned');
  }
  if (!apiToolPinned) {
    throw new Error('resolved.json is missing images.apiTool.pinned (required for restore verification)');
  }
  writeFileSync(args.out, renderRestorePinsCompose({ apiPinned, apiToolPinned }));
}

function main(argv) {
  const [command, ...rest] = argv;
  const args = parseArgs(rest);
  if (command === 'scan') {
    scanImages(args);
  } else if (command === 'pull-restore') {
    pullAndTagRestore(args);
  } else if (command === 'write-restore-pins') {
    writeRestorePins(args);
  } else if (command === 'assert-caps') {
    assertCaps(args);
  } else {
    process.stderr.write(
      'Usage: docker-ops.mjs scan --resolved <file> --scanner-image <repo@sha256:...> [--scanner-platform <os/arch>] [--out-dir <dir>] [--ignore-file <file>]\n'
      + '       docker-ops.mjs pull-restore --resolved <file> [--require-api-tool true] [--api-tag <ref>] [--api-tool-tag <ref>]\n'
      + '       docker-ops.mjs write-restore-pins --resolved <file> --out <file>\n'
      + '       docker-ops.mjs assert-caps [--project <compose-project>]\n',
    );
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
