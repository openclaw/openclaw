import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveSessionAgentId } from "../../agents/agent-scope.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { parseSessionDeliveryRoute } from "../../routing/session-key.js";
import type { SilentReplyConversationType } from "../../shared/silent-reply-policy.js";
import type { ConversationRef } from "./session-binding.types.js";

export type OutboundSessionContext = {
  key?: string;
  policyKey?: string;
  conversationType?: SilentReplyConversationType;
  conversationKind?: "direct" | "group" | "channel";
  agentId?: string;
  requesterAccountId?: string;
  requesterSenderId?: string;
  requesterSenderName?: string;
  requesterSenderUsername?: string;
  requesterSenderE164?: string;
};

export type HistoryDestinationSessionContext = OutboundSessionContext & {
  historySessionKey: string;
  /** Conversation the source arrived in, and the session its binding selected at send time. */
  historySource?: { conversation: ConversationRef; boundSessionKey?: string };
};

export function isHistoryDestinationSessionContext(
  session: OutboundSessionContext | undefined,
): session is HistoryDestinationSessionContext {
  return session !== undefined && "historySessionKey" in session;
}

export function buildOutboundSessionContext(params: {
  cfg: OpenClawConfig;
  sessionKey?: string | null;
  policySessionKey?: string | null;
  conversationType?: string | null;
  isGroup?: boolean | null;
  agentId?: string | null;
  requesterAccountId?: string | null;
  requesterSenderId?: string | null;
  requesterSenderName?: string | null;
  requesterSenderUsername?: string | null;
  requesterSenderE164?: string | null;
}): OutboundSessionContext | undefined {
  const key = normalizeOptionalString(params.sessionKey);
  const policyKey = normalizeOptionalString(params.policySessionKey);
  const deliveryRoute = parseSessionDeliveryRoute(policyKey ?? key);
  const declaredChatType = normalizeChatType(params.conversationType ?? undefined);
  const groupChatType =
    params.isGroup === true ? "group" : params.isGroup === false ? "direct" : undefined;
  const conversationKind = declaredChatType ?? groupChatType;
  const normalizedChatType =
    declaredChatType ?? normalizeChatType(deliveryRoute?.peerKind) ?? groupChatType;
  const conversationType = normalizedChatType === "channel" ? "group" : normalizedChatType;
  const explicitAgentId = normalizeOptionalString(params.agentId);
  const agentId = key
    ? resolveSessionAgentId({ sessionKey: key, config: params.cfg, agentId: explicitAgentId })
    : explicitAgentId;
  const context: OutboundSessionContext = {
    ...(key ? { key } : {}),
    ...(policyKey ? { policyKey } : {}),
    ...(conversationType ? { conversationType } : {}),
    ...(conversationKind ? { conversationKind } : {}),
    ...(agentId ? { agentId } : {}),
  };
  for (const field of [
    "requesterAccountId",
    "requesterSenderId",
    "requesterSenderName",
    "requesterSenderUsername",
    "requesterSenderE164",
  ] as const) {
    const value = normalizeOptionalString(params[field]);
    if (value) {
      context[field] = value;
    }
  }
  return Object.keys(context).length > 0 ? context : undefined;
}
