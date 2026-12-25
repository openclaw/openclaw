import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isToolCallDispatcherName,
  unwrapToolResultTextForDisplay,
} from "../../../../../src/agents/tool-display-call.js";
import { isMessageToolSendActionName } from "../../../../../src/channels/plugins/message-action-names.js";
import {
  type DeliveryTargets,
  readBroadcastTargets,
  readMessageDeliveryEvidence,
  sessionSendErrorDisposition,
  singleSendStatus,
} from "../../../../../src/chat/message-delivery-receipt.js";
import type { ToolCard, ToolCardOutcome } from "../../../lib/chat/chat-types.ts";
import { t } from "../../../lib/reactive/i18n.ts";

export function isDeliveryTool(name: string) {
  return name === "sessions_send" || name === "conversations_send" || name === "conversations_turn";
}

export function readConversationDelivery(card: ToolCard, name: string, outcome: ToolCardOutcome) {
  if (name === "sessions_send" || !isDeliveryTool(name)) {
    return undefined;
  }
  if (outcome === "blocked" || outcome === "skipped") {
    return outcome === "blocked" ? "failed" : "suppressed";
  }
  if (outcome !== "succeeded" && outcome !== "failed" && outcome !== "unknown") {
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

type DeliveryState = keyof DeliveryTargets | "deferred" | "timeout" | "replyUnavailable";
export type DeliveryTally = Partial<Record<DeliveryState, number>>;

export function readMessageDelivery(
  card: ToolCard,
  args: Record<string, unknown> | null,
  outcome: ToolCardOutcome,
): { state?: keyof DeliveryTargets | "dryRun"; targets?: DeliveryTargets } | undefined {
  const action = args?.action;
  const stopped = outcome === "blocked" || outcome === "skipped";
  if (
    args?.dryRun ||
    (stopped
      ? !action
      : (outcome !== "succeeded" && outcome !== "failed" && outcome !== "unknown") ||
        card.toolOutput?.outcome === "unknown") ||
    (action &&
      action !== "broadcast" &&
      action !== "poll" &&
      action !== "reply" &&
      !isMessageToolSendActionName(action))
  ) {
    return undefined;
  }
  if (stopped) {
    return { state: outcome === "blocked" ? "failed" : "suppressed" };
  }
  const result = deliveryReceipt(card);
  const targets = !action || action === "broadcast" ? readBroadcastTargets(result) : undefined;
  if (targets) {
    return { targets };
  }
  const evidence = readMessageDeliveryEvidence(result, "message");
  const channel = singleSendStatus(result);
  if (channel === "unknown" || (evidence === "unknown" && action)) {
    return { state: "unknown" };
  }
  const fact = asNullableRecord(result.messageDelivery);
  if (
    channel === "partial_failed" ||
    (fact?.status === "settled" && fact.partialDelivery === true)
  ) {
    return { state: "partial" };
  }
  if (channel === "failed" || fact?.status === "failed" || result.status === "blocked") {
    return { state: "failed" };
  }
  if (channel === "suppressed" || result.status === "suppressed" || fact?.status === "suppressed") {
    return { state: "suppressed" };
  }
  if (result.status === "delivery_queued") {
    return { state: "queued" };
  }
  if (result.status === "review_pending" && result.delivered === false) {
    return { state: "held" };
  }
  const confirmed =
    outcome !== "failed" &&
    ((action && fact?.status === "settled") ||
      (action !== "broadcast" && (evidence === "sent" || (action && evidence === "identified"))));
  if (confirmed) {
    return { state: "sent" };
  }
  const preview = fact?.status === "dryRun" || result.dryRun === true;
  if (
    !action ||
    (action !== "send" && action !== "broadcast" && (preview || outcome === "succeeded"))
  ) {
    return undefined;
  }
  return { state: preview ? "dryRun" : "unknown" };
}

export function readSendState(
  card: ToolCard,
  name: string,
  outcome: ToolCardOutcome,
): DeliveryState {
  if (outcome === "skipped") {
    return "suppressed";
  }
  const state =
    name === "sessions_send"
      ? readSessionSendAction(card, outcome)
      : readConversationDelivery(card, name, outcome);
  switch (state) {
    case "sending":
    case "send":
    case undefined:
    case "unconfirmed":
      return "unknown";
    case "replyTimedOut":
      return "timeout";
    case "replied":
      return "sent";
    default:
      return state;
  }
}

export function countDeliveries(tally: DeliveryTally) {
  return Object.values(tally).reduce((sum, count) => sum + count, 0);
}

export function describeDeliveries(
  tally: DeliveryTally,
  couldNotSend = t("chat.toolCards.conversationDelivery.failed"),
  notices: Iterable<string> = [],
) {
  const group = (key: string, count?: number) =>
    t("chat.toolCards.group." + key, { count: String(count) });
  const sent = (tally.sent ?? 0) + (tally.timeout ?? 0) + (tally.replyUnavailable ?? 0);
  const total = countDeliveries(tally);
  const multiple = total > 1;
  const issues = [...notices];
  if (tally.failed) {
    issues.push(
      multiple
        ? group(tally.failed === total ? "failedMessages" : "failedCount", tally.failed)
        : couldNotSend,
    );
  }
  for (const state of ["partial", "suppressed", "unknown", "deferred", "held", "queued"] as const) {
    const count = tally[state];
    if (count) {
      issues.push(
        multiple
          ? group(state + "Count", count)
          : t(
              state === "deferred"
                ? "chat.toolCards.sessionSend.deferred"
                : "chat.toolCards.conversationDelivery." + state,
            ),
      );
    }
  }
  if (tally.timeout) {
    issues.push(group("timedOut"));
  }
  if (tally.replyUnavailable) {
    issues.push(group("replyUnavailable"));
  }
  if (sent) {
    issues.unshift(
      multiple
        ? group(issues.length ? "sentCount" : "sentMessages", sent)
        : t("chat.toolCards.sessionSend.sent"),
    );
  }
  return issues.join(" · ");
}

export function readSessionSendAction(card: ToolCard, outcome: ToolCardOutcome) {
  if (outcome === "blocked") {
    return "failed";
  }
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
