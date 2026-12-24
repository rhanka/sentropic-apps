// Runs beside the site server and decides what it serves: <folder>/current/files, and what is missing there in
// <folder>/current/former/files, the release before, for the pages that are still open.
// A release is installed only when the accepted workflow signed its list and every file matches that list. In every
// other case (changed byte, other signer, older release, cut, silent bucket, full disk) the last good release stays
// in place, whole, and one line says why.
// Usage: node check.mjs <settings.json> <folder>. Only Node, only the bucket, no secret.
import { X509Certificate, createHash, createPublicKey, verify } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const KIB = 1024, MIB = 1024 * KIB, DAY = 24 * 3600 * 1000;
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const base64 = (text) => Buffer.from(text, 'base64');
const day = (time) => new Date(time).toISOString();
const refuse = (why) => { throw new Error(why); };

/** The values that a DER value holds, each with its tag. */
function inside(der) {
  const values = [];
  for (let at = 0, end; at < der.length; at = end) {
    const long = der[at + 1] > 127 ? der[at + 1] - 128 : 0, start = at + 2 + long;
    end = start + (long ? der.readUIntBE(at + 2, long) : der[at + 1]);
    values.push({ tag: der[at], der: der.subarray(start, end) });
  }
  return values;
}

/** The extensions of a certificate, by name in hexadecimal. */
function extensionsOf(certificate) {
  const [body] = inside(inside(certificate.raw)[0].der), [list] = inside(inside(body.der).find(({ tag }) => tag === 0xa3).der);
  return new Map(inside(list.der).map(({ der }) => inside(der)).map((parts) => [parts[0].der.toString('hex'), parts.at(-1).der]));
}

/**
 * Checks a Sigstore bundle with the keys of the settings and returns what the workflow signed: the
 * digest and name of each file, and the time the public log wrote it down. Throws on any doubt.
 */
export function readSigned(bundle, trust) {
  const { certificate, tlogEntries: [entry] } = bundle.verificationMaterial;
  const { payload, payloadType, signatures: [{ sig }] } = bundle.dsseEnvelope;
  const signer = new X509Certificate(base64(certificate.rawBytes));
  const time = Number(entry.integratedTime) * 1000;
  // A key counts from `from` to `until`, which is how a key is withdrawn. A wrong date refuses.
  const oneOf = (keys, check) => keys.some((key) => Date.parse(key.from) <= time && time < Date.parse(key.until ?? '9999-01-01') && check(key));

  const receipt = Buffer.from(JSON.stringify({ body: entry.canonicalizedBody, integratedTime: time / 1000,
    logID: base64(entry.logId.keyId).toString('hex'), logIndex: Number(entry.logIndex) }));
  const logKey = ({ key }) => createPublicKey({ key: base64(key), format: 'der', type: 'spki' });
  if (!oneOf(trust.logs, (log) => verify('sha256', receipt, logKey(log), base64(entry.inclusionPromise.signedEntryTimestamp))))
    refuse('no accepted public log has written this signature down');
  const { payloadHash, signatures: [logged] } = JSON.parse(base64(entry.canonicalizedBody)).spec;
  if (payloadHash.value !== sha256(base64(payload)) || logged.signature !== sig || !new X509Certificate(base64(logged.verifier)).raw.equals(signer.raw))
    refuse('the public log speaks of another signature');

  if (!oneOf(trust.authorities, (authority) => signer.verify(new X509Certificate(base64(authority.certificate)).publicKey)))
    refuse('no accepted authority has issued the certificate');
  if (!(Date.parse(signer.validFrom) <= time && time <= Date.parse(signer.validTo))) refuse('signed outside the life of the certificate');
  if (!trust.workflows.some((workflow) => signer.subjectAltName === `URI:${workflow}`)) refuse(`signed by ${signer.subjectAltName}`);
  const extensions = extensionsOf(signer); // what GitHub claims: 1.3.6.1.4.1.57264.1.<number>, a DER text
  for (const [number, text] of Object.entries(trust.claims))
    if (!extensions.get(`2b0601040183bf3001${Buffer.from([number]).toString('hex')}`)?.equals(Buffer.from([12, text.length, ...Buffer.from(text)])))
      refuse(`the certificate does not say ${text}`);

  const said = Buffer.concat([Buffer.from(`DSSEv1 ${payloadType.length} ${payloadType} ${base64(payload).length} `), base64(payload)]);
  if (!verify('sha256', said, signer.publicKey, base64(sig))) refuse('the signature does not match');
  const { predicateType, subject } = JSON.parse(base64(payload));
  if (predicateType !== 'https://slsa.dev/provenance/v1') refuse(`not a build statement: ${predicateType}`);
  return { time, names: new Map(subject.map(({ name, digest }) => [digest.sha256, name])) };
}

