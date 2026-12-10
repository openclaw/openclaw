import {
  deriveRelayAuthKeyId,
  importRelayHmacKey,
  randomRelayBase64Url,
  relayBytesFromBase64Url,
  requireRelayCrypto,
} from "./relay-auth-crypto.js";
import { hasExactKeys, parseStrictJsonObject } from "./strict-json.js";

const CHALLENGE_LIFETIME_MS = 10_000;
const MAX_CLOCK_SKEW_MS = 30_000;
const MAX_AUTH_JSON_BYTES = 16 * 1024;
const authTextEncoder = new TextEncoder();

const CHALLENGE_KEYS = [
  "type",
  "v",
  "keyId",
  "instanceId",
  "sessionId",
  "clientNonce",
  "serverNonce",
  "issuedAtMs",
  "expiresAtMs",
  "role",
  "transport",
  "method",
  "resource",
  "flow",
  "serverProof",
];
const OK_KEYS = ["type", "v", "sessionId", "acceptProof"];

export function parseRelayAuthJson(raw) {
  if (
    typeof raw !== "string" ||
    raw.length > MAX_AUTH_JSON_BYTES ||
    authTextEncoder.encode(raw).byteLength > MAX_AUTH_JSON_BYTES
  ) {
    return null;
  }
  return parseStrictJsonObject(raw);
}

function assertSafeTimestamp(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${field} must be a non-negative safe integer`);
  }
}

export async function createRelayAuthClient(
  { token, cryptoApi = globalThis.crypto, now = () => Date.now(), clientNonce },
  { version, canonicalRelayAuthProofBytes, computeRelayAuthProof, validateBinding },
) {
  const runtime = requireRelayCrypto(cryptoApi);
  const keyId = await deriveRelayAuthKeyId(token, runtime);
  const key = await importRelayHmacKey(token, runtime);
  const nonce = clientNonce ?? randomRelayBase64Url(runtime, 32);
  relayBytesFromBase64Url(nonce, 32, "clientNonce");
  let state = "new";
  let challenge = null;
  let clientProof = null;

  const fail = (error) => {
    state = "failed";
    throw error instanceof Error ? error : new Error(String(error));
  };

  return {
    get instanceId() {
      return state === "authenticated" ? challenge.instanceId : undefined;
    },
    start() {
      if (state !== "new") {
        return fail(new Error("relay auth hello is out of sequence"));
      }
      state = "waiting-challenge";
      return { type: "auth.hello", v: version, keyId, clientNonce: nonce };
    },
    async acceptChallenge(message) {
      if (state !== "waiting-challenge") {
        return fail(new Error("relay auth challenge is out of sequence"));
      }
      state = "verifying-challenge";
      try {
        if (
          !hasExactKeys(
            message,
            version === 3 ? [...CHALLENGE_KEYS, "audience"] : CHALLENGE_KEYS,
          ) ||
          message.type !== "auth.challenge"
        ) {
          throw new Error("invalid relay auth challenge shape");
        }
        if (message.v !== version || message.keyId !== keyId || message.clientNonce !== nonce) {
          throw new Error("relay auth challenge binding mismatch");
        }
        validateBinding(message);
        relayBytesFromBase64Url(message.instanceId, 16, "instanceId");
        relayBytesFromBase64Url(message.sessionId, 16, "sessionId");
        relayBytesFromBase64Url(message.serverNonce, 32, "serverNonce");
        const serverProofBytes = relayBytesFromBase64Url(message.serverProof, 32, "serverProof");
        assertSafeTimestamp(message.issuedAtMs, "issuedAtMs");
        assertSafeTimestamp(message.expiresAtMs, "expiresAtMs");
        const currentTime = now();
        assertSafeTimestamp(currentTime, "current time");
        if (
          message.expiresAtMs <= message.issuedAtMs ||
          message.expiresAtMs - message.issuedAtMs > CHALLENGE_LIFETIME_MS ||
          Math.abs(currentTime - message.issuedAtMs) > MAX_CLOCK_SKEW_MS ||
          currentTime > message.expiresAtMs
        ) {
          throw new Error("relay auth challenge is expired or outside the allowed clock skew");
        }
        const fields = {
          keyId: message.keyId,
          instanceId: message.instanceId,
          sessionId: message.sessionId,
          clientNonce: message.clientNonce,
          serverNonce: message.serverNonce,
          issuedAtMs: message.issuedAtMs,
          expiresAtMs: message.expiresAtMs,
          ...(version === 3 ? { audience: message.audience } : {}),
          role: message.role,
          transport: message.transport,
          method: message.method,
          resource: message.resource,
          flow: message.flow,
        };
        const valid = await runtime.subtle.verify(
          "HMAC",
          key,
          serverProofBytes,
          canonicalRelayAuthProofBytes("server", fields),
        );
        if (!valid) {
          throw new Error("relay auth server proof is invalid");
        }
        clientProof = await computeRelayAuthProof(token, "client", fields, undefined, runtime);
        challenge = fields;
        state = "waiting-ok";
        return {
          type: "auth.response",
          v: version,
          sessionId: fields.sessionId,
          clientProof,
        };
      } catch (error) {
        return fail(error);
      }
    },
    async acceptOk(message) {
      if (state !== "waiting-ok" || !challenge || !clientProof) {
        return fail(new Error("relay auth ok is out of sequence"));
      }
      state = "verifying-ok";
      try {
        if (
          !hasExactKeys(message, OK_KEYS) ||
          message.type !== "auth.ok" ||
          message.v !== version ||
          message.sessionId !== challenge.sessionId
        ) {
          throw new Error("invalid relay auth ok binding");
        }
        const acceptProofBytes = relayBytesFromBase64Url(message.acceptProof, 32, "acceptProof");
        const valid = await runtime.subtle.verify(
          "HMAC",
          key,
          acceptProofBytes,
          canonicalRelayAuthProofBytes("accept", challenge, clientProof),
        );
        if (!valid) {
          throw new Error("relay auth accept proof is invalid");
        }
        state = "authenticated";
        return challenge.audience;
      } catch (error) {
        return fail(error);
      }
    },
  };
}
