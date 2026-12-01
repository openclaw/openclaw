import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { hasNonEmptyString, readStringValue } from "@openclaw/normalization-core/string-coerce";
import type { AgentMessage } from "../../packages/agent-core/src/types.js";
import type { SourceReplyDeliveryMode } from "../auto-reply/get-reply-options.types.js";
import { isSilentReplyText } from "../auto-reply/tokens.js";
import {
  readTerminalSourceReplyDeliveryMirror,
  resolveAssistantMessagePhase,
} from "../shared/chat-message-content.js";
import { isTranscriptOnlyOpenClawAssistantMessage } from "../shared/transcript-only-openclaw-assistant.js";
import {
  pluginBroadcastHasDelivery,
  pluginEnvelopeHas,
  readEmbeddedMessageDeliveryFact,
} from "./embedded-agent-message-delivery.js";
import { normalizeMessageDeliveryStatus } from "./embedded-agent-messaging-status.js";
import {
  isMessageToolConversationCreateActionName,
  isMessageToolSendActionName,
  isMessagingToolDeliveryAction,
  isPluginNativeMessagingTool,
} from "./embedded-agent-messaging.js";
import { normalizeToolPolicyName } from "./tool-policy.js";
import { isToolResultError, readToolResultDetails } from "./tool-result-error.js";

const EXPLICIT_MESSAGE_ROUTE_KEYS = ["channel", "target", "to", "channelId", "provider"];
/** Resolves whether a delivered source send ends the turn; an omitted `final` takes the run's default. */
export function resolveMessageToolSourceReplyFinal(args: unknown, finalByDefault = true): boolean {
  const final = (asOptionalRecord(args) ?? {}).final;
  return final === undefined ? finalByDefault : final !== false;
}

function resultConfirmsCurrentSourceRoute(value: unknown): boolean {
  return asOptionalRecord(asOptionalRecord(value)?.details)?.sourceReplyRoute === "current-source";
}

function hasExplicitMessageRoute(args: Record<string, unknown>): boolean {
  return (
    EXPLICIT_MESSAGE_ROUTE_KEYS.some((key) => hasNonEmptyString(args[key])) ||
    (Array.isArray(args.targets) && args.targets.some((value) => hasNonEmptyString(value)))
  );
}

function isMessageToolSourceReplyActionName(action: unknown): boolean {
  return (
    isMessageToolSendActionName(action) ||
    ["reply", "thread-reply", "poll"].includes(normalizeMessageDeliveryStatus(action) ?? "")
  );
}

export function readMessageToolSourceReplyText(args: unknown): string | undefined {
  const record = asOptionalRecord(args) ?? {};
  if (!isMessageToolSourceReplyActionName(record.action)) {
    return undefined;
  }
  if (normalizeMessageDeliveryStatus(record.action) === "poll") {
    return readStringValue(record.pollQuestion) ?? readStringValue(record.poll_question);
  }
  return ["content", "message", "text", "body"]
    .map((key) => readStringValue(record[key]))
    .find((value) => value !== undefined);
}

/** The previous input's model-authored answer when a confirmed source send was its only final text. */
export function readDeliveredMessageToolHistoryAnswer(
  messages: readonly AgentMessage[],
  currentUserKey: string | undefined,
): string | undefined {
  const index = messages.findLastIndex(
    (message) =>
      message.role === "user" &&
      (!currentUserKey || Reflect.get(message, "idempotencyKey") !== currentUserKey),
  );
  if (index < 0) {
    return undefined;
  }
  const source = Reflect.get(messages[index]!, "idempotencyKey");
  const sent = new Map<string, string>();
  let receipt: { callId: string; text: string } | undefined;
  for (const message of messages.slice(index + 1)) {
    if (message.role !== "assistant") {
      continue;
    }
    if (isTranscriptOnlyOpenClawAssistantMessage(message)) {
      const delivery = readTerminalSourceReplyDeliveryMirror(message);
      const [block] = message.content;
      if (delivery?.toolCallId && delivery.sourceTurnId === source && block?.type === "text") {
        receipt = { callId: delivery.toolCallId, text: block.text };
      }
    } else {
      for (const part of message.content) {
        if (part.type === "toolCall" && part.name === "message") {
          const text = readMessageToolSourceReplyText(part.arguments);
          if (text) {
            sent.set(part.id, text);
          }
        } else if (
          part.type === "text" &&
          part.text.trim() &&
          !isSilentReplyText(part.text) &&
          message.stopReason === "stop" &&
          resolveAssistantMessagePhase(message) !== "commentary"
        ) {
          // An ordinary assistant final already owns the replay position.
          return undefined;
        }
      }
    }
  }
  // A mirror is delivery evidence, never an independent source of model-authored text.
  return receipt && sent.get(receipt.callId) === receipt.text ? receipt.text : undefined;
}

export function isDeliveredMessagingToolResult(params: {
  toolName?: string;
  args?: unknown;
  result?: unknown;
  hookResult?: unknown;
  isError?: boolean;
  requirePluginDeliveryId?: boolean;
}): boolean {
  const args = asOptionalRecord(params.args) ?? {};
  if (args.dryRun === true) {
    return false;
  }
  const normalizedToolName = normalizeToolPolicyName(params.toolName ?? "message");
  if (normalizedToolName === "conversations_send" || normalizedToolName === "conversations_turn") {
    const status = readToolResultDetails(params.result)?.status;
    // Waiting for a peer reply can fail after the channel send has succeeded.
    return (
      status === "sent" ||
      (normalizedToolName === "conversations_turn" &&
        (status === "replied" || status === "timeout"))
    );
  }
  if (!isPluginNativeMessagingTool(normalizedToolName)) {
    return false;
  }
  const action = normalizeMessageDeliveryStatus(args.action);
  const results = [params.result, params.hookResult];
  const hasSignal = (signal: Parameters<typeof pluginEnvelopeHas>[1]) =>
    results.some((result) => pluginEnvelopeHas(result, signal));
  if (hasSignal("dryRun") || (params.requirePluginDeliveryId && !hasSignal("deliveryId"))) {
    return false;
  }
  if (hasSignal("partial")) {
    return true;
  }
  if (action && isMessageToolConversationCreateActionName(action) && hasSignal("conversation")) {
    return true;
  }
  if (action === "broadcast" && results.some(pluginBroadcastHasDelivery)) {
    return true;
  }
  if (
    params.isError ||
    results.some((result) => isToolResultError(result) || pluginEnvelopeHas(result, "failure"))
  ) {
    return false;
  }
  const nonDelivery = hasSignal("nonDelivery");
  const noOp = hasSignal("noOp");
  return (
    !nonDelivery &&
    !noOp &&
    ((isMessagingToolDeliveryAction(normalizedToolName, args) &&
      action !== "broadcast" &&
      hasSignal("ok")) ||
      hasSignal("delivery"))
  );
}

// The exported name is retained for SDK consumers; confirmed source routes also
// qualify in automatic delivery mode.
export function isDeliveredMessageToolOnlySourceReplyResult(params: {
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  toolName: string;
  args?: unknown;
  result?: unknown;
  hookResult?: unknown;
  isError?: boolean;
  allowExplicitSourceRoute?: boolean;
  deliveryConfirmed?: boolean;
}): boolean {
  const deliveryFact =
    readEmbeddedMessageDeliveryFact(readToolResultDetails(params.hookResult)?.messageDelivery) ??
    readEmbeddedMessageDeliveryFact(readToolResultDetails(params.result)?.messageDelivery);
  const confirmedCurrentSourceRoute =
    deliveryFact?.sourceReplyDelivered === true ||
    resultConfirmsCurrentSourceRoute(params.result) ||
    resultConfirmsCurrentSourceRoute(params.hookResult);
  if (
    params.sourceReplyDeliveryMode !== "message_tool_only" &&
    !confirmedCurrentSourceRoute &&
    params.allowExplicitSourceRoute !== true
  ) {
    return false;
  }
  if (normalizeToolPolicyName(params.toolName) !== "message") {
    return false;
  }
  const args = asOptionalRecord(params.args) ?? {};
  if (
    args.dryRun === true ||
    (params.isError && !deliveryFact?.sourceReplyDelivered) ||
    deliveryFact?.partialDelivery ||
    [params.result, params.hookResult].some((result) => pluginEnvelopeHas(result, "partial"))
  ) {
    return false;
  }
  const sourceRouteReplyAction =
    (params.allowExplicitSourceRoute === true || confirmedCurrentSourceRoute) &&
    isMessageToolSourceReplyActionName(args.action);
  if (
    deliveryFact?.sourceReplyDelivered !== true &&
    !isMessageToolSendActionName(args.action) &&
    !sourceRouteReplyAction
  ) {
    return false;
  }
  if (
    hasExplicitMessageRoute(args) &&
    params.allowExplicitSourceRoute !== true &&
    !confirmedCurrentSourceRoute
  ) {
    return false;
  }
  return (
    params.deliveryConfirmed ??
    (deliveryFact ? deliveryFact.status === "settled" : isDeliveredMessagingToolResult(params))
  );
}
