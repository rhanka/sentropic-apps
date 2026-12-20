import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join, relative } from 'node:path';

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
];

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
const requiredCapFlags = ['--memory', '--memory-swap', '--pids-limit'];

function hasValidCapValue(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed !== '' && !trimmed.startsWith('-') && trimmed !== '0';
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
    let hasLimitsFile = false;
    while (words[0]?.startsWith('-')) {
      const option = words.shift();
      if (option === '--') break;
      const eq = option.indexOf('=');
      const flag = eq >= 0 ? option.slice(0, eq) : option;
      const value = eq >= 0 ? option.slice(eq + 1) : composeValueOptions.has(flag) ? words.shift() : undefined;
      if ((flag === '-f' || flag === '--file') && /(?:^|\/)(?:docker-)?compose\.limits\.ya?ml$/.test(value ?? '')) {
        hasLimitsFile = true;
      }
    }
    const action = words.shift();
    if (action !== 'run') return;
    const caps = new Set();
    while (words[0]?.startsWith('-')) {
      const option = words.shift();
      if (option === '--') break;
      const eq = option.indexOf('=');
      const flag = eq >= 0 ? option.slice(0, eq) : option;
      const value = eq >= 0 ? option.slice(eq + 1) : dockerValueOptions.has(flag) ? words.shift() : undefined;
      if (requiredCapFlags.includes(flag) && hasValidCapValue(value)) caps.add(flag);
    }
    if (checkCaps && !hasLimitsFile) checkContainerCaps(path, line, 'docker compose run', caps);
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
    const flag = eq >= 0 ? option.slice(0, eq) : option;
    const value = eq >= 0 ? option.slice(eq + 1) : dockerValueOptions.has(flag) ? words.shift() : undefined;
    if (requiredCapFlags.includes(flag) && hasValidCapValue(value)) caps.add(flag);
  }
  if (checkCaps && action === 'run') checkContainerCaps(path, line, 'docker run', caps);
  if (!capsOnly && words.length) checkImage(path, words.shift());
  else if (words.length) words.shift();
  checkWords(path, words, false, { checkCaps, capsOnly, line });
}

function checkShell(path, script, hostMake = false, options = {}) {
  const { checkCaps = false, capsOnly = false, startLine = 1, spans = [{ offset: 0, line: startLine }] } = options;
  // Keep quoted shell scripts and $(VAR) references together so only their interpreter checks their contents.
  const tokenPattern = /(?:[^\s;&|<>"'()]+|\$\([A-Za-z0-9_.-]+\)|"[^"]*"|'[^']*')+|[\n;&|()]+|[<>]+/g;
  let words = [];
  let commandLine = lineAt(spans, 0);
  let redirect = false;
  let comment = false;
  for (const match of script.matchAll(tokenPattern)) {
    const token = match[0];
    const tokenLine = lineAt(spans, match.index ?? 0);
    if (comment && !token.includes('\n')) continue;
    comment = false;
    if (/^[\n;&|()]+$/.test(token)) {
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
    if ((key === 'image' || key === 'container') && typeof value === 'string') checkImage(path, value);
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

function hasComposeLimit(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed !== '' && !trimmed.startsWith('-') && trimmed !== '0';
  }
  return false;
}

function checkComposeNodeCaps(path, rootNode, lineCounter) {
  if (!Array.isArray(rootNode?.items)) return;
  const servicesPair = rootNode.items.find((pair) => String(pair?.key?.value ?? '') === 'services');
  if (!Array.isArray(servicesPair?.value?.items)) return;
  for (const servicePair of servicesPair.value.items) {
    const serviceName = String(servicePair?.key?.value ?? '');
    const serviceLine = servicePair?.key?.range ? lineCounter.linePos(servicePair.key.range[0]).line : 1;
    const fields = new Map();
    if (Array.isArray(servicePair?.value?.items)) {
      for (const field of servicePair.value.items) {
        fields.set(String(field?.key?.value ?? ''), field?.value?.value);
      }
    }
    const missing = ['mem_limit', 'memswap_limit', 'pids_limit'].filter((key) => !hasComposeLimit(fields.get(key)));
    if (missing.length) {
      report(path, 'container-limits', 'compose service "' + serviceName + '" must set ' + missing.join(', '), serviceLine);
    }
  }
}

function isWorkflowYaml(path, object) {
  if (/^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)) return true;
  return Boolean(object && typeof object === 'object' && object.jobs && typeof object.jobs === 'object' && !Array.isArray(object.jobs));
}

function isComposeYaml(path) {
  return /(?:^|\/)(?:docker-)?compose(?:\.[^/]+)?\.ya?ml$/.test(path);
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
    // Fixture content may deliberately violate policy when scanned as part of the repository.
    if (/(?:^|\/)tests\/fixtures\//.test(path)) continue;
    if (!entry.isFile()) continue;
    if (!/^(?:GNUmakefile|[Mm]akefile(?:\..*)?|Dockerfile(?:\..*)?|Containerfile(?:\..*)?|Kustomization|.*\.(?:mk|sh|ya?ml|json|[cm]?[jt]sx?))$/.test(name)) continue;

    const content = readFileSync(absolute, 'utf8');
    try {
      if (/^(?:GNUmakefile|[Mm]akefile)(?:\..*)?$|\.mk$/.test(name)) checkMake(path, content, rootMakeVariables);
      if (/^(?:Dockerfile|Containerfile)(?:\..*)?$/.test(name)) checkDockerfile(path, content);
      if (name.endsWith('.sh')) checkShell(path, content.replace(/^\s*#.*$/gm, ''));
      if (/\.ya?ml$|^Kustomization$/.test(name)) {
        const lineCounter = new LineCounter();
        for (const document of parseAllDocuments(content, { lineCounter })) {
          if (document.errors.length) throw new Error('invalid YAML');
          const object = document.toJS();
          checkManifest(path, object);
          if (isWorkflowYaml(path, object)) checkWorkflowNodeCaps(path, document.contents, lineCounter);
          if (isComposeYaml(path)) checkComposeNodeCaps(path, document.contents, lineCounter);
        }
      }
      if (name === 'package.json') {
        for (const script of Object.values(JSON.parse(content).scripts ?? {})) checkShell(path, script);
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
if (!process.stdin.isTTY && readFileSync(0, 'utf8').split(/\r?\n/).some((line) => attribution.test(line))) {
  report('commit message', 'attribution', 'AI attribution is forbidden');
}
if (violations) process.exitCode = 1;
else console.log('Repository policy checks passed');
