import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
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

/** An admitted read was superseded; the reader can retry the same selection. */
export class ChatHistoryInterruptedError extends Error {
  constructor() {
    super(t("chat.thread.earlierInterrupted"));
    this.name = "ChatHistoryInterruptedError";
  }
}

export function describeChatHistoryLoadFailure(error: unknown): {
  message: string;
  retryMessage: boolean;
} {
  return {
    message: formatChatHistoryLoadError(error),
    // Manual selection recovery is distinct from the transport's automatic retry policy.
    retryMessage:
      error instanceof ChatHistoryInterruptedError ||
      isRetryableChatReadError(error, "chat.history") ||
      (error instanceof GatewayRequestError && error.gatewayCode === "UNAVAILABLE"),
  };
}

type RetryableChatReadError = GatewayRequestError | GatewayProtocolRequestTimeoutError;

/** One deadline and retry policy for tail, older-page, and speculative history reads. */
export async function retryChatHistoryRead<T>(options: {
  method: "chat.history" | "chat.startup";
  controller: AbortController;
  signal?: AbortSignal;
  isCurrent: () => boolean;
  request: (signal: AbortSignal) => Promise<T>;
  onRetry?: () => void;
}): Promise<T> {
  const { controller, method } = options;
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  let lastRetryableError: unknown;
  const deadlineAt = monotonicDeadlineAfter(CHAT_HISTORY_RETRY_WINDOW_MS);
  const timeout = setTimeout(
    () =>
      controller.abort(
        isAgentDatabaseInspectionPendingError(lastRetryableError)
          ? lastRetryableError
          : new GatewayProtocolRequestTimeoutError(
              { method, timeoutMs: CHAT_HISTORY_RETRY_WINDOW_MS, requestSent: true },
              t("chat.historyRequestTimedOut"),
            ),
      ),
    CHAT_HISTORY_RETRY_WINDOW_MS,
  );
  const shouldRetry = () =>
    !signal.aborted && remainingMonotonicMs(deadlineAt) > 0 && options.isCurrent();
  try {
    for (let attempt = 0; ; attempt += 1) {
      signal.throwIfAborted();
      try {
        return await options.request(signal);
      } catch (error) {
        if (!shouldRetry() || !isRetryableChatReadError(error, method)) {
          throw error;
        }
        lastRetryableError = error;
        options.onRetry?.();
        await sleepWithAbort(resolveGatewayReadRetryDelayMs(error, attempt), signal);
        if (!shouldRetry()) {
          throw error;
        }
      }
    }
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timeout);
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
