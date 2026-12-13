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
  extractAuthWrappedTransientHttpStatus,
  INCOMPLETE_ASSISTANT_STREAM_RE,
  isPeriodicUsageLimitErrorMessage,
  isTooManyConcurrentRequestsErrorMessage,
  MALFORMED_SSE_MESSAGE_RE,
} from "./message-patterns.js";
import type { FailoverClassification, FailoverSignal } from "./signal.js";

type RateLimitWindow =
  | { kind: "short"; retryAfterSeconds?: number }
  | { kind: "long" }
  | { kind: "unknown" };

const RETRYABLE_HTTP_STATUS_CODES = new Set([429, 500, 502, 503, 504, 524]);
const RATE_LIMIT_RETRY_CONTEXT_RE =
  /rate.?limit|too many (?:concurrent )?requests|resource[_ -]?exhausted|daily (?:request|usage) limit|requests? per day|tokens? per day|quota[_ -]?exceeded/i;
const TRANSIENT_RETRY_EVIDENCE_RE =
  /overloaded|rate.?limit|too many (?:concurrent )?requests|service.?unavailable|server.?error|internal.?error|provider.?returned.?error|network.?error|connection.?error|connection.?refused|connection.?lost|other side closed|fetch failed|upstream.?connect|reset before headers|socket hang up|socket connection was closed|timed? out|timeout|terminated|websocket.?closed|websocket.?error|ended without|http2 request did not get a response|retry delay|you can retry your request|try your request again|please retry your request|resource[_ -]?exhausted/i;
const LONG_WINDOW_RATE_LIMIT_RE =
  /\b(?:daily|weekly|monthly|tokens per day|requests per day|per[- ](?:day|week|month)|usage limits?|subscription|insufficient[_ -]?quota|current quota|quota[_ -]?exceeded|(?:go|free)usagelimiterror|available balance|out of budget)\b/i;
const SHORT_RATE_LIMIT_UNIT_RE =
  /\b(?:requests per minute|tokens per minute|per-minute|rpm|tpm)\b/i;
const SHORT_WINDOW_RATE_LIMIT_RE =
  /\b(?:requests per minute|tokens per minute|per-minute|rpm|tpm|model_cooldown)\b|请求过于频繁|调用频率|频率限制/i;
const RETRY_AFTER_VALUE_RE = RETRY_AFTER_TEXT_RE;
const MAX_SHORT_WINDOW_RETRY_AFTER_SECONDS = 60;

const CLAUDE_LIMIT_RESET_RE =
  /\bhit your (?:[a-z0-9-]+ ){0,2}limit\b[^\r\n]*?\bresets?\s+(?:(?:on\s+)?(?<month>jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(?<day>\d{1,2})(?:st|nd|rd|th)?\b,?\s+)?(?:at\s+)?(?<hour>\d{1,2})(?::(?<minute>\d{2}))?\s*(?<meridiem>[ap])\.?m\.?(?:\s*\((?<zone>[A-Za-z][A-Za-z0-9_+\-/]*)\))?/i;

const CLAUDE_LIMIT_MONTHS = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];
/** Dated resets further out than this are treated as unparseable rather than trusted. */
const CLAUDE_LIMIT_MAX_DATED_RESET_MS = 35 * 24 * 60 * 60 * 1000;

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
 * rolling to the next day when it has already passed today in that zone. A leading month/day
 * ("resets Dec 6 at 4am (Europe/Amsterdam)") resolves to the nearest future occurrence of that
 * date (next year if already past) and is dropped when invalid or more than ~35 days ahead.
 */
export function parseClaudeLimitResetDelayMs(
  message: string | undefined,
  nowMs = Date.now(),
): number | undefined {
  const match = message ? CLAUDE_LIMIT_RESET_RE.exec(message) : null;
  if (!match) {
    return undefined;
  }
  const groups = match.groups ?? {};
  const hour12 = Number(groups.hour);
  const minute = groups.minute === undefined ? 0 : Number(groups.minute);
  if (hour12 < 1 || hour12 > 12 || minute > 59) {
    return undefined;
  }
  const hour = (hour12 % 12) + (groups.meridiem?.toLowerCase() === "p" ? 12 : 0);
  let timeZone: string | undefined = groups.zone;
  try {
    if (timeZone) {
      zonedParts(nowMs, timeZone);
    }
  } catch {
    timeZone = undefined;
  }
  const today = zonedParts(nowMs, timeZone);
  if (groups.month !== undefined) {
    const month = CLAUDE_LIMIT_MONTHS.indexOf(groups.month.slice(0, 3).toLowerCase()) + 1;
    const day = Number(groups.day);
    for (const year of [today.year, today.year + 1]) {
      const check = new Date(Date.UTC(year, month - 1, day));
      if (check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) {
        return undefined;
      }
      const at = zonedWallClockToEpochMs(year, month, day, hour, minute, timeZone);
      if (at > nowMs) {
        return at - nowMs <= CLAUDE_LIMIT_MAX_DATED_RESET_MS ? at - nowMs : undefined;
      }
    }
    return undefined;
  }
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
  signal: Pick<FailoverSignal, "code" | "message" | "status" | "details">,
): boolean {
  const status = resolveRetrySignalStatus(signal);
  const wrappedStatus =
    extractAuthWrappedTransientHttpStatus(signal.message) ??
    signal.details?.reduce<number | undefined>(
      (found, detail) => found ?? extractAuthWrappedTransientHttpStatus(detail),
      undefined,
    );
  return (
    (status !== undefined && RETRYABLE_HTTP_STATUS_CODES.has(status)) ||
    (wrappedStatus !== undefined && isRetryableProviderHttpStatus(wrappedStatus)) ||
    INCOMPLETE_ASSISTANT_STREAM_RE.test(signal.message ?? "") ||
    MALFORMED_SSE_MESSAGE_RE.test(signal.message ?? "") ||
    TRANSIENT_RETRY_EVIDENCE_RE.test(signal.message ?? "") ||
    Boolean(signal.details?.some(isTooManyConcurrentRequestsErrorMessage)) ||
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

/** A thrown error can wrap provider text in its own retry or failover message. */
export function readErrorRetrySignal(message: string, error: unknown, rawMessage = message) {
  return { message: rawMessage, retryAfterMs: resolveRetryAfterMs(message, Date.now(), error) };
}

/** Usage-window evidence is distinct from a temporary throttle's retry floor. */
export function hasLongWindowRateLimitEvidence(message: string | undefined): boolean {
  return Boolean(
    message &&
    (LONG_WINDOW_RATE_LIMIT_RE.test(message) || isPeriodicUsageLimitErrorMessage(message)) &&
    !SHORT_RATE_LIMIT_UNIT_RE.test(message),
  );
}

const ORGANIZATION_MINUTE_LIMIT =
  /\brate limit reached\b[^\r\n]*?\bin organization\b[^:\r\n]*?\bon (tokens|requests) per min(?:ute)?\b/i;

/** Explicit shared token-bucket exhaustion, distinct from per-request throttling. */
export function hasOrganizationTpmRateLimitEvidence(message: string | undefined): boolean {
  return message?.match(ORGANIZATION_MINUTE_LIMIT)?.[1]?.toLowerCase() === "tokens";
}

export function hasSharedRateLimitEvidence(message: string | undefined): boolean {
  return Boolean(
    message &&
    (ORGANIZATION_MINUTE_LIMIT.test(message) ||
      /\b(?:(?:organization|workspace|project)(?:['’]s|[- ]wide)?|provider[- ]wide)\s+(?:quota\b|(?:rate|usage|spend|token|request)\s*limit)/i.test(
        message,
      )),
  );
}

export function classifyRateLimitWindow(
  message: string | Pick<FailoverSignal, "message" | "errorType"> | undefined,
  nowMs = Date.now(),
): RateLimitWindow {
  if (typeof message === "object" && message.errorType === "usage_limit_reached") {
    return { kind: "long" };
  }
  const raw = (typeof message === "object" ? message.message : message)?.trim();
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
  signal: Pick<FailoverSignal, "code" | "message" | "status" | "details" | "errorType">;
}): boolean {
  const reason =
    params.classification?.kind === "reason" ? params.classification.reason : undefined;
  if (
    (params.classification?.kind === "reason" && params.classification.sameModelRetry === false) ||
    reason === "route_unavailable" ||
    !hasTransientRetryEvidence(params.signal)
  ) {
    return false;
  }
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
  const hasLongLimitWindow = classifyRateLimitWindow(params.signal).kind === "long";
  return !(
    hasLongLimitWindow &&
    (reason === "billing" || reason === "rate_limit" || hasRateLimitRetryContext(params.signal))
  );
}
