import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  hasDeliverySendEvidence,
  isDeliveryRecoveryOwnedRetry,
  isProvenDeliveryNotSentError,
  isRetryableDeliveryNotSentError,
} from "../../infra/delivery-recovery.shared.js";
import type { ReplyDispatchDeliveryOutcome } from "./reply-dispatch-outcome.types.js";
import type { ReplyDispatchSettledCounts } from "./reply-dispatcher.types.js";

export type { ReplyDispatchDeliveryOutcome } from "./reply-dispatch-outcome.types.js";

const REPLY_DISPATCH_DELIVERY_ERROR_CODE = "REPLY_DISPATCH_DELIVERY_ERROR";

export const REPLY_DISPATCH_OUTCOME_COUNTS = {
  delivered: "delivered",
  "delivered-not-visible": "deliveredNotVisible",
  "channel-transform": "deliveredNotVisible",
  cancelled: "cancelled",
  "failed-before-deliver": "failedBeforeSend",
  "recovery-owned": "failedBeforeSend",
  "failed-deliver": "failedAfterSend",
} as const satisfies Record<ReplyDispatchDeliveryOutcome, keyof ReplyDispatchSettledCounts>;

export class ReplyDispatchDeliveryError extends Error {
  readonly code = REPLY_DISPATCH_DELIVERY_ERROR_CODE;

  constructor(readonly outcome: ReplyDispatchDeliveryOutcome) {
    super("queued reply delivery failed");
    this.name = "ReplyDispatchDeliveryError";
  }
}

export function isReplyDispatchDeliveryError(error: unknown): error is ReplyDispatchDeliveryError {
  return (
    isRecord(error) &&
    error.code === REPLY_DISPATCH_DELIVERY_ERROR_CODE &&
    typeof error.outcome === "string" &&
    Object.hasOwn(REPLY_DISPATCH_OUTCOME_COUNTS, error.outcome)
  );
}

export function shouldRetryReplyDispatch(outcome: ReplyDispatchDeliveryOutcome): boolean {
  return (
    outcome === "delivered-not-visible" ||
    outcome === "cancelled" ||
    outcome === "failed-before-deliver"
  );
}

export function isReplyDispatchDeliveryPending(result: unknown): boolean {
  return (
    isRecord(result) &&
    isRecord(result.suppression) &&
    result.suppression.reason === "adapter_returned_no_identity"
  );
}

export function resolveReplyDispatchDeliveryOutcome(result: unknown): ReplyDispatchDeliveryOutcome {
  if (isReplyDispatchDeliveryPending(result)) {
    return "delivered-not-visible";
  }
  if (isRecord(result) && result.ambiguous === true) {
    return "failed-deliver";
  }
  if (!isRecord(result) || result.visibleReplySent !== false) {
    return "delivered";
  }
  return isRecord(result.suppression) && result.suppression.reason === "channel_transform"
    ? "channel-transform"
    : "delivered-not-visible";
}

export function createReplyDispatchSettledCounts(): ReplyDispatchSettledCounts {
  return {
    delivered: 0,
    deliveredNotVisible: 0,
    cancelled: 0,
    failedBeforeSend: 0,
    failedAfterSend: 0,
  };
}

export function resolveReplyDispatchErrorOutcome(error: unknown): ReplyDispatchDeliveryOutcome {
  return isRetryableDeliveryNotSentError(error)
    ? isDeliveryRecoveryOwnedRetry(error)
      ? "recovery-owned"
      : "failed-before-deliver"
    : "failed-deliver";
}

type RoutedReplyResult = {
  ok: boolean;
  delivered: boolean;
  ambiguous?: boolean;
  queueCustody?: "held" | "released";
  reason?: string;
  cause?: unknown;
};

export function mayRoutedReplyHaveArrived(
  result: RoutedReplyResult,
  sendStarted: boolean,
): boolean {
  if (result.delivered || result.ambiguous || result.queueCustody === "held") {
    return true;
  }
  return (
    sendStarted &&
    !result.ok &&
    (!isProvenDeliveryNotSentError(result.cause) || hasDeliverySendEvidence(result.cause))
  );
}

export function resolveRoutedReplyDeliveryOutcome(
  result: RoutedReplyResult,
): ReplyDispatchDeliveryOutcome {
  if (result.ambiguous) {
    return "failed-deliver";
  }
  if (result.delivered) {
    return result.ok ? "delivered" : "failed-deliver";
  }
  if (result.queueCustody === "held") {
    return "recovery-owned";
  }
  if (!result.ok) {
    return resolveReplyDispatchErrorOutcome(result.cause);
  }
  return result.reason === "channel_transform" ? "channel-transform" : "delivered-not-visible";
}
