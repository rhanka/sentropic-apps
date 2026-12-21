#!/usr/bin/env node
// Per-workload digest renderer for the sentropic-legacy overlays (Phase 1, Open Point 3).
//
// deploy.yml used to rewrite `ghcr.io/rhanka/sentropic-api` by image name through
// `kustomize edit set image`, which moves api, auth-idp, artifact-content and the
// identity-export CronJob together and leaves sentropic-ui untouched. This script
// instead works in two phases around a kustomize build that the CALLER runs (the
// script never invokes Docker itself, so node always runs inside the pinned node
// image and kustomize inside its pinned image):
//
//   1. --emit-wrapper <dir>: read the committed overlay's baseline render and
//      print a throwaway wrapper kustomization to stdout. The wrapper references
//      the overlay and patches ONLY the targeted workloads, by kind/name/container:
//
//        api-digest              -> Deployment/api (container api)
//                                   + Deployment/auth-idp (container auth-idp)
//        ui-digest               -> Deployment/ui (container ui)
//        artifact-content-digest -> Deployment/artifact-content (container artifact-content)
//        identity-export-digest  -> CronJob sentropic-idp-identity-export (initContainer
//                                   export-replica, prod) or sentropic-idp-identity-sync
//                                   (initContainer replica-sync, preprod)
//
//      The caller writes the wrapper under the repo (gitignored .tmp/), builds it
//      with the pinned kustomize image, and passes the result back:
//
//   2. --verify --rendered <file>: re-derive the patch plan from the baseline,
//      prove that only the targeted workloads' image refs differ from the
//      committed overlay render (every other line byte-identical, checked at
//      container granularity: a sibling container of a targeted multi-container
//      workload must not move either), and print the workload -> image map for
//      the dry-run receipt. Exits 1 on any violation, including a targeted
//      workload missing from the baseline or the rendered manifest.
//
// Each digest is a full `sha256:<64 lowercase hex>` or the literal `keep`, which
// leaves the overlay's committed pin untouched. The kustomize `images:` transformer
// is deliberately NOT used: it matches by image name and cannot target a single
// workload (api, auth-idp, artifact-content and the CronJob share the
// sentropic-api image name).
//
// Patch mechanics: Deployments get strategic-merge patches keyed on the container
// name (only the image field of the named container changes). The CronJob
// initContainer gets a JSON6902 `replace` by list index, because a strategic-merge
// patch there would list-replace the whole initContainer list and drop the sibling
// postgres/s5cmd containers. Every list position is asserted against the baseline
// render before the patch is emitted, so a reordered container list fails closed
// instead of rewriting the wrong container.
//
// Usage:
//   node render-digest-overlay.mjs --overlay <name> --repo-root <dir>
//       --baseline <file> --emit-wrapper <wrapper-dir> [digest flags]
//   node render-digest-overlay.mjs --overlay <name> --repo-root <dir>
//       --baseline <file> --rendered <file> --verify [--print-workloads] [digest flags]
//
// Digest flags: --api-digest, --ui-digest, --artifact-content-digest,
// --identity-export-digest; each defaults to the --keep-digest sentinel (`keep`).
// Paths may be absolute or relative to the repo root; the wrapper directory must
// stay inside the repo root because the caller's Docker daemon may be remote
// (DOCKER_CONTEXT=kiri) and can only mount repo paths. Scratch writes never go
// under /tmp.

import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(SCRIPT_DIR, '../../..');
const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const API_IMAGE = 'ghcr.io/rhanka/sentropic-api';
const UI_IMAGE = 'ghcr.io/rhanka/sentropic-ui';

// Workload targets, by overlay family. `index` is the container's position in its
// list in the rendered output; it is asserted against the baseline render before
// any patch is emitted (fail-closed on reordering). `overlays` lists the overlay
// families that must render this workload; a targeted workload missing from a
// baseline/rendered manifest of one of its overlays is a hard error (fail-closed:
// an upstream rename or a truncated render must never pass silently).
const OVERLAY_FAMILIES = ['preprod', 'prod'];
const TARGETS = [
  {
    input: 'api-digest',
    workloads: [
      { kind: 'Deployment', name: 'api', list: 'containers', container: 'api', index: 0, image: API_IMAGE, overlays: OVERLAY_FAMILIES },
      { kind: 'Deployment', name: 'auth-idp', list: 'containers', container: 'auth-idp', index: 0, image: API_IMAGE, overlays: OVERLAY_FAMILIES },
    ],
  },
  {
    input: 'ui-digest',
    workloads: [
      { kind: 'Deployment', name: 'ui', list: 'containers', container: 'ui', index: 0, image: UI_IMAGE, overlays: OVERLAY_FAMILIES },
    ],
  },
  {
    input: 'artifact-content-digest',
    workloads: [
      {
        kind: 'Deployment',
        name: 'artifact-content',
        list: 'containers',
        container: 'artifact-content',
        index: 0,
        image: API_IMAGE,
        overlays: OVERLAY_FAMILIES,
      },
    ],
  },
  {
    input: 'identity-export-digest',
    workloads: [
      // prod overlay: the export CronJob.
      {
        kind: 'CronJob',
        name: 'sentropic-idp-identity-export',
        list: 'initContainers',
        container: 'export-replica',
        index: 1,
        image: API_IMAGE,
        cronJob: true,
        overlays: ['prod'],
      },
      // preprod overlay: the sync CronJob (same sentropic-api runner image).
      {
        kind: 'CronJob',
        name: 'sentropic-idp-identity-sync',
        list: 'initContainers',
        container: 'replica-sync',
        index: 6,
        image: API_IMAGE,
        cronJob: true,
        overlays: ['preprod'],
      },
    ],
  },
];

// Whether this overlay family must render the workload. An unknown overlay
// (unit tests calling the helpers without one) keeps the historical
// always-required default.
function workloadExpected(workload, overlay) {
  if (!overlay) return true;
  return (workload.overlays ?? OVERLAY_FAMILIES).includes(overlay);
}

function fail(message) {
  console.error(`render-digest-overlay: ${message}`);
  process.exit(1);
}

// Validate one per-workload digest value against the keep sentinel.
// Returns null when valid, an error message otherwise.
export function validateDigestValue(input, value, keepDigest = 'keep') {
  if (value === keepDigest) return null;
  if (!DIGEST_PATTERN.test(value)) {
    return `${input} must be a full lowercase sha256 digest or the literal "${keepDigest}", got: ${value}`;
  }
  return null;
}

function parseArgs(argv) {
  const args = {
    repoRoot: DEFAULT_REPO_ROOT,
    keepDigest: 'keep',
    digests: {},
    overlay: null,
    baseline: null,
    rendered: null,
    emitWrapper: null,
    verify: false,
    printWorkloads: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) fail(`missing value for ${flag}`);
      return argv[i];
    };
    switch (flag) {
      case '--overlay':
        args.overlay = next();
        break;
      case '--repo-root':
        args.repoRoot = resolve(next());
        break;
      case '--keep-digest':
        args.keepDigest = next();
        break;
      case '--baseline':
        args.baseline = next();
        break;
      case '--rendered':
        args.rendered = next();
        break;
      case '--emit-wrapper':
        args.emitWrapper = next();
        break;
      case '--verify':
        args.verify = true;
        break;
      case '--print-workloads':
        args.printWorkloads = true;
        break;
      case '--api-digest':
      case '--ui-digest':
      case '--artifact-content-digest':
      case '--identity-export-digest':
        args.digests[flag.slice(2)] = next();
        break;
      default:
        fail(`unknown argument ${flag}`);
    }
  }
  if (!args.overlay) fail('--overlay is required');
  if (!/^[a-z0-9][a-z0-9/-]*$/.test(args.overlay) || args.overlay.includes('..')) {
    fail(`invalid overlay name: ${args.overlay}`);
  }
  if (!args.baseline) fail('--baseline is required (the committed overlay render)');
  for (const target of TARGETS) {
    const value = args.digests[target.input] ?? args.keepDigest;
    const problem = validateDigestValue(target.input, value, args.keepDigest);
    if (problem) fail(problem);
    args.digests[target.input] = value;
  }
  const emit = args.emitWrapper !== null;
  if (emit === args.verify) {
    fail('choose exactly one mode: --emit-wrapper <dir> or --verify --rendered <file>');
  }
  if (args.verify && !args.rendered) fail('--verify requires --rendered <file>');
  if (emit && args.rendered) fail('--rendered is only valid with --verify');
  return args;
}

function resolveRepoPath(args, path) {
  return isAbsolute(path) ? path : resolve(args.repoRoot, path);
}

// Minimal rendered-manifest reader: splits the kustomize output into documents and
// extracts kind/metadata.name, without a YAML dependency (the script runs inside
// the pinned node image, which carries no packages). Fails closed on a truncated
// render: kustomize always ends its output with a single newline, so a render
// that does not end with one (or ends with a blank line) was cut short and must
// never be planned or mapped from.
export function parseRendered(text) {
  if (!text.endsWith('\n') || text.endsWith('\n\n')) {
    throw new Error('render is truncated: it must end with exactly one newline');
  }
  const documents = [];
  for (const chunk of text.split(/^---\s*$/m)) {
    if (!chunk.trim()) continue;
    const kind = /^kind:\s*(.+)$/m.exec(chunk)?.[1]?.trim();
    const name = /^ {2}name:\s*(.+)$/m.exec(chunk)?.[1]?.trim();
    if (!kind || !name) continue;
    documents.push({ kind, name, text: chunk });
  }
  return documents;
}

// Locate the `image:` line of one container inside a rendered document and return
// the list index plus the current image ref. Kustomize emits list entries as
// `- key: value` blocks where the entry's keys (name, image, ...) appear in any
// order and the dash sits at the same indent as the list key, so an entry is
// delimited by the next `- ` at that indent (or the end of the list) and scanned
// as a whole; only the entry's own keys (indent listIndent + 2, plus the first
// `- key:` line) are considered, never nested structures (env, probes, ...).
export function findContainerImage(docText, list, container) {
  const lines = docText.split('\n');
  const listMatch = lines.findIndex((line) => new RegExp(`^(\\s*)${list}:\\s*$`).test(line));
  if (listMatch < 0) return null;
  const listIndent = lines[listMatch].match(/^(\s*)/)[1].length;
  const entries = [];
  for (let i = listMatch + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent < listIndent) break;
    if (indent === listIndent && !line.startsWith(' '.repeat(listIndent) + '- ')) break;
    if (indent === listIndent && line.startsWith(' '.repeat(listIndent) + '- ')) {
      entries.push({ start: i, end: lines.length });
      if (entries.length > 1) entries[entries.length - 2].end = i;
    }
  }
  for (let index = 0; index < entries.length; index += 1) {
    const { start, end } = entries[index];
    let name = null;
    let image = null;
    let imageLine = -1;
    for (let i = start; i < end; i += 1) {
      const line = lines[i];
      const indent = line.match(/^(\s*)/)[1].length;
      const isFirst = i === start;
      if (indent !== listIndent + 2 && !(isFirst && indent === listIndent)) continue;
      const key = isFirst ? line.trim().replace(/^- /, '') : line.trim();
      const nameMatch = /^name:\s*(.+?)\s*$/.exec(key);
      if (nameMatch && name === null) name = nameMatch[1];
      const imageMatch = /^image:\s*(\S+)\s*$/.exec(key);
      if (imageMatch) {
        image = imageMatch[1];
        imageLine = i;
      }
    }
    if (name === container && image !== null) return { index, container: name, image, line: imageLine };
  }
  return null;
}

function podSpecPrefix(workload) {
  return workload.cronJob ? '/spec/jobTemplate/spec/template/spec' : '/spec/template/spec';
}

// Decide the wrapper patches for a set of digest inputs against a baseline
// render. Returns { patches, applied, errors } where errors lists workloads whose
// baseline shape contradicts the targeting table (fail-closed conditions).
// `overlay` is the overlay family being rendered ('preprod'/'prod'): every
// workload this overlay must render must be present in the baseline with its
// expected container, whatever the digest inputs — a workload missing from the
// baseline (renamed, removed, or unparsed) is an error, never a silent skip,
// so a truncated or drifted render cannot pass vacuously.
export function planPatches(digests, baselineText, keepDigest = 'keep', overlay = null) {
  const patches = [];
  const applied = [];
  const errors = [];
  let documents;
  try {
    documents = parseRendered(baselineText);
  } catch (error) {
    return { patches, applied, errors: [error.message] };
  }
  for (const target of TARGETS) {
    const digest = digests[target.input] ?? keepDigest;
    for (const workload of target.workloads) {
      const doc = documents.find((entry) => entry.kind === workload.kind && entry.name === workload.name);
      if (!doc) {
        if (workloadExpected(workload, overlay)) {
          errors.push(`${workload.kind}/${workload.name} is missing from the baseline render (targeted by ${target.input})`);
        }
        continue; // workload absent from this overlay (e.g. export CronJob in preprod)
      }
      // The other family's identity CronJob must be ABSENT from this overlay's
      // render: its unexpected presence is drift, not an ignorable extra, and
      // mapping or patching it would let a prod CronJob slip into preprod.
      if (overlay && !workloadExpected(workload, overlay)) {
        errors.push(`${workload.kind}/${workload.name} is unexpected in the ${overlay} render (it belongs to the other overlay family)`);
        continue;
      }
      // The container check runs for every rendered workload, including a
      // "keep" input: a kept workload whose target container was renamed or
      // moved must fail closed here, not only later in --verify.
      const found = findContainerImage(doc.text, workload.list, workload.container);
      if (!found) {
        errors.push(`baseline render has no ${workload.list} entry named ${workload.container} in ${workload.kind}/${workload.name}`);
        continue;
      }
      if (digest === keepDigest) continue;
      if (found.index !== workload.index) {
        errors.push(
          `${workload.kind}/${workload.name} ${workload.list}[${found.index}] is ${workload.container}, ` +
            `expected index ${workload.index}; container order changed, refusing to patch by index`,
        );
        continue;
      }
      if (!found.image.startsWith(`${workload.image}@`)) {
        errors.push(`${workload.kind}/${workload.name} ${workload.container} runs ${found.image}, expected ${workload.image}@...`);
        continue;
      }
      const image = `${workload.image}@${digest}`;
      const prefix = podSpecPrefix(workload);
      if (workload.cronJob) {
        // JSON6902 replace by index: a strategic-merge patch on a CronJob initContainer
        // list-replaces the whole list and would drop the sibling containers.
        patches.push(
          [
            `  - target:`,
            `      kind: ${workload.kind}`,
            `      name: ${workload.name}`,
            `    patch: |-`,
            `      - op: replace`,
            `        path: ${prefix}/${workload.list}/${workload.index}/image`,
            `        value: ${image}`,
          ].join('\n'),
        );
      } else {
        // Strategic-merge patch keyed on the container name: touches only the image
        // field of the named container.
        patches.push(
          [
            `  - target:`,
            `      kind: ${workload.kind}`,
            `      name: ${workload.name}`,
            `    patch: |-`,
            `      apiVersion: apps/v1`,
            `      kind: ${workload.kind}`,
            `      metadata:`,
            `        name: ${workload.name}`,
            `      spec:`,
            `        template:`,
            `          spec:`,
            `            ${workload.list}:`,
            `              - name: ${workload.container}`,
            `                image: ${image}`,
          ].join('\n'),
        );
      }
      applied.push({ input: target.input, kind: workload.kind, name: workload.name, container: workload.container, image });
    }
  }
  return { patches, applied, errors };
}

// Collect every image ref in a rendered manifest, in output order, each tagged
// with the line number (1-based) and the kind/name/container of the container
// that owns it, so the isolation check can attribute every changed line to a
// single container (a changed sibling container inside a multi-container
// workload must not hide behind its document).
export function collectImageRefs(text) {
  const refs = [];
  let offset = 0;
  for (const doc of parseRendered(text)) {
    const start = text.indexOf(doc.text, offset);
    offset = start + doc.text.length;
    const lines = doc.text.split('\n');
    // Container name per image line, for both `containers` and `initContainers`
    // lists; image lines outside a known list keep a null container. Entries are
    // delimited exactly like findContainerImage (next `- ` at the list key's
    // indent, or the end of the list) and scanned as a whole: the container name
    // is the entry's `name:` key wherever it appears (kustomize sorts keys, so
    // `image:` can precede `name:`), and only the entry's own keys (indent
    // listIndent + 2, plus the first `- key:` line) are considered, so a nested
    // env/secretKeyRef `name:` can never be attributed to the container.
    const containersByLine = new Map();
    for (const list of ['containers', 'initContainers']) {
      // Every block of this list kind in the document is collected, so a
      // future CRD or document with several pod templates cannot leave later
      // container lists unattributed (container: null). More than one block of
      // the SAME list kind in one document is ambiguous (which pod template
      // owns the image line?) and fails closed instead of guessing.
      const listMatches = [];
      lines.forEach((line, index) => {
        if (new RegExp(`^(\\s*)${list}:\\s*$`).test(line)) listMatches.push(index);
      });
      if (listMatches.length > 1) {
        throw new Error(`${doc.kind}/${doc.name} has ${listMatches.length} ${list} lists; refusing to attribute image refs`);
      }
      for (const listMatch of listMatches) {
        const listIndent = lines[listMatch].match(/^(\s*)/)[1].length;
        const entries = [];
        for (let i = listMatch + 1; i < lines.length; i += 1) {
          const line = lines[i];
          if (!line.trim()) continue;
          const indent = line.match(/^(\s*)/)[1].length;
          if (indent < listIndent) break;
          if (indent === listIndent && !line.startsWith(' '.repeat(listIndent) + '- ')) break;
          if (indent === listIndent && line.startsWith(' '.repeat(listIndent) + '- ')) {
            entries.push({ start: i, end: lines.length });
            if (entries.length > 1) entries[entries.length - 2].end = i;
          }
        }
        for (const { start, end } of entries) {
          let name = null;
          const imageLines = [];
          for (let i = start; i < end; i += 1) {
            const line = lines[i];
            const indent = line.match(/^(\s*)/)[1].length;
            const isFirst = i === start;
            if (indent !== listIndent + 2 && !(isFirst && indent === listIndent)) continue;
            const key = isFirst ? line.trim().replace(/^- /, '') : line.trim();
            const nameMatch = /^name:\s*(.+?)\s*$/.exec(key);
            if (nameMatch && name === null) name = nameMatch[1];
            const imageMatch = /^image:\s*(\S+)\s*$/.exec(key);
            if (imageMatch) imageLines.push(i);
          }
          for (const i of imageLines) containersByLine.set(i, name);
        }
      }
    }
    lines.forEach((line, i) => {
      const match = /^\s*(?:- )?image:\s*(\S+)\s*$/.exec(line);
      if (match) {
        const before = text.slice(0, start).split('\n').length - 1;
        const container = containersByLine.get(i) ?? null;
        refs.push({
          doc: `${doc.kind}/${doc.name}`,
          container,
          key: container ? `${doc.kind}/${doc.name}/${container}` : `${doc.kind}/${doc.name}`,
          line: before + i + 1,
          image: match[1],
        });
      }
    });
  }
  return refs;
}

// Attribute every changed line between a baseline render and a patched render.
// Returns { ok, problems }: ok is true when only the image lines of the exact
// targeted containers in `changedContainers` (kind/name/container strings)
// differ, byte for byte otherwise, and every applied patch actually landed on
// its own container. Isolation is asserted at container granularity: a changed
// image line of a sibling container inside a targeted multi-container workload
// (e.g. a postgres/s5cmd helper of the identity CronJobs) is a violation.
export function checkIsolation(baselineText, renderedText, applied, changedContainers, assertIsolation) {
  const problems = [];
  let baselineRefs;
  let renderedRefs;
  try {
    baselineRefs = collectImageRefs(baselineText);
    renderedRefs = collectImageRefs(renderedText);
  } catch (error) {
    // An ambiguous document (several lists of the same kind) fails closed as an
    // isolation problem rather than crashing the caller.
    return { ok: false, problems: [`cannot attribute image refs: ${error.message}`] };
  }
  if (baselineRefs.length !== renderedRefs.length) {
    problems.push(`image ref count changed (${baselineRefs.length} -> ${renderedRefs.length})`);
    return { ok: false, problems };
  }
  const baselineLines = baselineText.split('\n');
  const renderedLines = renderedText.split('\n');
  if (baselineLines.length !== renderedLines.length) {
    problems.push(`line count changed (${baselineLines.length} -> ${renderedLines.length})`);
    return { ok: false, problems };
  }
  const diffs = [];
  for (let i = 0; i < baselineLines.length; i += 1) {
    if (baselineLines[i] === renderedLines[i]) continue;
    diffs.push({ line: i + 1, from: baselineLines[i], to: renderedLines[i] });
  }
  for (const diff of diffs) {
    const ref = renderedRefs.find((entry) => entry.line === diff.line);
    const key = ref?.key ?? '';
    const isImageLine = /^\s*(?:- )?image:/.test(diff.from) && /^\s*(?:- )?image:/.test(diff.to);
    if (!isImageLine) {
      problems.push(`non-image line ${diff.line} changed: ${JSON.stringify(diff.from)} -> ${JSON.stringify(diff.to)}`);
      continue;
    }
    if (assertIsolation && !changedContainers.has(key)) {
      problems.push(`image ref of untouched container ${key || '<unknown>'} changed on line ${diff.line}`);
    }
  }
  // Every diff must be an applied patch landing on its own container, and every
  // applied patch must land: the changed-line set and the applied set must
  // correspond one to one, so a sibling container mutation cannot pass.
  const appliedKeys = new Set(applied.map((entry) => `${entry.kind}/${entry.name}/${entry.container}`));
  for (const diff of diffs) {
    const ref = renderedRefs.find((entry) => entry.line === diff.line);
    if (ref && !appliedKeys.has(ref.key)) {
      problems.push(`changed image line ${diff.line} (${ref.key}) matches no applied patch`);
    }
  }
  for (const entry of applied) {
    const key = `${entry.kind}/${entry.name}/${entry.container}`;
    const ref = renderedRefs.find((r) => r.key === key && r.image === entry.image);
    if (!ref) {
      problems.push(`patched image ${entry.image} not found in ${key}`);
      continue;
    }
    const baselineRef = baselineRefs.find((r) => r.line === ref.line);
    if (!baselineRef || baselineRef.image === entry.image) {
      problems.push(`patched image ${entry.image} did not change line ${ref.line} of ${key}`);
    }
  }
  return { ok: problems.length === 0, problems };
}

// The workload -> image map recorded in the dry-run receipt: one entry per
// targetable workload container, with the image actually rendered (committed pin
// when the digest is "keep"). Other containers of a multi-container workload
// (postgres/s5cmd helpers in the CronJobs) are deliberately not listed: they are
// never retargeted. `overlay` is the overlay family being rendered: every
// workload this overlay must render must be found, or the map fails closed.
export function workloadImageMap(renderedText, overlay = null) {
  let documents;
  try {
    documents = parseRendered(renderedText);
  } catch (error) {
    return { error: error.message };
  }
  const workloads = {};
  for (const target of TARGETS) {
    for (const workload of target.workloads) {
      const doc = documents.find((entry) => entry.kind === workload.kind && entry.name === workload.name);
      if (!doc) {
        if (workloadExpected(workload, overlay)) {
          return { error: `workload ${workload.kind}/${workload.name} missing from render` };
        }
        continue;
      }
      // The other family's identity CronJob must be absent from this overlay's
      // render; its unexpected presence is drift and fails closed (see
      // planPatches).
      if (overlay && !workloadExpected(workload, overlay)) {
        return { error: `workload ${workload.kind}/${workload.name} is unexpected in the ${overlay} render (it belongs to the other overlay family)` };
      }
      const found = findContainerImage(doc.text, workload.list, workload.container);
      if (!found) return { error: `workload ${workload.kind}/${workload.name} ${workload.container} not found in render` };
      workloads[`${workload.kind}/${workload.name}/${workload.container}`] = found.image;
    }
  }
  return { workloads };
}

export function overlayFamily(overlay) {
  // 'preprod-a4' and 'prod-a4' are the A4 runtime overlays applied live and
  // derive from the preprod and prod families respectively. 'restore-a4/runtime'
  // renders neither targeted family.
  if (OVERLAY_FAMILIES.includes(overlay)) return overlay;
  if (overlay === 'preprod-a4') return 'preprod';
  if (overlay === 'prod-a4') return 'prod';
  return null;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const baselineText = readFileSync(resolveRepoPath(args, args.baseline), 'utf8');
  const overlayDir = join(args.repoRoot, 'apps/sentropic-legacy/deploy/k8s/overlays', args.overlay);
  const family = overlayFamily(args.overlay);
  const plan = planPatches(args.digests, baselineText, args.keepDigest, family);
  if (plan.errors.length) fail(plan.errors.join('; '));

  if (args.emitWrapper !== null) {
    // The wrapper must live inside the repo root: the caller's Docker daemon may
    // be remote (DOCKER_CONTEXT=kiri), so only repo paths are mountable.
    const wrapperDir = resolveRepoPath(args, args.emitWrapper);
    if (relative(args.repoRoot, wrapperDir).startsWith('..')) {
      fail('--emit-wrapper directory must stay inside the repo root (the Docker daemon may be remote)');
    }
    // Relative reference from the wrapper directory to the overlay: kustomize
    // refuses absolute resource roots outside the current root.
    const overlayRef = relative(wrapperDir, overlayDir);
    const kustomization = [
      `apiVersion: kustomize.config.k8s.io/v1beta1`,
      `kind: Kustomization`,
      `# Throwaway wrapper generated by render-digest-overlay.mjs; not committed.`,
      `resources:`,
      `  - ${overlayRef}`,
      ...(plan.patches.length ? ['patches:', ...plan.patches] : []),
      '',
    ].join('\n');
    process.stdout.write(kustomization);
    return;
  }

  // Verify mode: prove isolation against the committed overlay render and print
  // the workload -> image map for the receipt.
  const renderedText = readFileSync(resolveRepoPath(args, args.rendered), 'utf8');
  const changedContainers = new Set(plan.applied.map((entry) => `${entry.kind}/${entry.name}/${entry.container}`));
  const isolation = checkIsolation(baselineText, renderedText, plan.applied, changedContainers, true);
  if (!isolation.ok) fail(`isolation: ${isolation.problems.join('; ')}`);
  if (args.printWorkloads) {
    const { workloads, error } = workloadImageMap(renderedText, family);
    if (error) fail(error);
    process.stdout.write(`${JSON.stringify(workloads, null, 2)}\n`);
  }
}

// Run the CLI only when executed directly, not when imported by tests.
const invokedAsScript = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsScript) main();
