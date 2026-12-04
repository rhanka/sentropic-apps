import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { canonicalJson } from "@sentropic/mcp-platform/tool-configuration";
import vectors from "./evidence-vectors.json" with { type: "json" };
import { evidenceKeyId, signEvidence, verifyEvidence } from "../src/evidence.ts";

// RFC 8032 test 1 key. The seed is public and used only in this suite.
const seed = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60";
const privateKey = createPrivateKey({
  key: Buffer.from("302e020100300506032b657004220420" + seed, "hex"), format: "der", type: "pkcs8",
});
const publicKey = createPublicKey(privateKey);
const rawKey = Buffer.from(vectors.publicKey, "hex");
const [grant, renew, revoke, kill] = vectors.frames.map(({ sig: _, ...frame }) => frame);

test("fingerprints only the 32 raw Ed25519 bytes", () => {
  assert.deepEqual(Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url"), rawKey);
  assert.equal(evidenceKeyId(rawKey), vectors.keyId);
  assert.throws(() => evidenceKeyId(Buffer.from(vectors.publicKey, "hex").subarray(1)));
  assert.throws(() => evidenceKeyId(publicKey.export({ format: "der", type: "spki" })));
  assert.throws(() => evidenceKeyId(Buffer.from(publicKey.export({ format: "pem", type: "spki" }))));
  assert.throws(() => evidenceKeyId(Buffer.from(rawKey.toString("base64"))));
});

for (const { sig, ...frame } of vectors.frames) {
  test(`matches the baseline ${frame.kind} golden`, () => {
    assert.equal(signEvidence(frame, privateKey).sig, sig);
    const reordered = JSON.stringify({ sig, ...Object.fromEntries(Object.entries(frame).reverse()) }, null, 2);
    assert.equal(verifyEvidence(reordered, publicKey), true);
  });
}

test("rejects fields outside the closed baseline frame shapes and bounds", () => {
  const { reason: _, ...missingReason } = kill;
  const invalid = [
    { ...grant, principalRef: "" }, { ...grant, idpSub: "a".repeat(129) },
    { ...grant, deviceRef: "é" }, { ...grant, deviceRef: "demo\n" },
    { ...grant, scopes: ["lms:session:read"] }, { ...grant, acr: "password" },
    { ...renew, grantIds: [1] }, { ...renew, grantIds: "g" }, { ...renew, grantIds: Array(1) },
    { ...revoke, reason: { code: "r" } }, { ...revoke, reason: "\ud800" },
    { ...kill, epoch: -1 }, { ...kill, seq: 2 ** 53 }, { ...kill, sentAt: 0.5 },
    { ...kill, killedAt: "300" }, { ...kill, sentAt: Infinity }, { ...kill, v: 2 },
    { ...kill, keyId: "0123456789ABCDEF" }, { ...kill, keyId: "0000000000000000" },
    { ...kill, killEpoch: 1 }, { ...kill, kind: "revive" }, missingReason,
  ];
  for (const frame of invalid) {
    assert.throws(() => signEvidence(frame, privateKey));
    // Sign the parsed invalid shape to exercise validation independently of signature mismatch.
    const wire = JSON.parse(JSON.stringify(frame));
    const bytes = Buffer.from("lms.evidence/v1\0" + canonicalJson(wire));
    const sig = sign(null, bytes, privateKey).toString("base64url");
    assert.equal(verifyEvidence(JSON.stringify({ ...wire, sig }), publicKey), false);
  }
});

test("rejects tampering, malformed signatures and a foreign key", () => {
  const frame = vectors.frames[3];
  const { publicKey: foreign } = generateKeyPairSync("ed25519");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const equivalent = frame.sig.slice(0, -1) + alphabet[alphabet.indexOf(frame.sig.at(-1)!) + 1];
  assert.equal(verifyEvidence(JSON.stringify(frame), foreign), false);
  assert.equal(verifyEvidence("{", publicKey), false);
  for (const bad of [
    { ...frame, reason: "changed" }, { ...frame, sig: frame.sig + "=" },
    { ...frame, sig: frame.sig.slice(0, -1) }, { ...frame, sig: equivalent }, { ...frame, sig: 1 }, kill,
  ]) {
    assert.equal(verifyEvidence(JSON.stringify(bad), publicKey), false);
  }
});
