#!/usr/bin/env node
// Workload -> container -> image extractor for the sentropic-legacy dry-run
// receipt verification (Phase 1, Open Point 3, review round 3).
//
// deploy.yml used to derive the expected receipt workload map with an awk
// extractor embedded in the workflow. That extractor was only regex-checked by
// the contract tests, never executed, and its failure modes (truncated input,
// quoted or trailing-space values, a silently skipped workload) kept producing
// review findings. This module replaces it: a small, dependency-free Node
// program that parses a rendered multi-document YAML and prints the
// workload -> image map for an explicit expected workload list, so the check
// is unit-tested in CI like any other code.
//
// It is deliberately separate from render-digest-overlay.mjs: the receipt
// verification must not inherit the renderer's parsing leniency, and the two
// checks stay independent.
//
// Fail-closed contract (any violation exits 1 with a message on stderr):
//   - a required workload is missing from the render (per overlay family: only
//     the prod-only CronJob/sentropic-idp-identity-export/export-replica may be
//     absent from the preprod render, and only the preprod-only
//     CronJob/sentropic-idp-identity-sync/replica-sync from the prod render —
//     each absence is an explicit per-family expectation, never a generic
//     "skip when extraction fails");
//   - a required container is missing from its workload's list;
//   - a workload or a container matches more than once (duplicate match);
//   - the input is truncated or malformed (no final newline, a document
//     separator inside a document, a document without exactly one apiVersion,
//     kind, metadata block and metadata name, an unterminated list);
//   - a promoted digest key in `digests` that is not a known workload input
//     (a typoed or wrong-family key must fail closed instead of being silently
//     ignored, which would return the un-overlaid committed pin);
//   - a name or image value is quoted or carries trailing whitespace (such
//     values are normalised away by lenient parsers and would compare unequal
//     or match the wrong entry);
//   - a targeted line carries non-canonical spacing after the colon (kustomize
//     always emits exactly one space after `key:`; anything else is rejected
//     rather than normalised, so a hand-edited or drifted line cannot slip
//     through a lenient reader);
//   - the other family's identity CronJob is PRESENT in the render (a drifted
//     preprod render that unexpectedly carries the prod-only export CronJob —
//     or vice versa — is an unexpected workload, not an ignorable one).
//
// CLI (every input through environment variables, no command-line interpolation
// in the caller's run block):
//   RECEIPT_WORKLOADS_RENDER   path of the rendered multi-document YAML
//   RECEIPT_WORKLOADS_OVERLAY  overlay family: "preprod" or "prod"
//   RECEIPT_WORKLOADS_DIGESTS  optional JSON object mapping workload keys
//                              ("Kind/name/container") to a full sha256 digest
//                              that replaces the rendered pin's digest
// Prints the workload -> image map as JSON on stdout.
//
// The module never invokes Docker and never writes files; the caller runs it
// with the node already on the runner (or inside the pinned node image).

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const PINNED_IMAGE_PATTERN = /^[^\s@]+@sha256:[a-f0-9]{64}$/;
const OVERLAY_FAMILIES = ['preprod', 'prod'];

// The explicit expected workload list, per overlay family. `overlays` lists the
// families that must render the workload; the identity CronJob of the other
// family is the only workload allowed to be absent, by explicit expectation.
const TARGETS = [
  { kind: 'Deployment', name: 'api', list: 'containers', container: 'api', overlays: OVERLAY_FAMILIES },
  { kind: 'Deployment', name: 'auth-idp', list: 'containers', container: 'auth-idp', overlays: OVERLAY_FAMILIES },
  { kind: 'Deployment', name: 'ui', list: 'containers', container: 'ui', overlays: OVERLAY_FAMILIES },
  {
    kind: 'Deployment',
    name: 'artifact-content',
    list: 'containers',
    container: 'artifact-content',
    overlays: OVERLAY_FAMILIES,
  },
  {
    kind: 'CronJob',
    name: 'sentropic-idp-identity-sync',
    list: 'initContainers',
    container: 'replica-sync',
    overlays: ['preprod'],
  },
  {
    kind: 'CronJob',
    name: 'sentropic-idp-identity-export',
    list: 'initContainers',
    container: 'export-replica',
    overlays: ['prod'],
  },
];

export function workloadKey(workload) {
  return `${workload.kind}/${workload.name}/${workload.container}`;
}

// Whether this overlay family must render the workload. An unknown overlay
// family is rejected by the CLI before this is ever consulted.
export function workloadExpected(workload, overlay) {
  return workload.overlays.includes(overlay);
}

function indentOf(line) {
  return line.length - line.trimStart().length;
}

// A strict scalar: no YAML quotes, no leading or trailing whitespace, no
// comment. Kustomize emits plain scalars; anything else is rejected rather
// than normalised, because a lenient parse could compare unequal or match the
// wrong entry.
function strictScalar(raw, what) {
  if (raw === '') throw new Error(`${what} is empty`);
  if (raw !== raw.trim()) throw new Error(`${what} has leading or trailing whitespace: ${JSON.stringify(raw)}`);
  if (/^["']/.test(raw) || /["']$/.test(raw)) {
    throw new Error(`${what} is quoted: ${JSON.stringify(raw)}`);
  }
  if (/\s#\s?|\s#$/.test(raw)) throw new Error(`${what} carries a YAML comment: ${JSON.stringify(raw)}`);
  return raw;
}

// The value of a `key: value` line, read with canonical spacing: kustomize
// always emits exactly one space after the colon, so anything else (extra
// spaces, a tab, no space at all) is rejected rather than normalised away.
// `prefix` is the line up to and including the colon; the caller has already
// matched the key, so the line must be exactly `prefix` + one space + value.
function canonicalValue(line, prefix, what) {
  if (!line.startsWith(`${prefix} `)) {
    throw new Error(`${what} has non-canonical spacing after the colon (kustomize emits exactly one space): ${JSON.stringify(line)}`);
  }
  return strictScalar(line.slice(prefix.length + 1), what);
}

// Split a rendered manifest into documents and extract kind/metadata.name with
// a strict reader: every document must carry exactly one column-0 apiVersion
// and kind, one column-0 metadata block, and exactly one `  name:` key inside
// that block (scoped to the block, so key ordering elsewhere cannot confuse
// it). Returns [{ kind, name, lines }].
export function parseDocuments(text) {
  if (text.includes('\r')) throw new Error('render contains CR characters');
  if (!text.endsWith('\n')) throw new Error('render is truncated: it does not end with a newline');
  if (text.endsWith('\n\n')) throw new Error('render is truncated: it ends with a blank line');
  const documents = [];
  for (const chunk of text.split(/^---[ \t]*$/m)) {
    if (!chunk.trim()) continue;
    const lines = chunk.split('\n');
    // The split leaves a trailing empty string from the final newline; a
    // document must not contain an interior document separator either.
    if (lines.some((line) => /^---[ \t]*$/.test(line))) {
      throw new Error('render contains a document separator inside a document');
    }
    const apiVersions = lines.filter((line) => /^apiVersion:/.test(line));
    const kinds = lines.filter((line) => /^kind:/.test(line));
    if (apiVersions.length !== 1) throw new Error(`document has ${apiVersions.length} apiVersion lines`);
    if (kinds.length !== 1) throw new Error(`document has ${kinds.length} kind lines`);
    const kind = canonicalValue(kinds[0], 'kind:', 'kind');
    const metadataIndex = lines.findIndex((line) => /^metadata:[ \t]*$/.test(line));
    if (metadataIndex < 0) throw new Error(`document ${kind} has no column-0 metadata block`);
    const names = [];
    for (let i = metadataIndex + 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line.trim()) continue;
      if (indentOf(line) === 0) break;
      if (/^ {2}name:/.test(line)) names.push(line);
    }
    if (names.length !== 1) {
      throw new Error(`document ${kind} has ${names.length} metadata name keys (expected exactly 1)`);
    }
    const name = canonicalValue(names[0], '  name:', `metadata.name of ${kind}`);
    documents.push({ kind, name, lines });
  }
  if (documents.length === 0) throw new Error('render contains no YAML document');
  return documents;
}

// Parse one `containers:`/`initContainers:` list block of a document into its
// entries. An entry starts at a `- ` line at the list key's indent and owns the
// keys at listIndent + 2 (plus its own dash line); nested structures (env,
// probes, secretKeyRef) sit deeper and are never mistaken for entry keys.
// Returns [{ name, image }] in list order. Throws on a quoted or
// trailing-space name/image value and on an entry with no name.
function parseListEntries(lines, listIndex, list) {
  const listIndent = indentOf(lines[listIndex]);
  const entries = [];
  let current = null;
  for (let i = listIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const indent = indentOf(line);
    if (indent < listIndent) break;
    if (indent === listIndent) {
      if (!line.startsWith(' '.repeat(listIndent) + '- ')) break;
      current = { name: null, image: null };
      entries.push(current);
      // The dash line itself may carry the first key (`- name: x`).
      const dashKey = /^([A-Za-z][A-Za-z0-9]*):/.exec(line.slice(listIndent + 2));
      if (dashKey) {
        assignEntryKey(current, dashKey[1], line.slice(listIndent + 2), dashKey[1].length + 1, list);
      }
      continue;
    }
    if (!current) throw new Error(`${list} list has content before its first entry`);
    if (indent !== listIndent + 2) continue;
    const key = /^([A-Za-z][A-Za-z0-9]*):/.exec(line.slice(listIndent + 2));
    if (key) assignEntryKey(current, key[1], line.slice(listIndent + 2), key[1].length + 1, list);
  }
  if (entries.length === 0) throw new Error(`${list} list is empty`);
  for (const entry of entries) {
    if (entry.name === null) throw new Error(`${list} list has an entry with no name key`);
  }
  return entries;
}

// Assign one `name:`/`image:` entry key. `keyLine` is the raw line fragment
// holding the key (dash-line fragment or indented line fragment) and
// `prefixLength` the length of `key:` inside it; the value must follow with
// exactly one space (kustomize emits canonical spacing), never normalised.
function assignEntryKey(entry, key, keyLine, prefixLength, list) {
  if (key !== 'name' && key !== 'image') return;
  const value = canonicalValue(keyLine, keyLine.slice(0, prefixLength), `${list} entry ${key}`);
  if (key === 'name') {
    if (entry.name !== null) throw new Error(`${list} entry has two name keys`);
    entry.name = value;
  } else {
    if (entry.image !== null) throw new Error(`${list} entry ${entry.name ?? '?'} has two image keys`);
    entry.image = value;
  }
}

// Extract the image ref of one container of one document. Fails closed on a
// missing list, a missing container, or a duplicate match (the container name
// appearing twice in the same list, or the list key appearing twice in the
// document).
export function findContainerImage(doc, list, container) {
  const listIndexes = [];
  doc.lines.forEach((line, index) => {
    if (new RegExp(`^(\\s*)${list}:[ \\t]*$`).test(line)) listIndexes.push(index);
  });
  if (listIndexes.length === 0) {
    throw new Error(`${doc.kind}/${doc.name} has no ${list} list`);
  }
  if (listIndexes.length > 1) {
    throw new Error(`${doc.kind}/${doc.name} has ${listIndexes.length} ${list} lists (ambiguous)`);
  }
  const entries = parseListEntries(doc.lines, listIndexes[0], list);
  const matches = entries.filter((entry) => entry.name === container);
  if (matches.length === 0) {
    throw new Error(`${doc.kind}/${doc.name} has no ${list} entry named ${container}`);
  }
  if (matches.length > 1) {
    throw new Error(`${doc.kind}/${doc.name} has ${matches.length} ${list} entries named ${container}`);
  }
  const image = matches[0].image;
  if (image === null) {
    throw new Error(`${doc.kind}/${doc.name} ${list} entry ${container} has no image key`);
  }
  return image;
}

// The workload -> image map of a rendered manifest for one overlay family.
// Every workload the family must render must be present with its container;
// only the other family's identity CronJob may be absent, by explicit
// expectation — and its PRESENCE is an unexpected workload that fails closed
// (a drifted preprod render carrying the prod-only export CronJob, or vice
// versa, must never be mapped). `digests` optionally maps workload keys to a
// full sha256 digest that replaces the rendered pin's digest (the promoted
// inputs of the dispatch being verified); any key that is not a known
// workload input is rejected. Returns { workloads } or throws.
export function receiptWorkloadMap(renderedText, overlay, digests = {}) {
  if (!OVERLAY_FAMILIES.includes(overlay)) {
    throw new Error(`unknown overlay family: ${JSON.stringify(overlay)}`);
  }
  for (const [key, digest] of Object.entries(digests)) {
    const target = TARGETS.find((entry) => workloadKey(entry) === key);
    if (!target) {
      throw new Error(`promoted digest key is not a known workload input: ${JSON.stringify(key)}`);
    }
    if (!workloadExpected(target, overlay)) {
      throw new Error(
        `promoted digest key ${JSON.stringify(key)} belongs to the other overlay family, not ${overlay}`,
      );
    }
    if (!DIGEST_PATTERN.test(digest)) {
      throw new Error(`promoted digest for ${key} is not a full lowercase sha256: ${JSON.stringify(digest)}`);
    }
  }
  const documents = parseDocuments(renderedText);
  const workloads = {};
  for (const target of TARGETS) {
    const key = workloadKey(target);
    const matches = documents.filter((doc) => doc.kind === target.kind && doc.name === target.name);
    if (matches.length === 0) {
      if (workloadExpected(target, overlay)) {
        throw new Error(`workload ${target.kind}/${target.name} is missing from the ${overlay} render`);
      }
      continue; // the other family's identity CronJob: absent by explicit expectation
    }
    if (!workloadExpected(target, overlay)) {
      throw new Error(
        `workload ${target.kind}/${target.name} is unexpected in the ${overlay} render (it belongs to the other overlay family)`,
      );
    }
    if (matches.length > 1) {
      throw new Error(`workload ${target.kind}/${target.name} matches ${matches.length} documents`);
    }
    let image = findContainerImage(matches[0], target.list, target.container);
    if (!PINNED_IMAGE_PATTERN.test(image)) {
      throw new Error(`${key} runs a non-digest-pinned image: ${JSON.stringify(image)}`);
    }
    const promoted = digests[key];
    if (promoted !== undefined) image = `${image.slice(0, image.indexOf('@'))}@${promoted}`;
    workloads[key] = image;
  }
  return { workloads };
}

function fail(message) {
  console.error(`receipt-workloads: ${message}`);
  process.exit(1);
}

function main() {
  const renderPath = process.env.RECEIPT_WORKLOADS_RENDER;
  const overlay = process.env.RECEIPT_WORKLOADS_OVERLAY;
  if (!renderPath) fail('RECEIPT_WORKLOADS_RENDER is required');
  if (!overlay) fail('RECEIPT_WORKLOADS_OVERLAY is required (preprod or prod)');
  let digests = {};
  const rawDigests = process.env.RECEIPT_WORKLOADS_DIGESTS;
  if (rawDigests) {
    try {
      digests = JSON.parse(rawDigests);
    } catch {
      fail(`RECEIPT_WORKLOADS_DIGESTS is not valid JSON: ${JSON.stringify(rawDigests)}`);
    }
    if (typeof digests !== 'object' || digests === null || Array.isArray(digests)) {
      fail('RECEIPT_WORKLOADS_DIGESTS must be a JSON object mapping workload keys to sha256 digests');
    }
  }
  let text;
  try {
    text = readFileSync(renderPath, 'utf8');
  } catch (error) {
    fail(`cannot read ${renderPath}: ${error.message}`);
  }
  try {
    const { workloads } = receiptWorkloadMap(text, overlay, digests);
    process.stdout.write(`${JSON.stringify(workloads, null, 2)}\n`);
  } catch (error) {
    fail(error.message);
  }
}

// Run the CLI only when executed directly, not when imported by tests.
const invokedAsScript = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsScript) main();
