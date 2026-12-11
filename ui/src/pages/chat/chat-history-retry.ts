import {
  DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
  GatewayProtocolRequestTimeoutError,
} from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { sleepWithAbort } from "@openclaw/retry";
import {
  monotonicDeadlineAfter,
  remainingMonotonicMs,
} from "../../../../src/shared/monotonic-time.ts";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import {
  isAgentDatabaseInspectionPendingError,
  resolveGatewayReadRetryDelayMs,
} from "../../lib/gateway-availability.ts";
import { isGatewaySessionTargetChangedError } from "../../lib/gateway-errors.ts";

export const CHAT_HISTORY_RETRY_WINDOW_MS = 60_000;

type RetryableChatReadError = GatewayRequestError | GatewayProtocolRequestTimeoutError;

/** One deadline and retry policy for tail, older-page, and speculative history reads. */
export async function retryChatHistoryRead<T>(options: {
  method: "chat.history" | "chat.startup";
  controller: AbortController;
  signal?: AbortSignal;
  isCurrent: () => boolean;
  request: (signal: AbortSignal, timeoutMs: number) => Promise<T>;
  retryResponseTimeout?: boolean;
  waitForSlowResponse?: () => boolean;
  onRetry?: () => void;
}): Promise<T> {
  const { controller, method } = options;
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  const deadlineAt = monotonicDeadlineAfter(CHAT_HISTORY_RETRY_WINDOW_MS);
  // A tail read may retry a missing response, within the same monotonic budget.
  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted();
    try {
      return await options.request(
        signal,
        Math.max(
          1,
          Math.min(
            options.waitForSlowResponse?.()
              ? CHAT_HISTORY_RETRY_WINDOW_MS
              : DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
            remainingMonotonicMs(deadlineAt),
          ),
        ),
      );
    } catch (error) {
      signal.throwIfAborted();
      const remaining = remainingMonotonicMs(deadlineAt);
      if (
        remaining <= 0 ||
        !options.isCurrent() ||
        (!options.retryResponseTimeout && error instanceof GatewayProtocolRequestTimeoutError) ||
        !isRetryableChatReadError(error, method)
      ) {
        throw error;
      }
      options.onRetry?.();
      const delay = resolveGatewayReadRetryDelayMs(error, attempt);
      await sleepWithAbort(Math.min(delay, remaining), signal);
      if (delay >= remaining || remainingMonotonicMs(deadlineAt) <= 0) {
        throw isAgentDatabaseInspectionPendingError(error)
          ? error
          : new GatewayProtocolRequestTimeoutError(
              { method, timeoutMs: CHAT_HISTORY_RETRY_WINDOW_MS, requestSent: true },
              t("chat.historyRequestTimedOut"),
            );
      }
      if (!options.isCurrent()) {
        throw error;
      }
    }
  }
}

export function isRetryableChatReadError(
  err: unknown,
  method: string,
): err is RetryableChatReadError {
  if (err instanceof GatewayProtocolRequestTimeoutError) {
    return err.method === method;
  }
  // A fresh subscription rechecks access; never replay a mutation or a denial.
  if (method === "sessions.messages.subscribe" && isChatSubscriptionTargetChanged(err)) {
    return true;
  }
  if (
    !(err instanceof GatewayRequestError) ||
    err.gatewayCode !== "UNAVAILABLE" ||
    !err.retryable
  ) {
    return false;
  }
  const detailMethod = asOptionalRecord(err.details)?.method;
  return typeof detailMethod !== "string" || detailMethod === method;
}

export function isChatSubscriptionTargetChanged(error: unknown): boolean {
  return (
    error instanceof GatewayRequestError &&
    isGatewaySessionTargetChangedError(error, "sessions.messages.subscribe")
  );
}

export function formatChatHistoryLoadError(error: unknown): string {
  if (isAgentDatabaseInspectionPendingError(error)) {
    return t("chat.agentDatabaseWarming");
  }
  return error instanceof GatewayProtocolRequestTimeoutError
    ? t("chat.historyRequestTimedOut")
    : formatUiError(error);
}
