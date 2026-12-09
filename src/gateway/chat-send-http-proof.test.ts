import { generateKeyPairSync } from "node:crypto";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { describe, expect, it } from "vitest";
import { deriveDeviceIdFromPublicKey, signDevicePayload } from "../infra/device-identity.js";
import { buildChatSendHttpProof } from "../shared/chat-send-http-proof.js";
import { CHAT_SEND_HTTP_PATH, createChatSendHttpAdmission } from "./chat-send-http-admission.js";
import { createChatSendHttpProofVerifier } from "./chat-send-http-proof.js";

const keys = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

function fixture(timestamp = 200_000, nonce = "1234567890123456789012") {
  const body = Buffer.from('{"message":"hello"}');
  const input = {
    path: CHAT_SEND_HTTP_PATH,
    audience: "proof-gateway",
    deviceId: deriveDeviceIdFromPublicKey(keys.publicKey)!,
    registeredPublicKey: keys.publicKey,
    timestamp,
    nonce,
    sessionKey: "agent:main:main",
    idempotencyKey: "request-1",
    body,
    now: 200_000,
  };
  const payload = buildChatSendHttpProof({ ...input, bodySha256: sha256Hex(body) });
  return { ...input, signature: signDevicePayload(keys.privateKey, payload) };
}

describe("signed HTTP chat send proof", () => {
  it("accepts a valid proof once, including when the timestamp is ahead", () => {
    const verify = createChatSendHttpProofVerifier();
    const input = fixture(320_000);
    expect(verify(input)).toBe(true);
    expect(verify({ ...input, now: 440_000 })).toBe(false);
  });

  it("rejects stale signatures and tampering without consuming a valid nonce", () => {
    const verify = createChatSendHttpProofVerifier();
    const input = fixture();
    for (const change of [
      { now: 320_001 },
      { signature: "A".repeat(86) },
      { sessionKey: "agent:other:main" },
      { idempotencyKey: "request-2" },
      { path: "/other" },
      { audience: "other-gateway" },
      { body: Buffer.from('{"message":"changed"}') },
    ]) {
      expect(verify({ ...input, ...change })).toBe(false);
    }
    expect(verify(input)).toBe(true);
  });

  it("fails closed at capacity instead of evicting a still-valid nonce", () => {
    const verify = createChatSendHttpProofVerifier(1);
    const first = fixture();
    const second = fixture(320_001, "2234567890123456789012");
    expect(verify(first)).toBe(true);
    expect(verify(second)).toBe(false);
    expect(verify(first)).toBe(false);
    expect(verify({ ...second, now: 320_001 })).toBe(true);
  });
});

it("requires a token-verified device and valid headers for the exact request bytes", () => {
  const proof = fixture(Date.now());
  const admit = createChatSendHttpAdmission();
  const input = {
    headers: {
      "x-openclaw-device-signature": proof.signature,
      "x-openclaw-device-timestamp": String(proof.timestamp),
      "x-openclaw-device-nonce": proof.nonce,
    },
    audience: proof.audience,
    device: { deviceId: proof.deviceId, key: "verified-token-identity" },
    registeredPublicKey: proof.registeredPublicKey,
    sessionKey: proof.sessionKey,
    idempotencyKey: proof.idempotencyKey,
    rawBody: proof.body,
  };
  expect(admit({ ...input, device: undefined })).toBe(false);
  expect(admit({ ...input, headers: {} })).toBe(false);
  expect(admit({ ...input, rawBody: Buffer.from("tampered") })).toBe(false);
  expect(admit(input)).toBe(true);
  expect(admit(input)).toBe(false);
});
