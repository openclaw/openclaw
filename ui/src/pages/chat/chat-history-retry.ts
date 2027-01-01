import { GatewayProtocolRequestTimeoutError } from "@openclaw/gateway-client/browser";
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
import {
  isGatewayAccessDeniedError,
  isGatewaySessionTargetChangedError,
  isRetryableGatewayReadError,
} from "../../lib/gateway-errors.ts";

export const CHAT_HISTORY_RETRY_WINDOW_MS = 60_000;

type RetryableChatReadError = GatewayRequestError | GatewayProtocolRequestTimeoutError;

export async function retryChatHistoryRead<T>(options: {
  method: "chat.history" | "chat.startup";
  controller: AbortController;
  signal?: AbortSignal;
  timeoutMs?: number;
  isCurrent: () => boolean;
  request: (signal: AbortSignal, afterTimeout: boolean) => Promise<T>;
  onRetry?: () => void;
}): Promise<T> {
  const { controller, method } = options;
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  let lastRetryableError: unknown;
  const timeoutMs = options.timeoutMs ?? CHAT_HISTORY_RETRY_WINDOW_MS;
  const deadlineAt = monotonicDeadlineAfter(timeoutMs);
  const timeout = setTimeout(
    () =>
      controller.abort(
        isAgentDatabaseInspectionPendingError(lastRetryableError)
          ? lastRetryableError
          : new GatewayProtocolRequestTimeoutError(
              { method, timeoutMs, requestSent: true },
              t("chat.historyRequestTimedOut"),
            ),
      ),
    timeoutMs,
  );
  const shouldRetry = () =>
    !signal.aborted && remainingMonotonicMs(deadlineAt) > 0 && options.isCurrent();
  try {
    for (let attempt = 0; ; attempt += 1) {
      signal.throwIfAborted();
      try {
        return await options.request(
          signal,
          lastRetryableError instanceof GatewayProtocolRequestTimeoutError,
        );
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
    if (!options.signal || options.signal.aborted || !isChatHistoryDenied(error)) {
      signal.throwIfAborted();
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export function isHiddenChatSession(error: unknown): boolean {
  return (
    error instanceof GatewayRequestError &&
    error.gatewayCode === "INVALID_REQUEST" &&
    !error.retryable &&
    /^(?:Session|Incognito session) ".+" was not found\.$/u.test(error.message)
  );
}

export function isChatHistoryDenied(error: unknown): boolean {
  return (
    isGatewayAccessDeniedError(error) ||
    isHiddenChatSession(error) ||
    (error instanceof GatewayRequestError && error.gatewayCode === "PERMISSION_DENIED")
  );
}

export function isRetryableChatReadError(
  err: unknown,
  method: string,
): err is RetryableChatReadError {
  return (
    (method === "sessions.messages.subscribe" && isChatSubscriptionTargetChanged(err)) ||
    ((err instanceof GatewayRequestError || err instanceof GatewayProtocolRequestTimeoutError) &&
      isRetryableGatewayReadError(err, method))
  );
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
