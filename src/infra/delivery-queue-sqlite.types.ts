import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { CronRunDeliveryReceipt } from "../cron/store/run-receipt.types.js";

export type DeliveryQueueCompletionRetention =
  | "permanent"
  | Readonly<{ idPrefix: string; maxAgeMs: number; maxEntries: number }>;

/**
 * `receipt`: an ordinary failed receipt a caller opted into. It keeps no payload or producer
 * prefix, fences its exact id like an ordinary completed tombstone, and ages out with one.
 * Dead-letter health never counts it: opt in for an expected refusal, never a failed delivery.
 */
export type DeliveryQueueFailureRetention = DeliveryQueueCompletionRetention | "receipt";
export const DELIVERY_QUEUE_FAILED_RECEIPT_STATE = "failed_receipt";

export function parseDeliveryQueueCompletionRetention(
  value: unknown,
  id: string,
): DeliveryQueueCompletionRetention | undefined {
  if (value === "permanent") {
    return value;
  }
  const retention = asNullableRecord(value);
  if (!retention) {
    return undefined;
  }
  const idPrefix = typeof retention.idPrefix === "string" ? retention.idPrefix : "";
  const maxAgeMs = asPositiveSafeInteger(retention.maxAgeMs);
  const maxEntries = asPositiveSafeInteger(retention.maxEntries);
  if (!idPrefix || !id.startsWith(idPrefix) || maxAgeMs === undefined || maxEntries === undefined) {
    return undefined;
  }
  return { idPrefix, maxAgeMs, maxEntries };
}

type DeliveryQueueFailureFacts = Partial<
  Record<
    | keyof DeliveryQueueEntryState
    | "deliveryCompletion"
    | "deliveryStartedAt"
    | "failureRetention"
    | "settlementOutcome"
    | "terminalPolicy",
    unknown
  >
>;
const finite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

export function inferDeliveryQueueFailureRetention(
  entry: DeliveryQueueFailureFacts,
  id: string,
  queueName?: string,
  legacyAmbiguousSendEvidence = false,
): DeliveryQueueFailureRetention | undefined {
  // A receipt's projection names itself, so recompaction keeps it bounded.
  if (entry.recoveryState === DELIVERY_QUEUE_FAILED_RECEIPT_STATE) {
    return "receipt";
  }
  const explicit =
    parseDeliveryQueueCompletionRetention(entry.completionRetention, id) ??
    parseDeliveryQueueCompletionRetention(entry.failureRetention, id);
  if (explicit) {
    return explicit;
  }
  const fence = asNullableRecord(asNullableRecord(entry.terminalPolicy)?.fence);
  if (fence?.kind === "none") {
    return undefined;
  }
  const fenced =
    fence?.kind === "permanent" ? "permanent" : parseDeliveryQueueCompletionRetention(fence, id);
  if (fenced) {
    return fenced;
  }
  const durable =
    queueName === "outbound-preparing-v1" ||
    queueName === "outbound-legacy-preparing-v1" ||
    queueName === "outbound-prepared-migration-v1" ||
    entry.retainOnFailure === true ||
    asNullableRecord(entry.deliveryCompletion) !== null ||
    (queueName === "session" && finite(entry.availableAt));
  const ambiguous =
    legacyAmbiguousSendEvidence &&
    ((typeof entry.platformSendAttemptId === "string" && entry.platformSendAttemptId.length > 0) ||
      finite(entry.platformSendStartedAt) ||
      entry.recoveryState === "send_attempt_started" ||
      entry.recoveryState === "unknown_after_send" ||
      (queueName === "session" &&
        (finite(entry.deliveryStartedAt) ||
          (typeof entry.settlementOutcome === "string" && entry.settlementOutcome.length > 0) ||
          finite(entry.acknowledgedAt))));
  return durable || ambiguous ? "permanent" : undefined;
}

export type DeliveryQueueEntryState = {
  id: string;
  enqueuedAt: number;
  retryCount: number;
  availableAt?: number;
  requiresProducerClaim?: boolean;
  producerClaimId?: string;
  attemptCount?: number;
  completionRetention?: DeliveryQueueCompletionRetention;
  cronRunReceipt?: CronRunDeliveryReceipt;
  retainOnFailure?: true;
  acknowledgedAt?: number;
  lastAttemptAt?: number;
  lastError?: string;
  onlyUnsentFailures?: true;
  platformSendAttemptId?: string;
  platformSendStartedAt?: number;
  recoveryState?: string;
  maxRetries?: number;
};

export function resolveDeliveryQueueAttemptCount(
  entry: Pick<DeliveryQueueEntryState, "attemptCount" | "retryCount">,
): number {
  const count = entry.attemptCount;
  const persisted = typeof count === "number" && Number.isInteger(count) && count >= 0 ? count : 0;
  return Math.max(persisted, entry.retryCount);
}

export function hasLiveDeliveryQueueClaim(
  entry: DeliveryQueueEntryState,
  claimId: string,
  now: number,
): boolean {
  const unexpired = typeof entry.availableAt === "number" && entry.availableAt > now;
  return entry.recoveryState === "producer_claimed"
    ? entry.producerClaimId === claimId && unexpired
    : (entry.recoveryState === "send_attempt_started" ||
        entry.recoveryState === "unknown_after_send") &&
        entry.platformSendAttemptId === claimId &&
        (entry.requiresProducerClaim !== true || unexpired);
}

export function projectDeliveryQueueTerminalEntry(
  entry: Pick<DeliveryQueueEntryState, "id" | "retryCount">,
  terminalAt: number,
  terminal: "completed" | "failed",
  retention?: DeliveryQueueFailureRetention,
): DeliveryQueueEntryState {
  const retryCount =
    Number.isSafeInteger(entry.retryCount) && entry.retryCount >= 0 ? entry.retryCount : 0;
  const completionRetention = retention === "receipt" ? undefined : retention;
  const recoveryState =
    retention === "receipt"
      ? DELIVERY_QUEUE_FAILED_RECEIPT_STATE
      : completionRetention === "permanent"
        ? "completed_permanent"
        : completionRetention
          ? "completed_bounded"
          : undefined;
  return {
    id: entry.id,
    enqueuedAt: terminalAt,
    retryCount,
    ...(terminal === "completed" ? { acknowledgedAt: terminalAt } : { failedAt: terminalAt }),
    ...(completionRetention ? { completionRetention } : {}),
    ...(recoveryState ? { recoveryState } : {}),
  };
}
