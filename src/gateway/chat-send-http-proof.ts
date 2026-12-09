import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { deriveDeviceIdFromPublicKey, verifyDeviceSignature } from "../infra/device-identity.js";
import { buildChatSendHttpProof } from "../shared/chat-send-http-proof.js";

const WINDOW_MS = 120_000;
const MAX_NONCES = 16_384;

/** Create one guard per Gateway. The caller must supply token-verified device identity. */
export function createChatSendHttpProofVerifier(maxNonces = MAX_NONCES) {
  const nonces = new Map<string, number>();
  return (input: {
    path: string;
    audience: string;
    deviceId: string;
    registeredPublicKey: string;
    timestamp: number;
    nonce: string;
    sessionKey: string;
    idempotencyKey: string;
    body: Uint8Array;
    signature: string;
    now?: number;
  }): boolean => {
    const now = input.now ?? Date.now();
    if (
      !Number.isSafeInteger(input.timestamp) ||
      Math.abs(now - input.timestamp) > WINDOW_MS ||
      !/^[A-Za-z0-9_-]{22,64}$/u.test(input.nonce) ||
      !/^[A-Za-z0-9_-]{86}$/u.test(input.signature)
    ) {
      return false;
    }
    const key = JSON.stringify([input.deviceId, input.nonce]);
    const activeUntil = nonces.get(key);
    if (activeUntil !== undefined && activeUntil >= now) {
      return false;
    }
    if (
      deriveDeviceIdFromPublicKey(input.registeredPublicKey) !== input.deviceId ||
      !verifyDeviceSignature(
        input.registeredPublicKey,
        buildChatSendHttpProof({ ...input, bodySha256: sha256Hex(input.body) }),
        input.signature,
      )
    ) {
      return false;
    }
    if (nonces.size >= maxNonces) {
      for (const [used, expires] of nonces) {
        if (expires < now) {
          nonces.delete(used);
        }
      }
      // Never evict a live nonce: that would permit a replay inside the signature window.
      if (nonces.size >= maxNonces) {
        return false;
      }
    }
    nonces.set(key, input.timestamp + WINDOW_MS);
    return true;
  };
}
