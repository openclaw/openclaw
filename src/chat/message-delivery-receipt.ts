import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  PLUGIN_SIGNALS,
  visitPluginEnvelope,
  normalizeMessageDeliveryStatus,
  pluginDeliveryIds,
  NON_DELIVERY_IDS,
} from "../agents/embedded-agent-messaging-status.js";

export function sessionSendErrorDisposition(receipt: Record<string, unknown>) {
  const { status, sentBeforeError, targetDisposition } = receipt;
  if (status !== "error" || receipt.middlewareError === true) {
    return undefined;
  }
  if (sentBeforeError === true) {
    return targetDisposition === "queued" || targetDisposition === "steered"
      ? targetDisposition
      : undefined;
  }
  return targetDisposition === "not_accepted" ? targetDisposition : undefined;
}

export function singleSendStatus(receipt: Record<string, unknown>) {
  if (receipt.deliveryStatus === "partial_failed") {
    return "partial_failed";
  }
  if (receipt.deliveryStatus === "suppressed") {
    return receipt.suppressionReason === "adapter_returned_no_identity" ? "unknown" : "suppressed";
  }
  if (
    receipt.deliveryStatus === "unknown" ||
    (receipt.sentBeforeError === true &&
      (!receipt.messageDelivery || receipt.deliveryStatus === "failed"))
  ) {
    return "unknown";
  }
  return receipt.deliveryStatus === "failed" ? "failed" : undefined;
}

export const DELIVERY_TARGET_STATES = [
  "sent",
  "failed",
  "partial",
  "suppressed",
  "unknown",
  "held",
  "queued",
] as const;
type DeliveryTargetState = (typeof DELIVERY_TARGET_STATES)[number];
export type DeliveryTargets = Partial<Record<DeliveryTargetState, number>>;

function readTargetState(entry: Record<string, unknown>): DeliveryTargetState {
  if (entry.attempted === false) {
    return "suppressed";
  }
  const payload = asOptionalRecord(entry.payload);
  if (entry.ok === true && payload?.delivered === false) {
    if (payload.status === "review_pending") {
      return "held";
    }
    if (payload.status === "delivery_queued") {
      return "queued";
    }
  }
  const receipts = [asOptionalRecord(entry.result), payload, entry].filter(
    (receipt) => receipt !== undefined,
  );
  const status = receipts.map(singleSendStatus).find(Boolean);
  if (status) {
    return status === "partial_failed" ? "partial" : status;
  }
  if (receipts.some((receipt) => receipt.status === "suppressed")) {
    return "suppressed";
  }
  if (entry.ok !== true) {
    return "failed";
  }
  const confirmed = receipts.some((receipt) => {
    const evidence = readMessageDeliveryEvidence(receipt, "message");
    return evidence === "sent" || evidence === "identified";
  });
  return confirmed ? "sent" : "unknown";
}

export function readBroadcastTargets(
  receipt: Record<string, unknown>,
): DeliveryTargets | undefined {
  if (
    receipt.middlewareError === true ||
    receipt.dryRun === true ||
    asOptionalRecord(receipt.messageDelivery)?.status === "dryRun"
  ) {
    return undefined;
  }
  const targets: DeliveryTargets = {};
  if (Array.isArray(receipt.results)) {
    for (const item of receipt.results) {
      const entry = asOptionalRecord(item);
      if (typeof entry?.ok !== "boolean") {
        return undefined;
      }
      const state = readTargetState(entry);
      targets[state] = (targets[state] ?? 0) + 1;
    }
  } else {
    const recorded = asOptionalRecord(receipt.broadcastTargets);
    for (const state of DELIVERY_TARGET_STATES) {
      const count = recorded?.[state];
      if (typeof count === "number" && Number.isSafeInteger(count) && count > 0) {
        targets[state] = count;
      }
    }
  }
  return Object.keys(targets).length ? targets : undefined;
}

export function readMessageDeliveryEvidence(
  receipt: Record<string, unknown>,
  toolName: unknown,
): "sent" | "identified" | "unknown" | undefined {
  if (
    toolName !== "message" &&
    toolName !== "sessions_send" &&
    toolName !== "conversations_send" &&
    toolName !== "conversations_turn"
  ) {
    return undefined;
  }
  if (receipt.middlewareError === true && receipt.status === "error") {
    return "unknown";
  }
  if (
    receipt.messageDelivery ||
    (toolName !== "message" &&
      !(receipt.ok === true && receipt.status === undefined && receipt.deliveryStatus === "sent"))
  ) {
    return undefined;
  }
  let identified = receipt.hasMessageId === true;
  let sent = false;
  const invalid = visitPluginEnvelope(
    receipt,
    (record, status) => {
      if (
        PLUGIN_SIGNALS.dryRun(record, status) ||
        PLUGIN_SIGNALS.partial(record, status) ||
        PLUGIN_SIGNALS.failure(record) ||
        PLUGIN_SIGNALS.nonDelivery(record, status) ||
        PLUGIN_SIGNALS.noOp(record, status) ||
        (status && status !== "sent" && status !== "ok" && status !== "success")
      ) {
        return true;
      }
      sent ||= status === "sent";
      identified ||= pluginDeliveryIds(record).some((value) => {
        const id = normalizeMessageDeliveryStatus(value);
        return Boolean(id && id !== "ok" && id !== "unknown" && !NON_DELIVERY_IDS.has(id));
      });
      return false;
    },
    "structured",
  );
  if (invalid) {
    return undefined;
  }
  return sent ? "sent" : identified ? "identified" : undefined;
}
