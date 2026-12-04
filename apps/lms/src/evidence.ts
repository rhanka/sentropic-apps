import { createHash, createPublicKey, sign, verify } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { canonicalJson } from "@sentropic/mcp-platform/tool-configuration";

const ascii = (value: unknown): value is string =>
  typeof value === "string" && value.length >= 1 && value.length <= 128 && !/[^A-Za-z0-9._:@*+/=_-]/.test(value);
const integer = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const stringList = (value: unknown): value is string[] => Array.isArray(value) && [...value].every(ascii);
const scopes = new Set(["kvm:device:read", "kvm:screen:read", "kvm:input:write", "kvm:secret:type"]);
const header = { v: (value: unknown) => value === 1, epoch: integer, seq: integer, sentAt: integer };
const payloads = {
  grant: {
    principalRef: ascii, deviceRef: ascii, grantId: ascii,
    scopes: (value: unknown) => stringList(value) && value.every(scope => scopes.has(scope)),
    issuedAt: integer, assertedAt: integer, notAfter: integer, idpSub: ascii, authTime: integer,
    acr: (value: unknown) => value === "urn:sentropic:loa:passkey-fresh",
  },
  renew: { grantIds: stringList },
  revoke: { principalRef: ascii, grantId: ascii, reason: ascii },
  kill: { killedAt: integer, reason: ascii },
};

export function evidenceKeyId(rawPublicKey: Uint8Array): string {
  if (rawPublicKey.byteLength !== 32) throw new TypeError("Expected a 32-byte Ed25519 public key");
  return createHash("sha256").update(rawPublicKey).digest("hex").slice(0, 16);
}

function signedBytes(frame: Record<string, unknown>, publicKey: KeyObject): Buffer {
  const { kind, keyId } = frame;
  if (typeof kind !== "string" || !Object.hasOwn(payloads, kind) || publicKey.asymmetricKeyType !== "ed25519") {
    throw new TypeError("Expected a baseline evidence kind and an Ed25519 key");
  }
  const rawPublicKey = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  if (keyId !== evidenceKeyId(rawPublicKey)) throw new TypeError("Evidence keyId does not match the key");
  const fields = Object.entries({ ...header, ...payloads[kind as keyof typeof payloads] });
  if (Object.keys(frame).length !== fields.length + 2 ||
      !fields.every(([name, valid]) => Object.hasOwn(frame, name) && valid(frame[name]))) {
    throw new TypeError("Invalid evidence fields");
  }
  return Buffer.from("lms.evidence/v1\0" + canonicalJson(frame));
}

export function signEvidence(frame: Record<string, unknown>, privateKey: KeyObject) {
  const snapshot = structuredClone(frame);
  const bytes = signedBytes(snapshot, createPublicKey(privateKey));
  return { ...snapshot, sig: sign(null, bytes, privateKey).toString("base64url") };
}

export function verifyEvidence(json: string, publicKey: KeyObject): boolean {
  try {
    const { sig, ...frame } = JSON.parse(json);
    if (typeof sig !== "string" || sig.length !== 86) return false;
    const signature = Buffer.from(sig, "base64url");
    return signature.length === 64 && signature.toString("base64url") === sig &&
      verify(null, signedBytes(frame, publicKey), publicKey, signature);
  } catch {
    return false;
  }
}
