import {
  normalizeConversationReadInvocationOrigin,
  type ConversationReadInvocationOrigin,
} from "../channels/plugins/conversation-read-origin.js";
import type { GatewayClient } from "./server-methods/types.js";

export function resolveGatewayConversationReadOrigin(params: {
  client: GatewayClient | null | undefined;
  requestedOrigin?: unknown;
}): ConversationReadInvocationOrigin {
  if (params.client?.internal?.agentRuntimeIdentity) {
    return "delegated";
  }
  return normalizeConversationReadInvocationOrigin(params.requestedOrigin);
}
