import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const LEADING_VULN_ID_RE = /^(CVE-\d{4}-\d{4,}|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})(?:_|$)/i;
const SOURCE_VULN_ID_RE = /\b(CVE-\d{4}-\d{4,}|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})\b/gi;
const ACCEPTED_STATUSES = new Set(['accepted', 'accepted_temporary']);
const YAML_TAG_OR_ANCHOR_RE = /^(?:[&*!]|<<:)/;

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

function isValidIsoDate(value) {
  const match = DATE_RE.exec(String(value ?? ''));
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year
    && dt.getUTCMonth() === month - 1
    && dt.getUTCDate() === day
  );
}

function stripInlineComment(raw) {
  const leading = raw.trimStart();
  if (!leading.startsWith("'") && !leading.startsWith('"')) {
    // Plain (unquoted) scalar: apostrophes/quotes inside the text (e.g. "image's") are literal.
    for (let i = 0; i < raw.length; i += 1) {
      if (raw[i] === '#' && (i === 0 || /\s/.test(raw[i - 1]))) {
        return raw.slice(0, i).trimEnd();
      }
    }
    return raw.trimEnd();
  }

  let quote = null;
  let started = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (!started) {
      if (/\s/.test(ch)) continue;
      quote = ch;
      started = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && raw[i + 1] === "'") {
        i += 1;
      } else if (ch === "'") {
        quote = null;
      }
    } else if (quote === '"') {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '"') {
        quote = null;
      }
    } else if (ch === '#' && /\s/.test(raw[i - 1])) {
      return raw.slice(0, i).trimEnd();
    }
  }
  if (quote !== null) {
    throw new Error(`Unterminated quoted scalar: ${raw}`);
  }
  return raw.trimEnd();
}

function parseScalar(raw, lineNumber) {
  const trimmed = stripInlineComment(raw).trim();
  if (trimmed === '') return '';
  if (YAML_TAG_OR_ANCHOR_RE.test(trimmed)) {
    throw new Error(`Unsupported YAML anchor/alias/tag at line ${lineNumber}: ${trimmed}`);
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed);
    } catch {
      throw new Error(`Invalid double-quoted scalar at line ${lineNumber}: ${trimmed}`);
    }
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    throw new Error(`Unsupported YAML flow collection at line ${lineNumber}: ${trimmed}`);
  }
  return trimmed;
}

function normalizeVulnId(id) {
  if (id.toUpperCase().startsWith('CVE-')) {
    return id.toUpperCase();
  }
  if (id.toUpperCase().startsWith('GHSA-')) {
    return `GHSA-${id.slice(5).toLowerCase()}`;
  }
  return id;
}

/**
 * Extract canonical CVE / GHSA IDs from a vulnerability register entry key
 * and its optional source advisory URL.
 */
export function extractVulnIds(entry) {
  const ids = new Set();
  const keyMatch = LEADING_VULN_ID_RE.exec(entry.id);
  if (keyMatch) {
    ids.add(normalizeVulnId(keyMatch[1]));
  }
  if (entry.source) {
    for (const match of entry.source.matchAll(SOURCE_VULN_ID_RE)) {
      ids.add(normalizeVulnId(match[1]));
    }
  }
  return [...ids];
}

/**
 * Strict subset YAML parser for rhanka/sentropic .security/vulnerability-register.yaml.
 * Fails closed on tabs, unexpected top-level keys, unknown indentation, anchors/aliases/tags,
 * duplicate entry or field keys, and unsupported flow collections.
 */
export function parseVulnerabilityRegister(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new Error('Vulnerability register is empty');
  }

  const lines = text.split(/\r?\n/);
  let section = 'root';
  let currentEntry = null;
  let inBlockScalar = false;
  let blockField = null;
  let blockStyle = null;
  let blockLines = [];
  const entries = [];
  const seenEntries = new Set();

  function flushBlockScalar() {
    if (!inBlockScalar || !currentEntry || !blockField) return;
    const joined = blockStyle?.startsWith('>')
      ? blockLines.join(' ').trim()
      : blockLines.join('\n').trimEnd();
    currentEntry[blockField] = joined;
    inBlockScalar = false;
    blockField = null;
    blockStyle = null;
    blockLines = [];
  }

  for (let i = 0; i < lines.length; i += 1) {
    const lineNumber = i + 1;
    const rawLine = lines[i];

    if (rawLine.includes('\t')) {
      throw new Error(`Unsupported tab indentation at line ${lineNumber}`);
    }
    if (rawLine === '---' || rawLine === '...') {
      throw new Error(`Unsupported multi-document YAML marker at line ${lineNumber}`);
    }

    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      if (inBlockScalar) blockLines.push('');
      continue;
    }

    const indent = /^ */.exec(rawLine)[0].length;

    if (inBlockScalar) {
      if (indent >= 8) {
        blockLines.push(rawLine.slice(8));
        continue;
      }
      flushBlockScalar();
    }

    if (section === 'root') {
      if (indent !== 0 || trimmed !== 'vulnerability_register:') {
        throw new Error(`Expected top-level "vulnerability_register:" at line ${lineNumber}: ${rawLine}`);
      }
      section = 'register';
      continue;
    }

    if (section === 'register' || section === 'metadata') {
      if (indent === 0) {
        throw new Error(`Unexpected top-level key at line ${lineNumber}: ${rawLine}`);
      }
      if (indent === 2) {
        if (/^metadata:\s*$/.test(trimmed)) {
          section = 'metadata';
          continue;
        }
        if (/^vulnerabilities:\s*$/.test(trimmed)) {
          section = 'vulnerabilities';
          continue;
        }
        if (/^vulnerabilities:\s*\{\s*\}\s*$/.test(trimmed)) {
          section = 'vulnerabilities-empty';
          continue;
        }
        throw new Error(`Unexpected key under vulnerability_register at line ${lineNumber}: ${rawLine}`);
      }
      if (section === 'metadata' && indent >= 4) {
        if (YAML_TAG_OR_ANCHOR_RE.test(trimmed)) {
          throw new Error(`Unsupported YAML anchor/alias/tag at line ${lineNumber}: ${rawLine}`);
        }
        continue;
      }
      throw new Error(`Unexpected indentation (${indent}) at line ${lineNumber}: ${rawLine}`);
    }

    if (section === 'vulnerabilities-empty') {
      throw new Error(`Unexpected content after empty vulnerabilities map at line ${lineNumber}: ${rawLine}`);
    }

    if (section === 'vulnerabilities') {
      if (indent <= 2) {
        throw new Error(`Unexpected key after vulnerabilities section at line ${lineNumber}: ${rawLine}`);
      }
      if (indent === 4) {
        const entryMatch = /^ {4}([^\s#:][^:]*):\s*(?:#.*)?$/.exec(rawLine);
        if (!entryMatch) {
          throw new Error(`Invalid vulnerability entry header at line ${lineNumber}: ${rawLine}`);
        }
        const id = entryMatch[1];
        if (YAML_TAG_OR_ANCHOR_RE.test(id)) {
          throw new Error(`Unsupported YAML anchor/alias/tag in entry id at line ${lineNumber}: ${id}`);
        }
        if (seenEntries.has(id)) {
          throw new Error(`Duplicate vulnerability entry "${id}" at line ${lineNumber}`);
        }
        seenEntries.add(id);
        currentEntry = { id };
        entries.push(currentEntry);
        continue;
      }
      if (indent === 6) {
        if (!currentEntry) {
          throw new Error(`Field before any vulnerability entry at line ${lineNumber}: ${rawLine}`);
        }
        const fieldMatch = /^ {6}([a-z_]+):(.*)$/.exec(rawLine);
        if (!fieldMatch) {
          throw new Error(`Invalid vulnerability entry field at line ${lineNumber}: ${rawLine}`);
        }
        const fieldName = fieldMatch[1];
        if (fieldName in currentEntry) {
          throw new Error(`Duplicate field "${fieldName}" in entry "${currentEntry.id}" at line ${lineNumber}`);
        }
        const valueRaw = fieldMatch[2];
        const valueTrimmed = stripInlineComment(valueRaw).trim();
        if (/^[|>][-+]?$/.test(valueTrimmed)) {
          inBlockScalar = true;
          blockField = fieldName;
          blockStyle = valueTrimmed;
          blockLines = [];
          continue;
        }
        currentEntry[fieldName] = parseScalar(valueRaw, lineNumber);
        continue;
      }
      throw new Error(`Unexpected indentation (${indent}) inside vulnerabilities at line ${lineNumber}: ${rawLine}`);
    }
  }

  flushBlockScalar();

  if (section !== 'vulnerabilities' && section !== 'vulnerabilities-empty') {
    throw new Error('Vulnerability register is missing "vulnerabilities:" section');
  }

  return entries;
}

/**
 * Convert parsed vulnerability register entries into a deterministic .trivyignore body.
 * Only active accepted entries (status accepted or accepted_temporary) with a valid
 * unexpired review_due >= today (UTC YYYY-MM-DD) are included.
 */
export function buildTrivyIgnore(entries, options = {}) {
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  if (!isValidIsoDate(today)) {
    throw new Error(`Invalid --today date (expected YYYY-MM-DD): ${String(today)}`);
  }

  const acceptedById = new Map();
  let expired = 0;
  let skippedStatus = 0;
  let skippedNoId = 0;
  let skippedInvalidDate = 0;

  for (const entry of entries) {
    const status = String(entry.status ?? '').trim();
    if (!ACCEPTED_STATUSES.has(status)) {
      skippedStatus += 1;
      continue;
    }

    const reviewDue = String(entry.review_due ?? '').trim();
    if (!isValidIsoDate(reviewDue)) {
      skippedInvalidDate += 1;
      continue;
    }
    if (reviewDue < today) {
      expired += 1;
      continue;
    }

    const ids = extractVulnIds(entry);
    if (ids.length === 0) {
      skippedNoId += 1;
      continue;
    }

    for (const id of ids) {
      const existing = acceptedById.get(id);
      if (!existing || reviewDue > existing.reviewDue) {
        acceptedById.set(id, { id, entryId: entry.id, reviewDue, status });
      }
    }
  }

  const sorted = [...acceptedById.values()].sort((a, b) => a.id.localeCompare(b.id));
  const lines = [
    `# Generated from .security/vulnerability-register.yaml (as of ${today} UTC)`,
    '# Only status=accepted|accepted_temporary entries with valid review_due >= today are listed.',
  ];
  for (const item of sorted) {
    lines.push(`# ${item.entryId} (status=${item.status}, review_due=${item.reviewDue})`);
    lines.push(item.id);
  }

  return {
    content: `${lines.join('\n')}\n`,
    summary: {
      today,
      total: entries.length,
      accepted: sorted.length,
      expired,
      skippedStatus,
      skippedNoId,
      skippedInvalidDate,
      ids: sorted.map((item) => item.id),
    },
  };
}

function main(argv) {
  const args = parseArgs(argv);
  if (!args.register || !args.out) {
    process.stderr.write(
      'Usage: build-trivyignore.mjs --register <vulnerability-register.yaml> --out <.trivyignore> [--today YYYY-MM-DD]\n',
    );
    process.exit(2);
  }

  const text = readFileSync(args.register, 'utf8');
  const entries = parseVulnerabilityRegister(text);
  const { content, summary } = buildTrivyIgnore(entries, { today: args.today });
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, content);
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
