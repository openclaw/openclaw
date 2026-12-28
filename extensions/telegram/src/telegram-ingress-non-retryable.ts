import { isChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";
import {
  collectErrorGraphCandidates,
  formatErrorMessage,
  PlatformMessageNotDispatchedError,
  readErrorName,
} from "openclaw/plugin-sdk/error-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { TelegramMessageDispatchReplayForgetError } from "./message-dispatch-dedupe.js";
import { isTelegramMessageTooLongError } from "./send-error-predicates.js";
import { TelegramIngressPayloadError } from "./telegram-ingress-spool.payload.js";

const MISSING_AGENT_HARNESS_ERROR_NAME = "MissingAgentHarnessError";
const MISSING_AGENT_HARNESS_MESSAGE_RE = /Requested agent harness "[^"]+" is not registered\./u;
const TELEGRAM_UNREACHABLE_RECIPIENT_RE =
  /\b403\b[\s\S]*\b(?:bot was blocked by the user|bot was kicked|user is deactivated)\b/iu;

export class TelegramCallbackProcessingError extends Error {
  constructor(cause: unknown) {
    super(String(cause), { cause });
    this.name = "TelegramCallbackProcessingError";
  }
}

/** The tap was refused until a Gateway restart, and its sender is being told to tap again. */
export class TelegramCallbackRestartRequiredError extends Error {
  constructor(cause: unknown) {
    super("Button tap refused until the Gateway restarts", { cause });
    this.name = "TelegramCallbackRestartRequiredError";
  }
}

const collectTelegramFailureCandidates = (err: unknown) =>
  collectErrorGraphCandidates(err, (current) => [current.cause, current.error]);

export function isTelegramSessionRestartRequiredError(err: unknown): boolean {
  return collectTelegramFailureCandidates(err).some(
    (candidate) =>
      readErrorName(candidate) === "SessionSharingAuthorityUnknownError" ||
      (isRecord(candidate) &&
        isRecord(candidate.details) &&
        candidate.details.code === "SESSION_RESTART_REQUIRED"),
  );
}

export function resolveTelegramIngressNonRetryableFailure(err: unknown) {
  const candidates = collectTelegramFailureCandidates(err);
  const callbackFailure = candidates.some(
    (candidate) => candidate instanceof TelegramCallbackProcessingError,
  );
  const partialDelivery = callbackFailure
    ? candidates.find(isChannelPartialDeliveryError)
    : undefined;
  // Wrappers repeat the recipient error text. Preserve confirmed delivery before
  // classifying that text so a later rejection cannot hide accepted message IDs.
  if (partialDelivery) {
    return {
      reason: "callback-partial-delivery" as const,
      message: `Partial callback delivery; confirmed message IDs: ${partialDelivery.deliveryResult.messageIds?.join(", ") ?? "unknown"}; ${formatErrorMessage(partialDelivery)}`,
    };
  }
  for (const candidate of candidates) {
    const message = formatErrorMessage(candidate);
    if (callbackFailure && candidate instanceof Error) {
      if (candidate instanceof PlatformMessageNotDispatchedError && !candidate.retryable) {
        return { reason: "callback-message-rejected" as const, message };
      }
      if (isTelegramMessageTooLongError(candidate)) {
        return { reason: "callback-message-too-long" as const, message };
      }
      if (
        isRecord(candidate) &&
        candidate.error_code === 400 &&
        candidate.method === "answerCallbackQuery" &&
        typeof candidate.description === "string" &&
        /query is too old|query ID is invalid/iu.test(candidate.description)
      ) {
        return { reason: "callback-query-expired" as const, message };
      }
    }
    if (candidate instanceof TelegramCallbackRestartRequiredError) {
      return { reason: "session-restart-required" as const, message };
    }
    if (candidate instanceof TelegramIngressPayloadError) {
      return { reason: "invalid-event" as const, message };
    }
    if (candidate instanceof TelegramMessageDispatchReplayForgetError) {
      return { reason: "dispatch-dedupe-rollback-failed" as const, message };
    }
    if (
      typeof candidate === "object" &&
      candidate !== null &&
      "reason" in candidate &&
      "retryable" in candidate &&
      readErrorName(candidate) === "SessionWorkStartError" &&
      candidate.reason === "archived" &&
      candidate.retryable === false
    ) {
      return { reason: "session-archived" as const, message };
    }
    if (TELEGRAM_UNREACHABLE_RECIPIENT_RE.test(message)) {
      return { reason: "recipient-unreachable" as const, message };
    }
    if (
      readErrorName(candidate) === MISSING_AGENT_HARNESS_ERROR_NAME ||
      MISSING_AGENT_HARNESS_MESSAGE_RE.test(message)
    ) {
      return { reason: "missing-agent-harness" as const, message };
    }
  }
  return null;
}
