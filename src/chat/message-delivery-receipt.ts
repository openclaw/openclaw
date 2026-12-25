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

function singleSendStatus(receipt: Record<string, unknown>) {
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
  return undefined;
}

const BROADCAST_STATES = ["failed", "suppressed", "unknown", "held", "queued"] as const;
type BroadcastTargets = Partial<Record<(typeof BROADCAST_STATES)[number], number>>;

function broadcastTargetState(entry: Record<string, unknown>) {
  const payload = asOptionalRecord(entry.payload);
  if (entry.ok === true && payload?.delivered === false) {
    if (payload.status === "review_pending") {
      return "held";
    }
    if (payload.status === "delivery_queued") {
      return "queued";
    }
  }
  const status = singleSendStatus(asOptionalRecord(entry.result) ?? payload ?? entry);
  if (status === "suppressed") {
    return status;
  }
  return status || entry.sentBeforeError === true || entry.ok === true ? "unknown" : "failed";
}

export function readPendingBroadcast(
  receipt: Record<string, unknown>,
): BroadcastTargets | undefined {
  if (receipt.messageDelivery) {
    return undefined;
  }
  const recorded = asOptionalRecord(receipt.broadcastTargets);
  const states = Array.isArray(receipt.results)
    ? receipt.results.flatMap((item) => {
        const entry = asOptionalRecord(item);
        return entry ? [broadcastTargetState(entry)] : [];
      })
    : [];
  const targets: BroadcastTargets = {};
  for (const state of BROADCAST_STATES) {
    const count = recorded?.[state] ?? states.filter((item) => item === state).length;
    if (typeof count === "number" && Number.isSafeInteger(count) && count > 0) {
      targets[state] = count;
    }
  }
  return targets.held || targets.queued ? targets : undefined;
}

export function channelSendStatus(receipt: Record<string, unknown>) {
  const direct = singleSendStatus(receipt);
  const delivery = asOptionalRecord(receipt.messageDelivery);
  if (
    direct ||
    delivery?.status !== "settled" ||
    !Array.isArray(receipt.results) ||
    !receipt.results.length
  ) {
    return direct;
  }
  let confirmed = false;
  let uncertain = false;
  for (const item of receipt.results) {
    const entry = asOptionalRecord(item);
    if (!entry) {
      continue;
    }
    const result = asOptionalRecord(entry.result) ?? asOptionalRecord(entry.payload) ?? entry;
    const status = singleSendStatus(result);
    if (status === "partial_failed") {
      return "partial_failed";
    }
    if (status === "unknown" || entry.sentBeforeError === true) {
      uncertain = true;
    } else if (entry.ok === true && status !== "suppressed") {
      const evidence = readMessageDeliveryEvidence(result, "message");
      if (evidence === "sent" || evidence === "identified") {
        confirmed = true;
      } else {
        uncertain = true;
      }
    }
    if (uncertain && confirmed) {
      return "partial_failed";
    }
  }
  return uncertain ? "unknown" : undefined;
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
