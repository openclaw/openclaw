import {
  RETRY_AFTER_TEXT_RE,
  parseGoogleRetryDelaySeconds,
  parseRetryAfterErrorTiming,
  parseRetryAfterTextSeconds,
} from "@openclaw/ai/internal/retry-after";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isTransientNetworkError } from "../../infra/retryable-network-errors.js";
import {
  extractErrorHttpStatus,
  extractLeadingHttpStatus,
  extractProviderWrappedHttpStatus,
  parseApiErrorInfo,
} from "../../shared/assistant-error-format.js";
import { classifyFailoverReasonFromCode } from "./classification-rules.js";
import {
  INCOMPLETE_ASSISTANT_STREAM_RE,
  MALFORMED_SSE_MESSAGE_RE,
  isPeriodicUsageLimitErrorMessage,
} from "./message-patterns.js";
import type { FailoverClassification, FailoverSignal } from "./signal.js";

type RateLimitWindow =
  | { kind: "short"; retryAfterSeconds?: number }
  | { kind: "long" }
  | { kind: "unknown" };

const RETRYABLE_HTTP_STATUS_CODES = new Set([429, 500, 502, 503, 504, 524]);
const RATE_LIMIT_RETRY_CONTEXT_RE =
  /rate.?limit|too many requests|resource[_ -]?exhausted|daily (?:request|usage) limit|requests? per day|tokens? per day|quota[_ -]?exceeded/i;
const TRANSIENT_RETRY_EVIDENCE_RE =
  /overloaded|rate.?limit|too many requests|service.?unavailable|server.?error|internal.?error|provider.?returned.?error|network.?error|connection.?error|connection.?refused|connection.?lost|other side closed|fetch failed|upstream.?connect|reset before headers|socket hang up|socket connection was closed|timed? out|timeout|terminated|websocket.?closed|websocket.?error|ended without|http2 request did not get a response|retry delay|you can retry your request|try your request again|please retry your request|resource[_ -]?exhausted/i;
const LONG_WINDOW_RATE_LIMIT_RE =
  /\b(?:daily|weekly|monthly|tokens per day|requests per day|per[- ](?:day|week|month)|usage limits?|subscription|insufficient[_ -]?quota|current quota|quota[_ -]?exceeded|(?:go|free)usagelimiterror|available balance|out of budget)\b/i;
const SHORT_RATE_LIMIT_UNIT_RE =
  /\b(?:requests per minute|tokens per minute|per-minute|rpm|tpm)\b/i;
const SHORT_WINDOW_RATE_LIMIT_RE =
  /\b(?:requests per minute|tokens per minute|per-minute|rpm|tpm|model_cooldown)\b|请求过于频繁|调用频率|频率限制/i;
const RETRY_AFTER_VALUE_RE = RETRY_AFTER_TEXT_RE;
const MAX_SHORT_WINDOW_RETRY_AFTER_SECONDS = 60;

const CLAUDE_LIMIT_RESET_RE =
  /\bhit your (?:[a-z0-9-]+ ){0,2}limit\b[^\r\n]*?\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?(?:\s*\(([A-Za-z][A-Za-z0-9_+\-/]*)\))?/i;

function zonedParts(ms: number, timeZone: string | undefined) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour") % 24,
    minute: get("minute"),
    second: get("second"),
  };
}

/** Epoch ms of the wall-clock time `y-m-d h:min` in `timeZone` (undefined = host zone). */
function zonedWallClockToEpochMs(
  y: number,
  m: number,
  d: number,
  hour: number,
  minute: number,
  timeZone: string | undefined,
): number {
  const wallAsUtc = Date.UTC(y, m - 1, d, hour, minute);
  let guess = wallAsUtc;
  for (let i = 0; i < 2; i++) {
    const p = zonedParts(guess, timeZone);
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    guess += wallAsUtc - shown;
  }
  return guess;
}

/**
 * Claude Code reports subscription limits as "... · resets 12:10am (Asia/Dhaka)": a clock time
 * in an IANA zone (host zone when omitted). Returns ms until the next occurrence of that time,
 * rolling to the next day when it has already passed today in that zone.
 */
export function parseClaudeLimitResetDelayMs(
  message: string | undefined,
  nowMs = Date.now(),
): number | undefined {
  const match = message ? CLAUDE_LIMIT_RESET_RE.exec(message) : null;
  if (!match) {
    return undefined;
  }
  const hour12 = Number(match[1]);
  const minute = match[2] === undefined ? 0 : Number(match[2]);
  if (hour12 < 1 || hour12 > 12 || minute > 59) {
    return undefined;
  }
  const hour = (hour12 % 12) + (match[3]?.toLowerCase() === "p" ? 12 : 0);
  let timeZone: string | undefined = match[4];
  try {
    if (timeZone) {
      zonedParts(nowMs, timeZone);
    }
  } catch {
    timeZone = undefined;
  }
  const today = zonedParts(nowMs, timeZone);
  for (let addDays = 0; addDays <= 2; addDays++) {
    const day = new Date(Date.UTC(today.year, today.month - 1, today.day + addDays));
    const at = zonedWallClockToEpochMs(
      day.getUTCFullYear(),
      day.getUTCMonth() + 1,
      day.getUTCDate(),
      hour,
      minute,
      timeZone,
    );
    if (at > nowMs) {
      return at - nowMs;
    }
  }
  return undefined;
}

/** HTTP statuses the provider SDK transport permits retrying. */
export function isRetryableProviderHttpStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

/** Extract guarded HTTP status evidence for retry and diagnostic consumers. */
export function extractFailoverHttpStatus(
  message: string | undefined,
  options?: { includeLabeledStatus?: boolean },
): number | undefined {
  if (!message) {
    return undefined;
  }
  const status = options?.includeLabeledStatus
    ? extractErrorHttpStatus(message)
    : (extractLeadingHttpStatus(message.trim()) ??
      extractProviderWrappedHttpStatus(message.trim()));
  return status?.code;
}

function resolveRetrySignalStatus(signal: Pick<FailoverSignal, "message" | "status">) {
  return signal.status ?? extractFailoverHttpStatus(signal.message);
}

/** Narrow evidence that replaying the same assistant request may succeed within this session. */
function hasTransientRetryEvidence(
  signal: Pick<FailoverSignal, "code" | "message" | "status">,
): boolean {
  const status = resolveRetrySignalStatus(signal);
  return (
    (status !== undefined && RETRYABLE_HTTP_STATUS_CODES.has(status)) ||
    INCOMPLETE_ASSISTANT_STREAM_RE.test(signal.message ?? "") ||
    MALFORMED_SSE_MESSAGE_RE.test(signal.message ?? "") ||
    TRANSIENT_RETRY_EVIDENCE_RE.test(signal.message ?? "") ||
    isTransientNetworkError({ code: signal.code })
  );
}

function hasRateLimitRetryContext(signal: Pick<FailoverSignal, "message" | "status">): boolean {
  return (
    resolveRetrySignalStatus(signal) === 429 ||
    RATE_LIMIT_RETRY_CONTEXT_RE.test(signal.message ?? "")
  );
}

function proseRetrySeconds(message: string | undefined, nowMs: number): number | undefined {
  let floor: number | undefined;
  for (const match of message?.matchAll(new RegExp(RETRY_AFTER_VALUE_RE, "gi")) ?? []) {
    const seconds = parseRetryAfterTextSeconds(match[1]?.trim() ?? "", nowMs);
    if (seconds !== undefined) {
      floor = Math.max(floor ?? 0, seconds);
    }
  }
  return floor;
}

function maxDefined(...values: Array<number | undefined>): number | undefined {
  const defined = values.filter((value): value is number => value !== undefined);
  return defined.length > 0 ? Math.max(...defined) : undefined;
}

/** Explicit retry time in error text: prose hints and serialized google.rpc.RetryInfo. */
function retryTextSeconds(message: string | undefined, nowMs: number): number | undefined {
  const claudeResetMs = parseClaudeLimitResetDelayMs(message, nowMs);
  return maxDefined(
    parseGoogleRetryDelaySeconds(message),
    proseRetrySeconds(message, nowMs),
    claudeResetMs === undefined ? undefined : claudeResetMs / 1000,
  );
}

/**
 * Extracts the provider retry floor from error text and response headers. The greatest
 * explicit instruction (Retry-After headers, RetryInfo, retry prose) wins; an exhausted
 * bucket's full-refill reset applies only when the provider gave no explicit time.
 */
export function resolveRetryAfterMs(
  message: string | undefined,
  nowMs = Date.now(),
  errorBody?: unknown,
): number | undefined {
  const body = typeof errorBody === "string" ? safeParseJsonRecord(errorBody) : errorBody;
  const headers = parseRetryAfterErrorTiming(body, nowMs);
  const seconds =
    maxDefined(
      headers?.explicitSeconds,
      retryTextSeconds(message, nowMs),
      parseGoogleRetryDelaySeconds(errorBody),
    ) ?? headers?.resetSeconds;
  return seconds === undefined ? undefined : Math.ceil(seconds * 1000);
}

/** Usage-window evidence is distinct from a temporary throttle's retry floor. */
export function hasLongWindowRateLimitEvidence(message: string | undefined): boolean {
  return Boolean(
    message &&
    (LONG_WINDOW_RATE_LIMIT_RE.test(message) || isPeriodicUsageLimitErrorMessage(message)) &&
    !SHORT_RATE_LIMIT_UNIT_RE.test(message),
  );
}

/** Explicit shared token-bucket exhaustion, distinct from per-request throttling. */
export function hasOrganizationTpmRateLimitEvidence(message: string | undefined): boolean {
  const unit = message?.match(
    /\brate limit reached\b[^\r\n]*?\bin organization\b[^:\r\n]*?\bon (tokens|requests) per min(?:ute)?\b/i,
  )?.[1];
  return unit?.toLowerCase() === "tokens";
}

/** Classify provider rate-limit text without deciding a caller's retry policy. */
export function classifyRateLimitWindow(
  message: string | undefined,
  nowMs = Date.now(),
): RateLimitWindow {
  const raw = message?.trim();
  if (!raw) {
    return { kind: "unknown" };
  }
  const hasShortRateLimitUnit = SHORT_RATE_LIMIT_UNIT_RE.test(raw);
  const retryAfterSeconds = retryTextSeconds(raw, nowMs);

  if (retryAfterSeconds !== undefined) {
    return retryAfterSeconds > MAX_SHORT_WINDOW_RETRY_AFTER_SECONDS
      ? { kind: "long" }
      : { kind: "short", retryAfterSeconds };
  }
  if (RETRY_AFTER_VALUE_RE.test(raw) && !hasShortRateLimitUnit) {
    return { kind: "long" };
  }
  if (hasLongWindowRateLimitEvidence(raw)) {
    return { kind: "long" };
  }
  if (SHORT_WINDOW_RATE_LIMIT_RE.test(raw) || extractLeadingHttpStatus(raw)?.code === 429) {
    return { kind: "short" };
  }
  return { kind: "unknown" };
}

/** Apply the intra-attempt replay policy to one already-classified failover signal. */
export function shouldRetryFailoverSignal(params: {
  classification: FailoverClassification | null;
  signal: Pick<FailoverSignal, "code" | "message" | "status">;
}): boolean {
  if (
    (params.classification?.kind === "reason" &&
      params.classification.reason === "route_unavailable") ||
    !hasTransientRetryEvidence(params.signal)
  ) {
    return false;
  }
  const reason =
    params.classification?.kind === "reason" ? params.classification.reason : undefined;
  const status = resolveRetrySignalStatus(params.signal);
  // Preserve 4xx server-error retries unless a validation code proves rejection.
  if (
    reason === "format" &&
    (status === undefined ||
      (status >= 500 && status < 600) ||
      (classifyFailoverReasonFromCode(params.signal.code) ??
        classifyFailoverReasonFromCode(parseApiErrorInfo(params.signal.message)?.code)) ===
        "format")
  ) {
    return false;
  }
  const hasLongLimitWindow = classifyRateLimitWindow(params.signal.message).kind === "long";
  return !(
    hasLongLimitWindow &&
    (reason === "billing" || reason === "rate_limit" || hasRateLimitRetryContext(params.signal))
  );
}
