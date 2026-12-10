import { createRelayAuthClient } from "./relay-auth-client.js";
import {
  canonicalRelayAuthProofBytes,
  computeRelayAuthProof,
  extensionRelayAuthResource,
  relayBytesFromBase64Url,
} from "./relay-auth-v2-crypto.js";

export { parseRelayAuthJson } from "./relay-auth-client.js";

export const EXTENSION_RELAY_V2_PROTOCOL = "openclaw-extension-relay.v2";

export async function createExtensionRelayAuthClient(params) {
  return createV2Client(params, extensionRelayAuthResource(params.relayUrl));
}

export function createRelayOwnerAuthClient(params) {
  if (
    !Number.isInteger(params.port) ||
    params.port < 1 ||
    params.port > 65535 ||
    !/^[a-z0-9-]{1,128}$/.test(params.profile)
  ) {
    throw new Error("Invalid relay owner target.");
  }
  return createV2Client(
    params,
    `/_openclaw/relay/owner?port=${params.port}&profile=${encodeURIComponent(params.profile)}`,
    true,
  );
}

function createV2Client(params, resource, ownerInspection = false) {
  return createRelayAuthClient(params, {
    version: 2,
    canonicalRelayAuthProofBytes,
    computeRelayAuthProof,
    validateBinding(message) {
      const owner =
        ownerInspection && typeof message.resource === "string"
          ? message.resource.slice(`${resource}&owner=`.length)
          : undefined;
      if (ownerInspection) {
        relayBytesFromBase64Url(owner, 16, "owner");
      }
      if (
        message.role !== (ownerInspection ? "cdp" : "extension") ||
        message.transport !== "websocket" ||
        message.method !== "GET" ||
        message.resource !== (ownerInspection ? `${resource}&owner=${owner}` : resource) ||
        message.flow !== (ownerInspection ? "owner" : "extension")
      ) {
        throw new Error("relay auth challenge binding mismatch");
      }
    },
  });
}
