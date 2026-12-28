// Shared fake authority and public log for the publisher and the pod.
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';

const real = JSON.parse(readFileSync(new URL('../release-check/trust.json', import.meta.url)));
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const pair = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }), spki = (key) => key.export({ type: 'spki', format: 'der' });
// Node reads certificates but does not make them: a few lines of DER do.
const der = (tag, ...parts) => { const body = Buffer.concat(parts.map((part) => Buffer.from(part))), n = body.length;
  return Buffer.concat([Buffer.from(n < 128 ? [tag, n] : [tag, 130, n >> 8, n & 255]), body]); };
const seq = (...parts) => der(48, ...parts), oid = (hex) => der(6, Buffer.from(hex, 'hex'));
const moment = (seconds) => der(23, `${new Date(seconds * 1000).toISOString().replace(/\D/g, '').slice(2, 14)}Z`);
function certificate(name, key, by, extensions = [], from = 1.7e9, to = 1.9e9) {
  const who = (text) => seq(der(49, seq(oid('550403'), der(12, text)))), ecdsa = seq(oid('2a8648ce3d040302'));
  const body = seq(der(160, der(2, [2])), der(2, [1]), ecdsa, who('authority'), seq(moment(from), moment(to)), who(name), spki(key), der(163, seq(...extensions)));
  return seq(body, ecdsa, der(3, [0], sign('sha256', body, by))).toString('base64');
}
const claim = (number, text) => seq(oid(`2b0601040183bf3001${Number(number).toString(16).padStart(2, '0')}`), der(4, der(12, text)));
/** An authority and a public log, as the settings name them, and the way to sign with them. */
export function world({ workflow = real.workflows[0], claims = real.claims, more = [], life = [0, 600], predicateType = 'https://slsa.dev/provenance/v1', signed, logged } = {}) {
  const authority = pair(), log = pair(), from = '2023-01-01T00:00:00Z';
  const signs = (subjects, at) => {
    const key = pair(), said = [...Object.entries(claims).map((one) => claim(...one)), ...more];
    const rawBytes = certificate('build', key.publicKey, authority.privateKey, [seq(oid('551d11'), der(4, seq(der(134, workflow)))), ...said], at + life[0], at + life[1]);
    const payload = Buffer.from(JSON.stringify({ predicateType, subject: Object.entries(subjects).map(([name, data]) => ({ name, digest: { sha256: sha256(data) } })) }));
    const sig = sign('sha256', Buffer.concat([Buffer.from(`DSSEv1 4 json ${payload.length} `), signed ?? payload]), key.privateKey).toString('base64');
    const verifier = Buffer.from(`-----BEGIN CERTIFICATE-----\n${rawBytes}\n-----END CERTIFICATE-----\n`).toString('base64');
    const spec = { value: sha256(payload), signature: sig, verifier, ...(logged && { [logged]: certificate('other', key.publicKey, authority.privateKey) }) }; // what the log wrote down
    const body = Buffer.from(JSON.stringify({ spec: { payloadHash: { value: spec.value }, signatures: [spec] } })).toString('base64');
    const signedEntryTimestamp = sign('sha256', Buffer.from(JSON.stringify({ body, integratedTime: at, logID: 'aa', logIndex: 7 })), log.privateKey).toString('base64');
    return { dsseEnvelope: { payload: payload.toString('base64'), payloadType: 'json', signatures: [{ sig }] }, verificationMaterial: { certificate: { rawBytes },
      tlogEntries: [{ canonicalizedBody: body, integratedTime: String(at), logIndex: '7', logId: { keyId: 'qg==' }, inclusionPromise: { signedEntryTimestamp } }] } };
  };
  return { signs, authorities: [{ from, certificate: certificate('authority', authority.publicKey, authority.privateKey) }], logs: [{ from, key: spki(log.publicKey).toString('base64') }] };
}
export { claim, seq, oid, der };
