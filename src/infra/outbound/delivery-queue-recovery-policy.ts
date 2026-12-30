import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { ChannelMessageUnknownSendReconciliationResult } from "../../channels/message/types.js";
import { resolveDeliveryQueueAttemptCount } from "../delivery-queue-sqlite.types.js";
import {
  isRetryableDeliveryNotSentError,
  resolveDeliveryNotSentRetryability,
} from "../delivery-recovery.shared.js";
import { formatErrorMessage } from "../errors.js";
import {
  FINAL_TEXT_RECOVERY_MAX_ATTEMPTS,
  hasActiveDeliveryOwner,
  type QueuedDelivery,
} from "./delivery-queue-types.js";

const DEFAULT_MAX_RETRIES = 5;
const PROVEN_UNSENT_MAX_AGE_MS = 3 * 60 * 60_000;
const TEXT_FINAL_FIELDS: Record<string, true> = {
  text: true,
  replyToId: true,
  replyToTag: true,
  replyToCurrent: true,
};

export function isOrdinaryFinalText(
  payloads: readonly ReplyPayload[],
  isTextOnlyChannelData?: (channelData: NonNullable<ReplyPayload["channelData"]>) => boolean,
): boolean {
  const payload = payloads[0];
  return (
    payloads.length === 1 &&
    payload !== undefined &&
    Boolean(payload.text?.trim()) &&
    Object.entries(payload).every(
      ([field, value]) =>
        value === undefined ||
        Object.hasOwn(TEXT_FINAL_FIELDS, field) ||
        (field === "channelData" &&
          payload.channelData !== undefined &&
          isTextOnlyChannelData?.(payload.channelData) === true),
    )
  );
}

export function isAmbiguousFinalTextCandidate(entry: QueuedDelivery): boolean {
  return (
    entry.retryAmbiguousFinalText === true &&
    (entry.ambiguousTransportError === true || entry.recoveryState === "send_attempt_started") &&
    resolveDeliveryQueueAttemptCount(entry) <
      Math.min(FINAL_TEXT_RECOVERY_MAX_ATTEMPTS, resolveMaxRetries(entry))
  );
}

export type UnknownSendReplay = "blind" | "proven";

type UnknownSendRecovery =
  | Extract<ChannelMessageUnknownSendReconciliationResult, { status: "sent" }>
  | { status: "replay"; mode: UnknownSendReplay }
  | { status: "defer"; error: string }
  | { status: "terminal"; error: string };

export function resolveUnknownSendRecovery(
  entry: QueuedDelivery,
  reconciliation: ChannelMessageUnknownSendReconciliationResult | null,
): UnknownSendRecovery {
  const state = `delivery state is ${entry.recoveryState}`;
  let error = `${state}; refusing blind replay without adapter reconciliation`;
  switch (reconciliation?.status) {
    case "sent":
      return reconciliation;
    case "not_sent":
      return entry.recoveryState === "send_attempt_started"
        ? { status: "replay", mode: "proven" }
        : { status: "terminal", error: `${state}; refusing full replay after post-send evidence` };
    case "unresolved":
      if (reconciliation.error) {
        error = `${state} and reconciliation is unresolved: ${reconciliation.error}`;
      }
      if (reconciliation.retryable === true) {
        const exhausted = resolveDeliveryQueueAttemptCount(entry) >= resolveMaxRetries(entry);
        return { status: exhausted ? "terminal" : "defer", error };
      }
      break;
    case undefined:
      break;
    default:
      reconciliation satisfies never;
  }
  return isAmbiguousFinalTextCandidate(entry)
    ? { status: "replay", mode: "blind" }
    : { status: "terminal", error };
}

export function shouldInspectQueuedDelivery(entry: QueuedDelivery, now: number): boolean {
  return Boolean(entry.settlement) || !hasActiveDeliveryOwner(entry, now);
}

export function recoveryPlatformAttemptId(entry: QueuedDelivery, claimedAttemptId?: string) {
  return claimedAttemptId !== undefined
    ? claimedAttemptId
    : typeof entry.platformSendAttemptId === "string"
      ? entry.platformSendAttemptId
      : entry.recoveryState === "producer_claimed" && typeof entry.producerClaimId === "string"
        ? entry.producerClaimId
        : typeof entry.completionRetention === "object" || entry.requiresProducerClaim === true
          ? null
          : undefined;
}

const PERMANENT_ERROR_PATTERNS: readonly RegExp[] = [
  /no conversation reference found/i,
  /chat not found/i,
  /user not found/i,
  /bot.*not.*member/i,
  /bot was blocked by the user/i,
  /forbidden: bot was kicked/i,
  /chat_id is empty/i,
  /recipient is not a valid/i,
  /ambiguous .* recipient/i,
  /User .* not in room/i,
];

export function resolveMaxRetries(entry: QueuedDelivery): number {
  const configured = entry.maxRetries;
  return typeof configured === "number" && Number.isInteger(configured) && configured > 0
    ? configured
    : DEFAULT_MAX_RETRIES;
}

export function resolveRecoveryMaxRetries(entry: QueuedDelivery, now: number): number {
  const maxRetries = resolveMaxRetries(entry);
  return entry.maxRetries === undefined &&
    entry.onlyUnsentFailures === true &&
    (entry.recoveryState === undefined || entry.recoveryState === "producer_claimed") &&
    now - entry.enqueuedAt < PROVEN_UNSENT_MAX_AGE_MS
    ? Math.max(maxRetries, resolveDeliveryQueueAttemptCount(entry) + 1)
    : maxRetries;
}

export function describeRetryExhaustion(entry: QueuedDelivery, now: number): string {
  const attempts = `${resolveDeliveryQueueAttemptCount(entry)}/${resolveMaxRetries(entry)}`;
  return entry.onlyUnsentFailures === true && entry.maxRetries === undefined
    ? `expired unsent after ${Math.floor((now - entry.enqueuedAt) / 60_000)}m (${attempts} attempts)`
    : `exceeded max retries (${attempts})`;
}

export function isPermanentDeliveryError(error: unknown): boolean {
  const retryable = resolveDeliveryNotSentRetryability(error);
  if (retryable !== undefined) {
    return !retryable;
  }
  if (isRetryableDeliveryNotSentError(error)) {
    return false;
  }
  const message = formatErrorMessage(error);
  return PERMANENT_ERROR_PATTERNS.some((re) => re.test(message));
}
