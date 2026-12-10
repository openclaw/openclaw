import { createRelayAuthClient } from "./relay-auth-client.js";
import {
  canonicalRelayAuthProofBytes,
  computeRelayAuthProof,
  extensionRelayAuthResource,
} from "./relay-auth-v3-crypto.js";
import {
  extensionRelayListenerKind,
  isRelayListenerAudience,
  storedExtensionRelayAudience,
} from "./relay-listener.js";

export { parseRelayAuthJson } from "./relay-auth-client.js";

export const EXTENSION_RELAY_V3_PROTOCOL = "openclaw-extension-relay.v3";

export async function createExtensionRelayAuthClient(params) {
  const resource = extensionRelayAuthResource(params.relayUrl);
  const url = new URL(params.relayUrl);
  const listenerKind = extensionRelayListenerKind(url);
  const expectedAudience = params.listener ?? storedExtensionRelayAudience(url);
  if (
    (expectedAudience !== undefined && !isRelayListenerAudience(expectedAudience, listenerKind)) ||
    (expectedAudience === undefined && url.protocol !== "wss:")
  ) {
    throw new Error("Re-pair the extension to establish the browser relay listener.");
  }
  return createRelayAuthClient(params, {
    version: 3,
    canonicalRelayAuthProofBytes,
    computeRelayAuthProof,
    validateBinding(message) {
      if (
        !isRelayListenerAudience(message.audience, listenerKind) ||
        (expectedAudience !== undefined && message.audience !== expectedAudience) ||
        message.role !== "extension" ||
        message.transport !== "websocket" ||
        message.method !== "GET" ||
        message.resource !== resource ||
        message.flow !== "extension"
      ) {
        throw new Error("relay auth challenge binding mismatch");
      }
    },
  });
}
