import { resolveHttpResponseRetryAdvice as resolveHttpRetryAdvice } from "../infra/retry-after.js";

const PRE_CONNECT_NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ENETUNREACH",
  "ENOTFOUND",
  "UND_ERR_CONNECT_TIMEOUT",
]);

const TRANSIENT_NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  ...PRE_CONNECT_NETWORK_ERROR_CODES,
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

export function classifyTransientNetworkErrorCode(code: string | undefined) {
  const normalized = code?.trim().toUpperCase();
  if (!normalized) {
    return undefined;
  }
  if (PRE_CONNECT_NETWORK_ERROR_CODES.has(normalized)) {
    return "pre-connect";
  }
  return TRANSIENT_NETWORK_ERROR_CODES.has(normalized) ? "ambiguous" : undefined;
}

export {
  resolveRetryConfig,
  retryAsync,
  type RetryConfig,
  type RetryInfo,
  type RetryOptions,
} from "../infra/retry.js";
export { isTransientNetworkError } from "../infra/retryable-network-errors.js";
export { sleepWithAbort } from "../infra/backoff.js";
export {
  createChannelApiRetryRunner,
  /** @deprecated Use createChannelApiRetryRunner. */
  createChannelApiRetryRunner as createTelegramRetryRunner,
  CHANNEL_API_RETRY_DEFAULTS as TELEGRAM_RETRY_DEFAULTS,
  type RetryRunner,
} from "../infra/retry-policy.js";
/** @deprecated Retained for plugins built against OpenClaw 2026.10.4 and earlier; tracked by `plugin-sdk-private-runtime-shipped-exports`. */
export { createRateLimitRetryRunner } from "../infra/retry-policy.js";
export {
  parseRetryAfterHeaderSeconds,
  resolveHttpResponseRetryFloorSeconds,
} from "../infra/retry-after.js";
/** @internal Selected retry evidence for bundled HTTP transports. */
export function resolveHttpResponseRetryAdvice(
  params: Parameters<typeof resolveHttpRetryAdvice>[0],
) {
  const { floorSeconds, parameterRejected } = resolveHttpRetryAdvice(params);
  return { floorSeconds, parameterRejected };
}

export { isStateDatabaseAdmissionClosedError } from "../infra/sqlite-error-diagnostics.js";
