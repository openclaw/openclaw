import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isToolCallDispatcherName,
  unwrapToolResultTextForDisplay,
} from "../../../../../src/agents/tool-display-call.js";
import { isMessageToolSendActionName } from "../../../../../src/channels/plugins/message-action-names.js";
import {
  channelSendStatus,
  readMessageDeliveryEvidence,
  readPendingBroadcast,
  sessionSendErrorDisposition,
} from "../../../../../src/chat/message-delivery-receipt.js";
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
  const status = readMessageDeliveryEvidence(receipt, name) ?? receipt.status;
  if (name === "conversations_turn" && status === "sent") {
    return "replyUnavailable";
  }
  if (status === "blocked") {
    return "failed";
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
  return "unknown";
}

export function deliveryReceipt(card: ToolCard) {
  const details = asNullableRecord(card.details);
  const receipt = isToolCallDispatcherName(card.name)
    ? asNullableRecord(asNullableRecord(details?.result)?.details)
    : details;
  if (
    receipt?.status ||
    receipt?.messageDelivery ||
    receipt?.deliveryStatus ||
    receipt?.hasMessageId === true ||
    receipt?.messageId ||
    receipt?.pollId ||
    receipt?.message ||
    receipt?.result ||
    receipt?.payload ||
    receipt?.results ||
    receipt?.broadcastTargets ||
    receipt?.details ||
    receipt?.sendResult ||
    receipt?.toolResult ||
    receipt?.ok !== undefined ||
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
  const evidence = readMessageDeliveryEvidence(result, "message");
  const channel = channelSendStatus(result);
  if (channel === "unknown" || (evidence === "unknown" && action)) {
    return "unknown";
  }
  if ((!action || action === "broadcast") && readPendingBroadcast(result)) {
    return "pendingBroadcast";
  }
  const fact = asNullableRecord(result.messageDelivery);
  if (
    channel === "partial_failed" ||
    (fact?.status === "settled" && fact.partialDelivery === true)
  ) {
    return "partial";
  }
  if (fact?.status === "failed" || result.status === "blocked") {
    return "failed";
  }
  if (channel === "suppressed" || result.status === "suppressed" || fact?.status === "suppressed") {
    return "suppressed";
  }
  if (result.status === "delivery_queued") {
    return "queued";
  }
  if (result.status === "review_pending" && result.delivered === false) {
    return "held";
  }
  if (action !== "send" && action !== "broadcast") {
    return undefined;
  }
  if (fact?.status === "dryRun" || result.dryRun === true) {
    return "dryRun";
  }
  return outcome !== "failed" &&
    (fact?.status === "settled" ||
      (action === "send" && (evidence === "sent" || evidence === "identified")))
    ? "sent"
    : "unknown";
}

export function readSessionSendAction(card: ToolCard, outcome: ToolCardOutcome) {
  if (outcome !== "succeeded" && outcome !== "failed" && outcome !== "unknown") {
    return outcome === "running" ? "sending" : "send";
  }
  if (outcome === "unknown" && card.toolOutput?.outcome === "unknown") {
    return "unconfirmed";
  }
  const result = deliveryReceipt(card);
  if (result.status === "error") {
    const disposition = sessionSendErrorDisposition(result);
    const acceptance = asNullableRecord(result.selfHold)?.acceptance;
    if (acceptance === "not_accepted" || disposition === "not_accepted") {
      return "failed";
    }
    return disposition ? "replyUnavailable" : "unconfirmed";
  }
  if (result.status === "forbidden" || result.status === "blocked") {
    return "failed";
  }
  if (
    result.status === "accepted" &&
    asNullableRecord(result.replyWait)?.status === "unavailable"
  ) {
    return "replyUnavailable";
  }
  if (result.status === "timeout" && result.sentBeforeError === true) {
    return "replyTimedOut";
  }
  if (outcome === "failed") {
    return "unconfirmed";
  }
  if (
    result.status === "ok" ||
    result.status === "no_reply" ||
    result.status === "accepted" ||
    readMessageDeliveryEvidence(result, "sessions_send") === "sent"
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
