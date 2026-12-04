import { createHash, sign, verify, type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import { dirname } from 'node:path';

type Details = Readonly<Record<string, string | number | boolean | null>>;
type Head = Readonly<{ index: number; hash: string; sig: string }>;
type Anchor = Pick<Head, 'index' | 'hash'>;

const message = (body: string) => Buffer.from('lms.audit/v1\0' + body);
const signedLine = (body: string, sig: string) => body.slice(0, -1) + ',"sig":"' + sig + '"}';
const hashLine = (line: string) => createHash('sha256').update(line).digest('hex');

export function createAudit(path: string, key: KeyObject) {
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') throw new Error('audit_unavailable');
  const fd = fs.openSync(path, 'ax', 0o600);
  let closed = false;
  let failed = false;
  let head: Head | undefined;

  function write(event: string, details: Details): Head {
    if (failed || closed) throw new Error('audit_unavailable');
    const index = head ? head.index + 1 : 0;
    try {
      const body = JSON.stringify({ index, prevHash: head?.hash ?? null, event, details });
      const sig = sign(null, message(body), key).toString('base64url');
      const line = signedLine(body, sig);
      const bytes = Buffer.from(line + '\n');
      if (fs.writeSync(fd, bytes) !== bytes.length) throw new Error('short audit write');
      fs.fsyncSync(fd);
      head = { index, hash: hashLine(line), sig };
      return { ...head };
    } catch (cause) {
      // A failed write or sync can leave bytes on disk. Refuse further appends.
      failed = true;
      throw new Error('audit_unavailable', { cause });
    }
  }

  try {
    write('genesis', {});
    const parent = fs.openSync(dirname(path), 'r');
    try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
  } catch (cause) {
    fs.closeSync(fd);
    throw new Error('audit_unavailable', { cause });
  }

  return {
    append(event: string, details: Details = {}) {
      if (!event || event === 'genesis') throw new Error('audit_unavailable');
      return write(event, details);
    },
    close() {
      if (closed) return;
      closed = true;
      fs.closeSync(fd);
    },
  };
}

export function verifyAudit(log: Buffer, key: KeyObject, anchor?: Anchor): Head {
  const text = log.toString('utf8');
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519' ||
      !text.endsWith('\n') || !Buffer.from(text).equals(log)) throw new Error('invalid_audit');
  let head: Head | undefined;
  let anchored = anchor === undefined;
  for (const line of text.slice(0, -1).split('\n')) {
    const { index, prevHash, event, details, sig } = JSON.parse(line);
    const body = JSON.stringify({ index, prevHash, event, details });
    if (index !== (head ? head.index + 1 : 0) || prevHash !== (head?.hash ?? null) ||
        typeof event !== 'string' || !event || (event === 'genesis') !== (index === 0) ||
        !details || typeof details !== 'object' || Array.isArray(details) ||
        typeof sig !== 'string' || !/^[A-Za-z0-9_-]{85}[AQgw]$/.test(sig) || signedLine(body, sig) !== line ||
        !verify(null, message(body), key, Buffer.from(sig, 'base64url'))) throw new Error('invalid_audit');
    head = { index, hash: hashLine(line), sig };
    if (anchor && anchor.index === index && anchor.hash === head.hash) anchored = true;
  }
  if (!head || !anchored) throw new Error('invalid_audit');
  return head;
}
