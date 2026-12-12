import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { hasNonEmptyString, readStringValue } from "@openclaw/normalization-core/string-coerce";
import type { SourceReplyDeliveryMode } from "../auto-reply/get-reply-options.types.js";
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
type ToolCallSiblingScope = {
  /** The assistant message that issued the send. */
  assistantMessage?: { content?: readonly unknown[] } | null;
  /** The send's own tool call id within that message. */
  toolCallId?: string;
};

/**
 * True when the assistant message that issued `toolCallId` also called a tool other
 * than `message`. Such a send cannot be the completed reply: the model asked for work
 * whose results it has not seen yet.
 */
function hasNonMessageSiblingToolCall(scope: ToolCallSiblingScope | undefined): boolean {
  const content = scope?.assistantMessage?.content;
  if (!content || !scope?.toolCallId) {
    return false;
  }
  const calls = content
    .map((block) => asOptionalRecord(block))
    .filter((call) => call?.type === "toolCall");
  return (
    // Nested sends inherit their outer exec context; only a direct message call owns this batch.
    calls.some((call) => call?.name === "message" && call.id === scope.toolCallId) &&
    calls.some(
      (call) =>
        call?.id !== scope.toolCallId &&
        typeof call?.name === "string" &&
        normalizeToolPolicyName(call.name) !== "message",
    )
  );
}

/**
 * Resolves whether a delivered source send ends the turn. An omitted `final` takes the
 * run's default, except when the same assistant message also called another tool: then
 * the send is progress, so the turn continues and those results reach the model.
 */
export function resolveMessageToolSourceReplyFinal(
  args: unknown,
  finalByDefault = true,
  siblings?: ToolCallSiblingScope,
): boolean {
  const request = asOptionalRecord(args);
  if (request?.final !== undefined) {
    return request.final !== false;
  }
  return finalByDefault && (request?.action !== "send" || !hasNonMessageSiblingToolCall(siblings));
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
  // A recorded current-source route is the producer's own delivery fact, not a name to re-derive.
  const sourceRouteReplyAction =
    confirmedCurrentSourceRoute ||
    (params.allowExplicitSourceRoute === true && isMessageToolSourceReplyActionName(args.action));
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
