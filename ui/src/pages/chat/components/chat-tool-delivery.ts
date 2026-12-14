import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isToolCallDispatcherName,
  unwrapToolResultTextForDisplay,
} from "../../../../../src/agents/tool-display-call.js";
import { isMessageToolSendActionName } from "../../../../../src/channels/plugins/message-action-names.js";
import { hasConfirmedMessageDelivery } from "../../../../../src/chat/message-delivery-receipt.js";
import type { ToolCard, ToolCardOutcome } from "../../../lib/chat/chat-types.ts";

export function isDeliveryTool(name: string) {
  return name === "sessions_send" || name === "conversations_send" || name === "conversations_turn";
}

export function readConversationDelivery(card: ToolCard, name: string, outcome: ToolCardOutcome) {
  if (
    name === "sessions_send" ||
    !isDeliveryTool(name) ||
    (outcome !== "succeeded" && outcome !== "failed" && outcome !== "unknown")
  ) {
    return undefined;
  }
  if (outcome === "unknown" && card.toolOutput?.outcome === "unknown") {
    return "unknown";
  }
  const receipt = deliveryReceipt(card);
  const status =
    receipt.status ?? (hasConfirmedMessageDelivery(receipt, name) ? "sent" : undefined);
  if (name === "conversations_turn" && status === "sent") {
    return "replyUnavailable";
  }
  if (
    status === "sent" ||
    status === "queued" ||
    status === "suppressed" ||
    status === "unknown" ||
    (name === "conversations_turn" && (status === "replied" || status === "timeout"))
  ) {
    return status;
  }
  return outcome === "failed" ? undefined : "unknown";
}

function deliveryReceipt(card: ToolCard) {
  const details = asNullableRecord(card.details);
  const receipt = isToolCallDispatcherName(card.name)
    ? asNullableRecord(asNullableRecord(details?.result)?.details)
    : details;
  if (
    receipt?.status ||
    receipt?.messageDelivery ||
    receipt?.deliveryStatus ||
    receipt?.messageId ||
    receipt?.sentBeforeError === true
  ) {
    return receipt;
  }
  return (
    safeParseJsonRecord(unwrapToolResultTextForDisplay(card.outputText ?? "")) ?? receipt ?? {}
  );
}

export type ChannelDelivery = Exclude<
  ReturnType<typeof messageDeliveryState>,
  "dryRun" | undefined
>;

export function messageDeliveryState(
  card: ToolCard,
  args: Record<string, unknown> | null,
  outcome: ToolCardOutcome,
) {
  if (
    args?.dryRun ||
    (outcome !== "succeeded" && outcome !== "failed" && outcome !== "unknown") ||
    card.toolOutput?.outcome === "unknown"
  ) {
    return undefined;
  }
  const action = args?.action;
  if (
    action &&
    action !== "broadcast" &&
    action !== "poll" &&
    action !== "reply" &&
    !isMessageToolSendActionName(action)
  ) {
    return undefined;
  }
  const result = deliveryReceipt(card);
  const fact = asNullableRecord(result.messageDelivery);
  if (
    (fact?.status === "settled" && fact.partialDelivery === true) ||
    (!fact && (result.deliveryStatus === "partial_failed" || result.sentBeforeError === true))
  ) {
    return "partial";
  }
  if (fact?.status === "failed") {
    return "failed";
  }
  if (result.status === "suppressed" || fact?.status === "suppressed") {
    return "suppressed";
  }
  if (result.status === "delivery_queued") {
    return "queued";
  }
  if (action !== "send" && action !== "broadcast") {
    return undefined;
  }
  if (outcome === "failed") {
    return "failed";
  }
  return fact?.status === "settled" ||
    (action === "send" && hasConfirmedMessageDelivery(result, "message"))
    ? "sent"
    : fact?.status === "dryRun"
      ? "dryRun"
      : undefined;
}

export function readSessionSendAction(card: ToolCard, outcome: ToolCardOutcome) {
  if (outcome !== "succeeded" && outcome !== "failed" && outcome !== "unknown") {
    return outcome === "running" ? "sending" : "send";
  }
  if (outcome === "unknown" && card.toolOutput?.outcome === "unknown") {
    return "unconfirmed";
  }
  const result = deliveryReceipt(card);
  if (
    result.status === "accepted" &&
    asNullableRecord(result.replyWait)?.status === "unavailable"
  ) {
    return "replyUnavailable";
  }
  if (result.status === "error" && asNullableRecord(result.selfHold)?.acceptance === "uncertain") {
    return "unconfirmed";
  }
  if (
    result.sentBeforeError === true &&
    (result.status === "timeout" || result.status === "error")
  ) {
    return result.status === "timeout" ? "replyTimedOut" : "unconfirmed";
  }
  if (result.status === "error" || result.status === "forbidden") {
    return "failed";
  }
  if (outcome === "failed") {
    return "send";
  }
  if (
    result.status === "ok" ||
    result.status === "no_reply" ||
    result.status === "accepted" ||
    hasConfirmedMessageDelivery(result, "sessions_send")
  ) {
    return "sent";
  }
  if (result.status === "queued") {
    return "queued";
  }
  return result.status === "started" &&
    asNullableRecord(result.retained)?.acceptance === "not_accepted"
    ? "deferred"
    : "unconfirmed";
}
