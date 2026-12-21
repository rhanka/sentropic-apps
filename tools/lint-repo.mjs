import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

const { LineCounter, parseAllDocuments } = createRequire(join(process.env.HOME, 'repo-lint/package.json'))('yaml');
const root = process.argv[2] ?? process.cwd();
const ignored = new Set([
  '.git', '.tmp', 'tmp', '.h2a', '.claude', '.codex', '.agents', '.aws',
  'node_modules', 'dist', 'build', 'coverage',
]);
const pinned = /^.+@sha256:[a-f0-9]{64}$/;
const python = /^(?:python(?:[23](?:\.\d+)?)?|pip(?:[23](?:\.\d+)?)?|uv|uvx)$/i;
const attribution = /^\s*(?:co-authored-by|claude-session|generated-by)\s*:|generated\s+(?:with|by)\s+\[?(?:ai\b|claude|codex|gemini|antigravity|mistral\s+vibe|vibe|muse|copilot|cursor)|claude\.com\/claude-code|claude\.ai\/code\/session_|🤖/i;
const secretKey = /(?:^|[-_])(?:password|passwd|secret|token|api[-_]?key|access[-_]?key|private[-_]?key|credentials?)(?:$|[-_])/i;
const secretMetadataSuffix = /_(?:ENDPOINT|URL|TTL|TTL_SEC|TTL_SECONDS|NAME|REF|FILE|PATH|ISSUER)$/i;
// Exact (path, key, literal value) exemptions for documented inert placeholders.
// TODO: remove both SCW_TEM_SECRET_KEY entries once the upstream identity-replica
// runner scripts validate env lazily instead of parsing the shared API env
// schema at module load (they never send mail or mount the sentropic-api Secret).
const allowedPlaceholderSecrets = [
  {
    path: 'apps/sentropic-legacy/deploy/k8s/overlays/preprod/idp-identity-sync/cronjob.yaml',
    key: 'SCW_TEM_SECRET_KEY',
    value: 'unused-by-identity-replica-runner',
  },
  {
    path: 'apps/sentropic-legacy/deploy/k8s/overlays/prod/idp-identity-sync/cronjob.yaml',
    key: 'SCW_TEM_SECRET_KEY',
    value: 'unused-by-identity-replica-runner',
  },
  // On-demand Job template mirrored verbatim from rhanka/sentropic (plan F6);
  // oauth-remote has no mail path, but the shared API env parser requires a value.
  {
    path: 'apps/sentropic-legacy/deploy/k8s/base/39-oauth-remote-job.yaml',
    key: 'SCW_TEM_SECRET_KEY',
    value: 'unused-by-remote-job',
  },
];

// Exact (path, literal image) exemptions for unreferenced on-demand Job templates
// mirrored verbatim from rhanka/sentropic (plan F6). None is in any kustomization
// build; the operator Make targets substitute an immutable image digest at run time.
const allowedTemplateImages = [
  {
    path: 'apps/sentropic-legacy/deploy/k8s/base/36-oauth-register-client-job.yaml',
    image: 'ghcr.io/rhanka/sentropic-api:main',
  },
  {
    path: 'apps/sentropic-legacy/deploy/k8s/base/37-oauth-register-service-client-job.yaml',
    image: 'ghcr.io/rhanka/sentropic-api:main',
  },
  {
    path: 'apps/sentropic-legacy/deploy/k8s/base/38-cm-account-approve-job.yaml',
    image: 'ghcr.io/rhanka/sentropic-api:main',
  },
  {
    path: 'apps/sentropic-legacy/deploy/k8s/base/39-oauth-remote-job.yaml',
    image: 'ghcr.io/rhanka/sentropic-api:unset',
  },
];

function isAllowedTemplateImage(path, image) {
  return allowedTemplateImages.some(
    (entry) => entry.path === path && entry.image === image,
  );
}

function isAllowedPlaceholderSecret(path, key, value) {
  return allowedPlaceholderSecrets.some(
    (entry) => entry.path === path && entry.key === key && entry.value === value,
  );
}
let violations = 0;

function report(path, rule, message, line) {
  const location = line ? path + ':' + line : path;
  console.error(location + ': ' + message + ' [' + rule + ']');
  violations += 1;
}

function checkImage(path, image) {
  if (image !== 'scratch' && !pinned.test(image)) {
    report(path, 'image-digest', 'container image must include a full @sha256 digest');
  }
}

const dockerValueOptions = new Set([
  '-a', '-e', '-h', '-l', '-m', '-p', '-u', '-v', '-w',
  '--add-host', '--attach', '--cap-add', '--cap-drop', '--cidfile', '--cpus',
  '--device', '--dns', '--entrypoint', '--env', '--env-file', '--group-add',
  '--hostname', '--label', '--label-file', '--memory', '--memory-swap', '--mount', '--name',
  '--network', '--pid', '--pids-limit', '--platform', '--publish', '--pull', '--restart',
  '--security-opt', '--tmpfs', '--user', '--volume', '--workdir',
]);
const composeValueOptions = new Set([
  '-f', '--file', '-p', '--project-name', '--env-file', '--profile',
  '--project-directory', '--progress', '--ansi', '--parallel',
]);
const composeRunValueOptions = new Set([
  ...dockerValueOptions,
  '--pull',
]);
const composeUpValueOptions = new Set([
  '-t', '--attach', '--exit-code-from', '--menu', '--no-attach',
  '--pull', '--scale', '--timeout', '--wait-timeout',
]);
const requiredCapFlags = ['--memory', '--memory-swap', '--pids-limit'];
const requiredComposeLimits = ['mem_limit', 'memswap_limit', 'pids_limit'];
const limitsFilePattern = /(?:^|\/)(?:docker-)?compose\.limits\.ya?ml$/;
const positiveMemoryLiteral = /^(?:[1-9]\d*(?:\.\d+)?|0\.\d*[1-9]\d*)(?:[bBkKmMgGtT](?:[iI]?[bB])?)?$/;
const positivePidsLiteral = /^[1-9]\d*$/;
const knownCapVariable = /^(?:TEST_[A-Z0-9_]*_MEMORY|TEST_PIDS_LIMIT)$/;

function stripQuotes(value) {
  return typeof value === 'string' ? value.replace(/^(["'])([\s\S]*)\1$/, '$2') : value;
}

function isPositiveCapLiteral(flag, value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (flag === '--pids-limit' || flag === 'pids_limit') {
    return positivePidsLiteral.test(trimmed);
  }
  return positiveMemoryLiteral.test(trimmed);
}

function resolveMakeVariable(name, variables, active = new Set()) {
  if (active.has(name) || !variables.has(name)) return undefined;
  const rawValue = variables.get(name).trim();
  return rawValue.replace(/(?<!\$)\$\((\w+)\)|(?<!\$)\$\{(\w+)\}/g, (reference, paren, brace) => {
    const refName = paren ?? brace;
    const expanded = resolveMakeVariable(refName, variables, new Set([...active, name]));
    return expanded ?? reference;
  });
}

function isKnownCappedMakeVariable(flag, name, rootVariables) {
  if (!knownCapVariable.test(name)) return false;
  if (flag === '--pids-limit' || flag === 'pids_limit') {
    if (name !== 'TEST_PIDS_LIMIT') return false;
  } else if (!/^TEST_[A-Z0-9_]*_MEMORY$/.test(name)) {
    return false;
  }
  if (!rootVariables.has(name)) return false;
  const resolved = resolveMakeVariable(name, rootVariables);
  return isPositiveCapLiteral(flag, resolved);
}

function hasValidCapValue(value, flag = '--memory', rootVariables = rootMakeVariables) {
  if (typeof value !== 'string') return false;
  const trimmed = stripQuotes(value).trim();
  if (trimmed === '') return false;
  if (isPositiveCapLiteral(flag, trimmed)) return true;

  // Accept bare references only for known capped root-Makefile variables (TEST_*_MEMORY / TEST_PIDS_LIMIT).
  const bareVar = /^(?:\$\((\w+)\)|\$\{(\w+)\}|\$(\w+))$/.exec(trimmed);
  if (bareVar) {
    const name = bareVar[1] ?? bareVar[2] ?? bareVar[3];
    return isKnownCappedMakeVariable(flag, name, rootVariables);
  }

  // Accept ${VAR:-DEFAULT} only when VAR is a known capped variable and DEFAULT is a positive literal.
  const fallbackVar = /^\$\{(\w+):-([^}]+)\}$/.exec(trimmed);
  if (fallbackVar) {
    const [, name, fallback] = fallbackVar;
    return isKnownCappedMakeVariable(flag, name, rootVariables) && isPositiveCapLiteral(flag, fallback);
  }

  return false;
}

const composeServicesCache = new Map();
const checkedComposePaths = new Set();
const referencedComposePaths = new Set();
const discoveredComposeFiles = new Map();
const coveredComposeServices = new Set();
const uncoveredComposeServices = new Set();

function resolveRepoComposePath(ref, sourcePath) {
  if (typeof ref !== 'string') return { inRepo: false, external: true, absolute: null };
  let cleaned = stripQuotes(ref).trim();
  if (cleaned === '') return { inRepo: false, external: true, absolute: null };

  // Strip known repo-root prefixes used by Makefiles and shell scripts.
  const hasRepoRootPrefix = /^(?:\$\(REPO_ROOT\)|\$\{REPO_ROOT\}|\$PWD|\$\{PWD\})\//.test(cleaned);
  cleaned = cleaned.replace(/^(?:\$\(REPO_ROOT\)|\$\{REPO_ROOT\}|\$PWD|\$\{PWD\})\//, '');

  // Gitignored external checkouts (e.g. .sentropic/) are outside the scanned repo tree.
  if (/(?:^|\/)\.sentropic(?:\/|$)/.test(cleaned)) {
    return { inRepo: false, external: true, absolute: null };
  }

  // Unexpanded variable paths cannot be verified inside the repo.
  if (cleaned.includes('$')) {
    return { inRepo: false, external: true, absolute: null };
  }

  const resolvedRoot = resolve(root);
  if (!isAbsolute(cleaned) && !hasRepoRootPrefix && sourcePath) {
    const localCandidate = resolve(dirname(resolve(resolvedRoot, sourcePath)), cleaned);
    const localRel = relative(resolvedRoot, localCandidate);
    if (!localRel.startsWith('..') && !isAbsolute(localRel)) {
      if (/(?:^|\/)\.sentropic(?:\/|$)/.test(localRel)) {
        return { inRepo: false, external: true, absolute: null };
      }
      if (existsSync(localCandidate)) {
        return { inRepo: true, external: false, absolute: localCandidate };
      }
    }
  }

  const candidate = isAbsolute(cleaned) ? resolve(cleaned) : resolve(resolvedRoot, cleaned);
  const rel = relative(resolvedRoot, candidate);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    return { inRepo: false, external: true, absolute: null };
  }
  if (/(?:^|\/)\.sentropic(?:\/|$)/.test(rel)) {
    return { inRepo: false, external: true, absolute: null };
  }
  return { inRepo: true, external: false, absolute: candidate };
}

function parseComposeServices(absolutePath) {
  if (composeServicesCache.has(absolutePath)) return composeServicesCache.get(absolutePath);
  if (!absolutePath || !existsSync(absolutePath)) {
    composeServicesCache.set(absolutePath, null);
    return null;
  }
  const services = new Map();
  try {
    const content = readFileSync(absolutePath, 'utf8');
    for (const document of parseAllDocuments(content)) {
      if (document.errors.length) {
        composeServicesCache.set(absolutePath, null);
        return null;
      }
      const obj = document.toJS();
      if (!obj || typeof obj !== 'object' || !obj.services || typeof obj.services !== 'object' || Array.isArray(obj.services)) continue;
      for (const [serviceName, config] of Object.entries(obj.services)) {
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
          if (!services.has(serviceName)) services.set(serviceName, {});
          continue;
        }
        const merged = { ...(services.get(serviceName) ?? {}) };
        for (const key of requiredComposeLimits) {
          if (key in config) merged[key] = config[key];
        }
        services.set(serviceName, merged);
      }
    }
  } catch {
    composeServicesCache.set(absolutePath, null);
    return null;
  }
  composeServicesCache.set(absolutePath, services);
  return services;
}

function checkComposeCommand(path, line, action, composeFiles, words, checkCaps) {
  if (!['run', 'up', 'create'].includes(action)) return;
  const caps = new Set();
  const services = [];
  if (action === 'run') {
    while (words[0]?.startsWith('-')) {
      const option = words.shift();
      if (option === '--') break;
      const eq = option.indexOf('=');
      const flag = eq >= 0 ? option.slice(0, eq) : option;
      const value = eq >= 0 ? stripQuotes(option.slice(eq + 1)) : composeRunValueOptions.has(flag) ? words.shift() : undefined;
      if (requiredCapFlags.includes(flag) && hasValidCapValue(value, flag, rootMakeVariables)) caps.add(flag);
    }
    const target = words.shift();
    if (target) services.push(target);
  } else {
    let afterDoubleDash = false;
    while (words.length) {
      const word = words.shift();
      if (!afterDoubleDash && word === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && word.startsWith('-')) {
        const eq = word.indexOf('=');
        const flag = eq >= 0 ? word.slice(0, eq) : word;
        if (eq < 0 && composeUpValueOptions.has(flag)) words.shift();
        continue;
      }
      services.push(word);
    }
  }
  if (!checkCaps) return;

  const hasExternalFile = composeFiles.some((file) => resolveRepoComposePath(file, path).external);
  const limitsFileRefs = composeFiles.filter((file) => limitsFilePattern.test(stripQuotes(file)));
  const mergedLimits = new Map();
  let validLimitsFiles = 0;
  const invalidLimitsFiles = [];
  for (const ref of limitsFileRefs) {
    const resolved = resolveRepoComposePath(ref, path);
    if (!resolved.inRepo) {
      invalidLimitsFiles.push(ref);
      continue;
    }
    const parsed = parseComposeServices(resolved.absolute);
    if (!parsed) {
      invalidLimitsFiles.push(ref);
      continue;
    }
    validLimitsFiles += 1;
    for (const [svc, cfg] of parsed.entries()) {
      mergedLimits.set(svc, { ...(mergedLimits.get(svc) ?? {}), ...cfg });
    }
  }

  function missingLimitsFor(serviceName, limitsMap = mergedLimits) {
    const cfg = limitsMap.get(serviceName) ?? {};
    return requiredComposeLimits.filter((key) => !hasComposeLimit(cfg[key], key));
  }

  function hasAnyCappedService(limitsMap = mergedLimits) {
    for (const serviceName of limitsMap.keys()) {
      if (missingLimitsFor(serviceName, limitsMap).length === 0) return true;
    }
    return false;
  }

  // Merge all in-repo compose files in -f order so layered overlays can supply
  // mem_limit / memswap_limit / pids_limit regardless of filename.
  const layeredLimits = new Map();
  const inRepoParsedFiles = [];
  let allFilesResolvedInRepo = true;
  for (const ref of composeFiles) {
    const resolved = resolveRepoComposePath(ref, path);
    if (!resolved.inRepo) {
      allFilesResolvedInRepo = false;
      continue;
    }
    const parsed = parseComposeServices(resolved.absolute);
    if (!parsed) {
      allFilesResolvedInRepo = false;
      continue;
    }
    inRepoParsedFiles.push(resolved.absolute);
    for (const [svc, cfg] of parsed.entries()) {
      layeredLimits.set(svc, { ...(layeredLimits.get(svc) ?? {}), ...cfg });
    }
  }
  if (!hasExternalFile && inRepoParsedFiles.length) {
    const targetServices = services.length ? services : [...layeredLimits.keys()];
    const limitsFilesValid = limitsFileRefs.length === 0 || (validLimitsFiles === limitsFileRefs.length);
    for (const svc of targetServices) {
      const fullyCapped = limitsFilesValid && missingLimitsFor(svc, layeredLimits).length === 0 && (
        limitsFileRefs.length === 0 || missingLimitsFor(svc, mergedLimits).length === 0
      );
      if (inRepoParsedFiles.length >= 2 && allFilesResolvedInRepo && fullyCapped) {
        for (const abs of inRepoParsedFiles) coveredComposeServices.add(abs + '\0' + svc);
      } else if (!fullyCapped) {
        for (const abs of inRepoParsedFiles) uncoveredComposeServices.add(abs + '\0' + svc);
      }
    }
  }

  if (hasExternalFile) {
    if (validLimitsFiles === 0) {
      report(
        path,
        'container-limits',
        'docker compose ' + action + ' with external compose files must reference an existing repo compose.limits.yml overlay defining mem_limit, memswap_limit, pids_limit',
        line,
      );
      return;
    }
    if (services.length) {
      for (const svc of services) {
        const missing = missingLimitsFor(svc);
        if (missing.length) {
          report(
            path,
            'container-limits',
            'docker compose ' + action + ' service "' + svc + '" must define ' + missing.join(', ') + ' in repo compose.limits.yml overlay',
            line,
          );
        }
      }
    } else if (!hasAnyCappedService()) {
      report(
        path,
        'container-limits',
        'docker compose ' + action + ' repo compose.limits.yml overlay must define mem_limit, memswap_limit, pids_limit',
        line,
      );
    }
    return;
  }

  if (action === 'run') {
    if (requiredCapFlags.every((flag) => caps.has(flag))) return;
    if (limitsFileRefs.length) {
      if (validLimitsFiles === 0) {
        report(
          path,
          'container-limits',
          'docker compose run limits file must exist in the repo and be valid YAML (' + invalidLimitsFiles.join(', ') + ')',
          line,
        );
        return;
      }
      if (services.length) {
        const missing = missingLimitsFor(services[0]);
        if (missing.length) {
          report(
            path,
            'container-limits',
            'docker compose run service "' + services[0] + '" must define ' + missing.join(', ') + ' in compose.limits.yml',
            line,
          );
        }
      } else if (!hasAnyCappedService()) {
        report(
          path,
          'container-limits',
          'docker compose run limits file must define mem_limit, memswap_limit, pids_limit',
          line,
        );
      }
      return;
    }
    if (composeFiles.length) {
      if (services.length) {
        if (missingLimitsFor(services[0], layeredLimits).length === 0) return;
      } else if (hasAnyCappedService(layeredLimits)) {
        return;
      }
    }
    checkContainerCaps(path, line, 'docker compose run', caps);
    return;
  }

  if (limitsFileRefs.length && validLimitsFiles === 0) {
    report(
      path,
      'container-limits',
      'docker compose ' + action + ' limits file must exist in the repo and be valid YAML (' + invalidLimitsFiles.join(', ') + ')',
      line,
    );
  }
}

function checkContainerCaps(path, line, action, caps) {
  const missing = requiredCapFlags.filter((flag) => !caps.has(flag));
  if (missing.length) {
    report(path, 'container-limits', action + ' must set ' + missing.join(', '), line);
  }
}

function joinContinuations(content, startLine = 1) {
  const rawLines = content.split(/\r?\n/);
  const logical = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = startLine + i;
    let text = rawLines[i];
    const spans = [{ offset: 0, line }];
    while (text.endsWith('\\') && i + 1 < rawLines.length) {
      i += 1;
      text = text.slice(0, -1) + ' ';
      spans.push({ offset: text.length, line: startLine + i });
      text += rawLines[i].trimStart();
    }
    logical.push({ line, text, spans });
  }
  return logical;
}

function lineAt(spans, offset) {
  let line = spans[0]?.line ?? 1;
  for (const span of spans) {
    if (span.offset > offset) break;
    line = span.line;
  }
  return line;
}

function checkWords(path, words, hostMake, options = {}) {
  const { checkCaps = false, capsOnly = false, line = 1 } = options;
  while (/^(?:!|if|then|elif|else|do|exec|command|env|sudo|time|[A-Za-z_]\w*=.*)$/.test(words[0] ?? '')) {
    const wrapper = words.shift();
    if (wrapper === 'env' || wrapper === 'sudo') {
      while (words[0]?.startsWith('-')) words.shift();
    }
  }

  const command = basename((words.shift() ?? '').replace(/^[@+-]+/, ''));
  if (!capsOnly && python.test(command)) {
    report(path, 'python-command', 'Python tooling invocation is forbidden');
  }
  if (!capsOnly && hostMake && /^(?:npm|npx|node)$/.test(command)) {
    report(path, 'host-node', 'run npm, npx, and node inside a container');
  }
  if (/^(?:sh|bash|ash|dash)$/.test(command)) {
    const option = words.findIndex((word) => /^-[a-z]*c[a-z]*$/.test(word));
    if (option >= 0 && words[option + 1]) checkShell(path, words[option + 1], hostMake, { checkCaps, capsOnly, startLine: line });
  }
  if ((command === 'xargs' || command === 'busybox') && words.length) {
    while (words[0]?.startsWith('-')) words.shift();
    checkWords(path, words, hostMake, options);
  }
  if (command !== 'docker' && command !== 'docker-compose') return;

  let isCompose = command === 'docker-compose';
  if (!isCompose && words[0] === 'compose') {
    words.shift();
    isCompose = true;
  }
  if (isCompose) {
    const composeFiles = [];
    while (words[0]?.startsWith('-')) {
      const option = words.shift();
      if (option === '--') break;
      const eq = option.indexOf('=');
      const flag = eq >= 0 ? option.slice(0, eq) : option;
      const value = eq >= 0 ? stripQuotes(option.slice(eq + 1)) : composeValueOptions.has(flag) ? words.shift() : undefined;
      if ((flag === '-f' || flag === '--file') && value !== undefined) {
        composeFiles.push(value);
      }
    }
    if (checkCaps) {
      for (const file of composeFiles) {
        const resolved = resolveRepoComposePath(file, path);
        if (resolved.inRepo && resolved.absolute) {
          referencedComposePaths.add(resolved.absolute);
        }
      }
    }
    const action = words.shift();
    checkComposeCommand(path, line, action, composeFiles, words, checkCaps);
    return;
  }

  if (words[0] === 'container' || words[0] === 'image') words.shift();
  const action = words.shift();
  if (!['run', 'create', 'pull'].includes(action)) return;
  const caps = new Set();
  while (words[0]?.startsWith('-')) {
    const option = words.shift();
    if (option === '--') break;
    const eq = option.indexOf('=');
    const attachedShortMemory = eq < 0 && option.startsWith('-m') && option.length > 2;
    const flag = attachedShortMemory ? '-m' : eq >= 0 ? option.slice(0, eq) : option;
    const value = attachedShortMemory
      ? stripQuotes(option.slice(2))
      : eq >= 0
        ? stripQuotes(option.slice(eq + 1))
        : dockerValueOptions.has(flag)
          ? words.shift()
          : undefined;
    const canonicalFlag = flag === '-m' ? '--memory' : flag;
    if (requiredCapFlags.includes(canonicalFlag) && hasValidCapValue(value, canonicalFlag, rootMakeVariables)) caps.add(canonicalFlag);
  }
  if (checkCaps && (action === 'run' || action === 'create')) checkContainerCaps(path, line, 'docker ' + action, caps);
  if (!capsOnly && words.length) checkImage(path, words.shift());
  else if (words.length) words.shift();
  checkWords(path, words, false, { checkCaps, capsOnly, line });
}

function findDoubleQuotedBackticks(script, spans) {
  const results = [];
  let i = 0;
  while (i < script.length) {
    const ch = script[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '#' && (i === 0 || /[\s;&|(`]/.test(script[i - 1]))) {
      while (i < script.length && script[i] !== '\n') i += 1;
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < script.length && script[i] !== "'") i += 1;
      i += 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < script.length) {
        const dc = script[i];
        if (dc === '\\') {
          i += 2;
          continue;
        }
        if (dc === '"') {
          i += 1;
          break;
        }
        if (dc === '`') {
          const start = i + 1;
          i += 1;
          let body = '';
          let lastLine = lineAt(spans, start);
          const subSpans = [{ offset: 0, line: lastLine }];
          let closed = false;
          while (i < script.length) {
            const curLine = lineAt(spans, i);
            if (curLine !== lastLine) {
              subSpans.push({ offset: body.length, line: curLine });
              lastLine = curLine;
            }
            const bc = script[i];
            if (bc === '\\' && i + 1 < script.length) {
              const next = script[i + 1];
              if (next === '`' || next === '\\' || next === '$' || next === '"') {
                body += next;
              } else {
                body += bc + next;
              }
              i += 2;
              continue;
            }
            if (bc === '`') {
              closed = true;
              i += 1;
              break;
            }
            body += bc;
            i += 1;
          }
          if (closed) {
            results.push({ startLine: subSpans[0].line, body, spans: subSpans });
          }
          continue;
        }
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return results;
}

function checkShell(path, script, hostMake = false, options = {}) {
  const { checkCaps = false, capsOnly = false, startLine = 1, spans = [{ offset: 0, line: startLine }] } = options;
  // Scan backtick command substitutions embedded inside double-quoted strings,
  // which the outer tokenPattern keeps together as a single quoted token.
  for (const substitution of findDoubleQuotedBackticks(script, spans)) {
    checkShell(path, substitution.body, hostMake, {
      checkCaps,
      capsOnly,
      startLine: substitution.startLine,
      spans: substitution.spans,
    });
  }
  // Keep quoted shell scripts and $(VAR) references together so only their interpreter checks their contents.
  // Split on backticks like parentheses so command substitutions are scanned as commands.
  const tokenPattern = /(?:[^\s;&|<>"'()`]+|\$\([A-Za-z0-9_.-]+\)|"[^"]*"|'[^']*')+|[\n;&|()`]+|[<>]+/g;
  let words = [];
  let commandLine = lineAt(spans, 0);
  let redirect = false;
  let comment = false;
  for (const match of script.matchAll(tokenPattern)) {
    const token = match[0];
    const tokenLine = lineAt(spans, match.index ?? 0);
    if (comment && !token.includes('\n')) continue;
    comment = false;
    if (/^[\n;&|()`]+$/.test(token)) {
      checkWords(path, words, hostMake, { checkCaps, capsOnly, line: commandLine });
      words = [];
      commandLine = tokenLine;
      redirect = false;
    } else if (/^[<>]+$/.test(token)) {
      redirect = true;
    } else if (redirect) {
      redirect = false;
    } else if (token.startsWith('#')) {
      comment = true;
    } else {
      if (!words.length) commandLine = tokenLine;
      words.push(token.replace(/^(["'])([\s\S]*)\1$/, '$2'));
    }
  }
  checkWords(path, words, hostMake, { checkCaps, capsOnly, line: commandLine });
}

function parseMakeVariables(lines) {
  const variables = new Map();
  for (const { text } of lines) {
    const assignment = /^(?:override\s+|export\s+)*(\w+)\s*[:?+]?=\s*(.*)$/.exec(text);
    if (assignment) variables.set(assignment[1], assignment[2]);
  }
  return variables;
}

function loadRootMakeVariables() {
  const rootMakefile = join(root, 'Makefile');
  if (!existsSync(rootMakefile)) return new Map();
  return parseMakeVariables(joinContinuations(readFileSync(rootMakefile, 'utf8')));
}

function checkMake(path, content, rootVariables = new Map()) {
  const lines = joinContinuations(content);
  const includesRoot = path !== 'Makefile' && /^include\s+.*(?:\.\.\/)+Makefile\s*$/m.test(content);
  const variables = new Map(includesRoot ? rootVariables : []);
  for (const [key, value] of parseMakeVariables(lines)) variables.set(key, value);

  function expand(text, active = new Set()) {
    return text.replace(/(?<!\$)\$\((\w+)\)|(?<!\$)\$\{(\w+)\}/g, (reference, paren, brace) => {
      const name = paren ?? brace;
      if (active.has(name) || !variables.has(name)) return reference;
      return expand(variables.get(name), new Set([...active, name]));
    });
  }

  function expandSpanned(text, spans) {
    const refPattern = /(?<!\$)\$\((\w+)\)|(?<!\$)\$\{(\w+)\}/g;
    let out = '';
    const outSpans = [];
    let last = 0;
    for (const match of text.matchAll(refPattern)) {
      const index = match.index ?? 0;
      if (index > last) {
        const baseOffset = out.length;
        out += text.slice(last, index);
        const startLine = lineAt(spans, last);
        outSpans.push({ offset: baseOffset, line: startLine });
        for (const span of spans) {
          if (span.offset > last && span.offset < index) {
            outSpans.push({ offset: baseOffset + (span.offset - last), line: span.line });
          }
        }
      }
      const name = match[1] ?? match[2];
      const replacement = variables.has(name) ? expand(variables.get(name), new Set([name])) : match[0];
      outSpans.push({ offset: out.length, line: lineAt(spans, index) });
      out += replacement;
      last = index + match[0].length;
    }
    if (last < text.length) {
      const baseOffset = out.length;
      out += text.slice(last);
      outSpans.push({ offset: baseOffset, line: lineAt(spans, last) });
      for (const span of spans) {
        if (span.offset > last) {
          outSpans.push({ offset: baseOffset + (span.offset - last), line: span.line });
        }
      }
    }
    const raw = out;
    let normalized = '';
    const normSpans = [];
    let spanIdx = 0;
    for (let i = 0; i < raw.length; i += 1) {
      while (spanIdx < outSpans.length && outSpans[spanIdx].offset <= i) {
        normSpans.push({ offset: normalized.length, line: outSpans[spanIdx].line });
        spanIdx += 1;
      }
      if (raw[i] === '$' && raw[i + 1] === '$') {
        normalized += '$';
        i += 1;
      } else {
        normalized += raw[i];
      }
    }
    return { text: normalized, spans: normSpans };
  }

  function shiftSpans(spans, delta) {
    return spans.map((span) => ({
      offset: Math.max(0, span.offset - delta),
      line: span.line,
    }));
  }

  for (const entry of lines) {
    const { text, spans, line } = entry;
    if (text.startsWith('\t')) {
      const raw = text.slice(1);
      const prefix = /^[@+-]+/.exec(raw)?.[0] ?? '';
      const trimmed = raw.slice(prefix.length);
      const expanded = expandSpanned(trimmed, shiftSpans(spans, 1 + prefix.length));
      checkShell(path, expanded.text, true, { checkCaps: true, startLine: line, spans: expanded.spans });
    }
    for (const call of text.matchAll(/\$\((?:shell|!)[ \t]+([^)]*)\)/g)) {
      const callLine = lineAt(spans, call.index ?? 0);
      checkShell(path, expand(call[1]), true, { checkCaps: true, startLine: callLine });
    }
    const shellAssignment = /^\s*(?:override\s+|export\s+)*\w+\s*!=\s*(.*)$/.exec(text);
    if (shellAssignment) {
      checkShell(path, expand(shellAssignment[1]), true, { checkCaps: true, startLine: line });
    }
  }
}

function checkDockerfile(path, content) {
  const stages = new Set();
  for (const line of content.replace(/\\\n\s*/g, ' ').split('\n')) {
    const frontend = /^\s*#\s*syntax\s*=\s*(\S+)/i.exec(line);
    if (frontend) checkImage(path, frontend[1]);
    const from = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    if (from) {
      if (!stages.has(from[1].toLowerCase())) checkImage(path, from[1]);
      if (from[2]) stages.add(from[2].toLowerCase());
    }
    const copy = /^\s*COPY\s+(?:--(?!from=)\S+\s+)*--from=(\S+)/i.exec(line);
    if (copy && !stages.has(copy[1].toLowerCase()) && !/^\d+$/.test(copy[1])) {
      checkImage(path, copy[1]);
    }
    const instruction = /^\s*(?:RUN|CMD|ENTRYPOINT)\s+(?:--\S+\s+)*(.*)/i.exec(line);
    if (instruction) {
      const command = instruction[1];
      if (command.startsWith('[')) checkWords(path, JSON.parse(command), false);
      else checkShell(path, command);
    }
  }
}

function isSecretKey(key) {
  return secretKey.test(key) && !secretMetadataSuffix.test(key);
}

function raw(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return false;
  const text = String(value).trim();
  return text !== '' &&
    !/^(?:\$\{[^}:]+(?::-)?\}|\$[A-Za-z_]\w*|\{\{\s*[^{}]+\s*\}\})$/.test(text) &&
    !/^\$\{\{(?:[^'}]|'(?:[^']|'')*'(?!')|\}(?!\}))+\}\}$/.test(text);
}

function checkManifest(path, object, field) {
  if (!object || typeof object !== 'object') return;
  if (object.kind === 'Secret') {
    for (const values of [object.data, object.stringData]) {
      if (Object.values(values ?? {}).some(raw)) {
        report(path, 'raw-secret', 'Secret data must come from a reference');
      }
    }
  }
  for (const generator of object.secretGenerator ?? []) {
    if (generator.literals?.some((entry) => raw(String(entry).split('=').slice(1).join('=')))) {
      report(path, 'raw-secret', 'secretGenerator cannot embed literal values');
    }
  }
  if (object.kind === 'Kustomization') {
    for (const image of object.images ?? []) {
      const name = image.newName ?? image.name ?? '';
      checkImage(path, image.digest ? name + '@' + image.digest : image.newTag ? name + ':' + image.newTag : name);
    }
  }

  if (isSecretKey(object.name ?? '') && raw(object.value) && !isAllowedPlaceholderSecret(path, object.name, object.value)) {
    report(path, 'raw-secret', 'secret environment variable must use a reference');
  }
  for (const [key, value] of Object.entries(object)) {
    if ((key === 'image' || key === 'container') && typeof value === 'string' && !(key === 'image' && isAllowedTemplateImage(path, value))) checkImage(path, value);
    if (key === 'uses' && typeof value === 'string' && value.startsWith('docker://')) checkImage(path, value.slice(9));
    if ((key === 'run' || key === 'command' || key === 'entrypoint') && typeof value === 'string') checkShell(path, value);
    if ((key === 'command' || key === 'entrypoint') && Array.isArray(value)) checkWords(path, [...value], false);
    const oidcPermission = field === 'permissions' && key === 'id-token' && value === 'write';
    if (isSecretKey(key) && raw(value) && !oidcPermission && !['type', 'kind', 'name', 'key'].includes(key)) {
      report(path, 'raw-secret', 'secret key must use a reference');
    }
    if (key === 'environment' && Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry !== 'string') continue;
        const [name, ...parts] = entry.split('=');
        if (isSecretKey(name) && raw(parts.join('='))) {
          report(path, 'raw-secret', 'secret environment variable must use a reference');
        }
      }
    }
    checkManifest(path, value, key);
  }
}

function checkSource(path, content) {
  if (/(?:^|\/)(?:tests?|__tests__)(?:\/|$)|\.(?:test|spec)\.[^.]+$/.test(path)) return;
  const imports = /(?:\b(?:import|export)\s+(?:[^;]*?\s+from\s*)?|\b(?:import|require)\s*\(\s*|\bfrom\s*)["']([^"'\n]+)["']/g;
  for (const match of content.matchAll(imports)) {
    if (/(?:^|\/)tests\/fixtures(?:\/|$)/.test(match[1])) {
      report(path, 'fixture-import', 'production source imports a test fixture');
    }
  }
}

function scalarStartLine(node, lineCounter) {
  if (!node?.range) return 1;
  const line = lineCounter.linePos(node.range[0]).line;
  return node.type === 'BLOCK_LITERAL' || node.type === 'BLOCK_FOLDED' ? line + 1 : line;
}

function checkWorkflowNodeCaps(path, node, lineCounter) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node.items)) {
    for (const item of node.items) {
      if (item?.key && item?.value !== undefined) {
        const key = String(item.key.value ?? '');
        if (key === 'run' && typeof item.value?.value === 'string') {
          const startLine = scalarStartLine(item.value, lineCounter);
          for (const entry of joinContinuations(item.value.value, startLine)) {
            checkShell(path, entry.text, false, { checkCaps: true, capsOnly: true, startLine: entry.line, spans: entry.spans });
          }
        }
        checkWorkflowNodeCaps(path, item.value, lineCounter);
      } else {
        checkWorkflowNodeCaps(path, item, lineCounter);
      }
    }
  }
}

function checkShellContinuations(path, content, options = {}) {
  const stripped = content.replace(/^\s*#.*$/gm, '');
  for (const entry of joinContinuations(stripped)) {
    checkShell(path, entry.text, false, { ...options, startLine: entry.line, spans: entry.spans });
  }
}

function hasComposeLimit(value, key = 'mem_limit') {
  if (typeof value === 'number') {
    return key === 'pids_limit' ? Number.isInteger(value) && value > 0 : Number.isFinite(value) && value > 0;
  }
  if (typeof value === 'string') {
    return hasValidCapValue(value, key, rootMakeVariables);
  }
  return false;
}

function checkComposeNodeCaps(path, absolutePath, rootNode, lineCounter) {
  if (!Array.isArray(rootNode?.items)) return;
  const servicesPair = rootNode.items.find((pair) => String(pair?.key?.value ?? '') === 'services');
  if (!Array.isArray(servicesPair?.value?.items)) return;
  for (const servicePair of servicesPair.value.items) {
    const serviceName = String(servicePair?.key?.value ?? '');
    const serviceKey = absolutePath + '\0' + serviceName;
    if (coveredComposeServices.has(serviceKey) && !uncoveredComposeServices.has(serviceKey)) continue;
    const serviceLine = servicePair?.key?.range ? lineCounter.linePos(servicePair.key.range[0]).line : 1;
    const fields = new Map();
    if (Array.isArray(servicePair?.value?.items)) {
      for (const field of servicePair.value.items) {
        fields.set(String(field?.key?.value ?? ''), field?.value?.value);
      }
    }
    const missing = requiredComposeLimits.filter((key) => !hasComposeLimit(fields.get(key), key));
    if (missing.length) {
      report(path, 'container-limits', 'compose service "' + serviceName + '" must set ' + missing.join(', '), serviceLine);
    }
  }
}

function isComposeYaml(path) {
  return /(?:^|\/)(?:docker-)?compose[^/]*\.ya?ml$/.test(path);
}

const rootMakeVariables = loadRootMakeVariables();

function scan(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (ignored.has(entry.name)) continue;
    const absolute = join(directory, entry.name);
    const path = relative(root, absolute);
    if (entry.isDirectory()) {
      scan(absolute);
      continue;
    }
    const name = entry.name;
    if (/\.py$/i.test(name)) report(path, 'python-file', 'Python file is forbidden');
    // Fixture content may deliberately violate policy when scanned as part of the repository,
    // but every .sh file (including executed fixture scripts) must still enforce container caps.
    if (/(?:^|\/)tests\/fixtures\//.test(path)) {
      if (name.endsWith('.sh') && entry.isFile()) {
        checkShellContinuations(path, readFileSync(absolute, 'utf8'), { checkCaps: true, capsOnly: true });
      }
      continue;
    }
    if (!entry.isFile()) continue;
    if (!/^(?:GNUmakefile|[Mm]akefile(?:\..*)?|Dockerfile(?:\..*)?|Containerfile(?:\..*)?|Kustomization|.*\.(?:mk|sh|ya?ml|json|[cm]?[jt]sx?))$/.test(name)) continue;

    const content = readFileSync(absolute, 'utf8');
    try {
      if (/^(?:GNUmakefile|[Mm]akefile)(?:\..*)?$|\.mk$/.test(name)) checkMake(path, content, rootMakeVariables);
      if (/^(?:Dockerfile|Containerfile)(?:\..*)?$/.test(name)) checkDockerfile(path, content);
      if (name.endsWith('.sh')) checkShellContinuations(path, content, { checkCaps: true });
      if (/\.ya?ml$|^Kustomization$/.test(name)) {
        const lineCounter = new LineCounter();
        for (const document of parseAllDocuments(content, { lineCounter })) {
          if (document.errors.length) throw new Error('invalid YAML');
          const object = document.toJS();
          checkManifest(path, object);
          // Enforce container caps on run: scalars in all YAML (workflows, composite action.yml, etc.);
          // checkManifest handles image/secret/python policy checks on the parsed object.
          checkWorkflowNodeCaps(path, document.contents, lineCounter);
          if (isComposeYaml(path)) {
            discoveredComposeFiles.set(resolve(absolute), path);
          }
        }
      }
      if (name === 'package.json') {
        for (const script of Object.values(JSON.parse(content).scripts ?? {})) {
          if (typeof script !== 'string') continue;
          for (const entry of joinContinuations(script)) {
            checkShell(path, entry.text, false, { checkCaps: true, startLine: entry.line, spans: entry.spans });
          }
        }
      } else if (name.endsWith('.json') && /(?:^|\/)(?:deploy|manifests|k8s)\//.test(path)) {
        checkManifest(path, JSON.parse(content));
      }
      if (/\.[cm]?[jt]sx?$/.test(name)) checkSource(path, content);
    } catch {
      report(path, 'policy-input', 'could not inspect configuration');
    }
  }
}

scan(root);
const resolvedRoot = resolve(root);
// Check compose YAML limits after scan() completes so layered -f invocations
// discovered in Makefiles, scripts, and workflows are resolved first.
for (const [absolute, relPath] of discoveredComposeFiles) {
  checkedComposePaths.add(absolute);
  try {
    const content = readFileSync(absolute, 'utf8');
    const lineCounter = new LineCounter();
    for (const document of parseAllDocuments(content, { lineCounter })) {
      if (document.errors.length) break;
      checkComposeNodeCaps(relPath, absolute, document.contents, lineCounter);
    }
  } catch {
    // Parse failures are already reported during scan().
  }
}
for (const absolute of referencedComposePaths) {
  if (checkedComposePaths.has(absolute) || !existsSync(absolute)) continue;
  const relPath = relative(resolvedRoot, absolute);
  if (relPath.startsWith('..') || isAbsolute(relPath)) continue;
  if (/(?:^|\/)tests\/fixtures\//.test(relPath)) continue;
  if (!/\.ya?ml$/.test(relPath)) continue;
  if (relPath.split('/').some((segment) => ignored.has(segment))) continue;
  try {
    const content = readFileSync(absolute, 'utf8');
    const lineCounter = new LineCounter();
    for (const document of parseAllDocuments(content, { lineCounter })) {
      if (document.errors.length) break;
      checkComposeNodeCaps(relPath, absolute, document.contents, lineCounter);
    }
    checkedComposePaths.add(absolute);
  } catch {
    // Parse failures are already reported during scan().
  }
}
if (!process.stdin.isTTY && readFileSync(0, 'utf8').split(/\r?\n/).some((line) => attribution.test(line))) {
  report('commit message', 'attribution', 'AI attribution is forbidden');
}
if (violations) process.exitCode = 1;
else console.log('Repository policy checks passed');
