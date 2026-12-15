import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { getChannelPlugin, normalizeChannelId } from "../channels/plugins/index.js";
import {
  isMessageToolSendActionName,
  resolveChannelMessageActionFacts,
} from "../channels/plugins/message-action-names.js";
import type { ChannelMessageActionName } from "../channels/plugins/types.public.js";
import { shouldApplyCrossContextMarker } from "../infra/outbound/outbound-policy.js";

export { isMessageToolSendActionName } from "../channels/plugins/message-action-names.js";

const CORE_MESSAGING_TOOLS = new Set([
  "sessions_send",
  "conversations_send",
  "conversations_turn",
  "message",
]);
const MESSAGE_TOOL_CONVERSATION_CREATE_ACTIONS = new Set([
  "thread-create",
  "topic-create",
  "threadcreate",
  "createforumtopic",
]);

export function isMessageToolConversationCreateActionName(action: unknown): boolean {
  const normalized = normalizeOptionalString(action)?.toLowerCase() ?? "";
  return MESSAGE_TOOL_CONVERSATION_CREATE_ACTIONS.has(normalized);
}

export function isMessagingTool(toolName: string): boolean {
  return CORE_MESSAGING_TOOLS.has(toolName) || isPluginNativeMessagingTool(toolName);
}

export function isPluginNativeMessagingTool(toolName: string): boolean {
  const providerId = normalizeChannelId(toolName);
  return toolName === "message" || Boolean(providerId && getChannelPlugin(providerId)?.actions);
}

export function isMessagingToolSendAction(
  toolName: string,
  args: Record<string, unknown>,
): boolean {
  const action = normalizeOptionalString(args.action) ?? "";
  if (CORE_MESSAGING_TOOLS.has(toolName)) {
    return toolName !== "message" || isMessageToolSendActionName(action);
  }
  const providerId = normalizeChannelId(toolName);
  return Boolean(
    providerId && getChannelPlugin(providerId)?.actions?.extractToolSend?.({ args })?.to,
  );
}

export function isMessagingToolTargetEvidenceAction(
  toolName: string,
  args: Record<string, unknown>,
): boolean {
  if (toolName === "conversations_send" || toolName === "conversations_turn") {
    return true;
  }
  if (toolName === "message") {
    const action = normalizeOptionalString(args.action) ?? "";
    return (
      shouldApplyCrossContextMarker(action as ChannelMessageActionName) ||
      isMessageToolConversationCreateActionName(action)
    );
  }
  return isMessagingToolSendAction(toolName, args);
}

export function isMessagingToolDeliveryAction(
  toolName: string,
  args: Record<string, unknown>,
): boolean {
  if (toolName === "conversations_send" || toolName === "conversations_turn") {
    return true;
  }
  if (toolName === "message") {
    const action = normalizeOptionalString(args.action) ?? "";
    const facts = resolveChannelMessageActionFacts(action);
    return (
      (facts !== undefined && !facts.readOnly) || isMessageToolConversationCreateActionName(action)
    );
  }
  const providerId = normalizeChannelId(toolName);
  if (providerId && getChannelPlugin(providerId)?.actions?.isToolDeliveryAction?.({ args })) {
    return true;
  }
  return isMessagingToolSendAction(toolName, args);
}
