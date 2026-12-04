import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createAudit, verifyAudit } from '../src/audit.ts';

function scratch(t: TestContext) {
  const dir = fs.mkdtempSync(fileURLToPath(new URL('./.audit-', import.meta.url)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'audit.jsonl');
}

test('should match signed genesis and append vectors', (t) => {
  const seed = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
  const key = createPrivateKey({ key: Buffer.from('302e020100300506032b657004220420' + seed, 'hex'), format: 'der', type: 'pkcs8' });
  const path = scratch(t);
  const log = createAudit(path, key);
  t.after(log.close);
  const genesis = {
    index: 0, hash: 'fe734625d14590c40e77292ce2df44ff40ce791562c7001790d56f1c93156c35',
    sig: 'unfbdXh6AO1VTpZLdFi3BIwTitlTh4ZPJTqrXgztR6LwHSYrhGY5yxa7V4SzcudBfGItG1ZB__lFh9fZWoSZAg',
  };
  assert.equal(fs.statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(verifyAudit(fs.readFileSync(path), createPublicKey(key)), genesis);
  const changedSig = fs.readFileSync(path, 'utf8').replace(/g"}\n$/, 'h"}\n');
  assert.throws(() => verifyAudit(Buffer.from(changedSig), createPublicKey(key)));
  const next = log.append('admission', { size: 42 });
  assert.deepEqual(next, {
    index: 1, hash: 'e466e5cc4f0f2e86a89d0356461bad0692be0470b5da9d25a0ad8b35aea0ad1d',
    sig: 'uXAnrb-L1t3_BxK197ZZowTSKj2ViztsjGAvrQ-FdIwA7Tw4YmGxu-IRsLOiuR7IppBa-znfNVgTh5Pe-NsIBQ',
  });
  assert.throws(() => createAudit(path, key), /EEXIST/);
  assert.deepEqual(verifyAudit(fs.readFileSync(path), createPublicKey(key), genesis), next);
});

test('should reject tampering, reordering, truncation against a known head, and the wrong key', (t) => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const path = scratch(t);
  const log = createAudit(path, privateKey);
  t.after(log.close);
  log.append('admission');
  const head = log.append('outcome');
  const bytes = fs.readFileSync(path);
  const lines = bytes.toString().trimEnd().split('\n');
  const check = (entries: string[]) => verifyAudit(Buffer.from(entries.join('\n') + '\n'), publicKey);
  assert.throws(() => check([lines[0], lines[1].replace('admission', 'rejection'), lines[2]]));
  assert.throws(() => check([lines[0], lines[2], lines[1]]));
  assert.throws(() => verifyAudit(bytes.subarray(0, -1), publicKey));
  const prefix = Buffer.from(lines.slice(0, -1).join('\n') + '\n');
  assert.equal(verifyAudit(prefix, publicKey).index, 1);
  assert.throws(() => verifyAudit(prefix, publicKey, head));
  assert.throws(() => verifyAudit(bytes, generateKeyPairSync('ed25519').publicKey));
});

test('should fail closed when syncing genesis or an append fails', (t) => {
  const { privateKey } = generateKeyPairSync('ed25519');
  const path = scratch(t);
  const log = createAudit(path, privateKey);
  t.after(log.close);
  const sync = t.mock.method(fs, 'fsyncSync', () => { throw new Error('simulated EIO'); });
  assert.throws(() => createAudit(path + '.failed', privateKey), /audit_unavailable/);
  assert.throws(() => log.append('admission'), /audit_unavailable/);
  assert.equal(sync.mock.callCount(), 2);
  sync.mock.restore();
  const bytes = fs.readFileSync(path);
  assert.throws(() => log.append('outcome'), /audit_unavailable/);
  assert.deepEqual(fs.readFileSync(path), bytes);
});
