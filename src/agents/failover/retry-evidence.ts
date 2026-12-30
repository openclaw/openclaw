import { projectDiagnosticValue } from "@openclaw/ai/diagnostics";
import {
  RETRY_AFTER_TEXT_RE,
  nestedRetryInfoSeconds,
  parseGoogleRetryDelaySeconds,
  parseRetryAfterErrorTiming,
  parseRetryAfterTextSeconds,
} from "@openclaw/ai/internal/retry-after";
import { extractBalancedJsonFragments } from "@openclaw/normalization-core";
import { safeParseJson, safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { providerTimingBody } from "../../../packages/ai/src/utils/provider-error.js";
import {
  captureApiRejection,
  PROVIDER_TRUNCATION_SUFFIX,
  readProviderFailure,
  retryEvidenceMessage,
  retryTimingText,
  withoutRejectedInput,
  type ApiRejection,
} from "../../../packages/ai/src/utils/provider-failure.js";
import {
  formatZonedTimestamp,
  resolveReportedTimeZone,
} from "../../infra/format-time/format-datetime.js";
import { parseOffsetlessIsoDateTimeInTimeZone } from "../../infra/format-time/parse-offsetless-zoned-datetime.js";
import { isTransientNetworkError } from "../../infra/retryable-network-errors.js";
import {
  extractErrorHttpStatus,
  extractLeadingHttpStatus,
  extractProviderWrappedHttpStatus,
  parseApiErrorInfo,
  stripRetryTiming,
} from "../../shared/assistant-error-format.js";
import { CLAUDE_LIMIT_RESET_RE } from "../../shared/claude-cli-usage-limit.js";
import { classifyFailoverReasonFromCode } from "./classification-rules.js";
import {
  extractAuthWrappedTransientHttpStatus,
  INCOMPLETE_ASSISTANT_STREAM_RE,
  isPeriodicUsageLimitErrorMessage,
  isTooManyConcurrentRequestsErrorMessage,
  MALFORMED_SSE_MESSAGE_RE,
} from "./message-patterns.js";
import { classificationSignal } from "./signal-details.js";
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

export function isRetryableProviderHttpStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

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

const MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split(" ");
const WEEKDAYS = "sun mon tue wed thu fri sat".split(" ");
const DAY_MS = 86_400_000;

function claudeResetSeconds(message: string | undefined, nowMs: number): number | undefined {
  const parts = message?.match(CLAUDE_LIMIT_RESET_RE)?.groups;
  if (!parts) {
    return undefined;
  }
  const zone =
    parts.zone === undefined
      ? Intl.DateTimeFormat().resolvedOptions().timeZone
      : parts.zoneEnd === ")"
        ? resolveReportedTimeZone(parts.zone)
        : undefined;
  if (!zone) {
    return undefined;
  }
  const localNow = formatZonedTimestamp(new Date(nowMs), { timeZone: zone });
  if (!localNow) {
    return undefined;
  }
  const today = localNow.slice(0, 10);
  const hour = (Number(parts.hour) % 12) + (parts.period?.toLowerCase() === "pm" ? 12 : 0);
  const clock = `T${String(hour).padStart(2, "0")}:${parts.minute ?? "00"}`;
  let days: string[];
  if (parts.month && parts.day) {
    const year = Number(today.slice(0, 4));
    const month = MONTHS.indexOf(parts.month.slice(0, 3).toLowerCase()) + 1;
    const date = `${String(month).padStart(2, "0")}-${parts.day.padStart(2, "0")}`;
    days = [`${year}-${date}`, `${year + 1}-${date}`];
  } else {
    const midnight = Date.parse(today);
    const weekday = WEEKDAYS.indexOf(parts.weekday?.toLowerCase() ?? "");
    const offset = weekday < 0 ? 0 : (weekday - new Date(midnight).getUTCDay() + 7) % 7;
    days = [offset, offset + (parts.weekday ? 7 : 1)].map((daysAhead) =>
      new Date(midnight + daysAhead * DAY_MS).toISOString().slice(0, 10),
    );
  }
  const kind = (parts.kind ?? parts.plan)?.toLowerCase();
  const maxDelay = kind === "session" || kind === "5-hour" ? 5 * 60 * 60_000 : 35 * DAY_MS;
  for (const day of days) {
    const wallTime = day + clock;
    for (const fold of ["earlier", "later"] as const) {
      const reset = parseOffsetlessIsoDateTimeInTimeZone(wallTime, zone, fold);
      if (!reset.ok) {
        if (!parts.day && day === today && localNow.slice(11, 16) > clock.slice(1)) {
          break;
        }
        return undefined;
      }
      const delay = Date.parse(reset.iso) - nowMs;
      if (delay > 0) {
        return delay <= maxDelay ? delay / 1000 : undefined;
      }
    }
  }
  return undefined;
}

function diagnosticRetryDelaySeconds(
  value: unknown,
  filter = retryTimingText,
  excludePrimaryBody = false,
) {
  if (typeof value === "string" && stripRetryTiming(value).endsWith(PROVIDER_TRUNCATION_SUFFIX)) {
    if (!value.includes('"retryDelay"')) {
      return undefined;
    }
    let floor: number | undefined;
    for (const { json } of extractBalancedJsonFragments(retryTimingText(value), {
      skipQuotedOpeners: true,
    })) {
      floor = maxDefined(floor, nestedRetryInfoSeconds(safeParseJson(json)));
    }
    return floor;
  }
  return parseGoogleRetryDelaySeconds(value, filter, excludePrimaryBody);
}

function retryTextSeconds(raw: string | undefined, nowMs: number): number | undefined {
  const message = raw && retryTimingText(raw);
  return maxDefined(
    diagnosticRetryDelaySeconds(raw),
    proseRetrySeconds(message, nowMs),
    claudeResetSeconds(message, nowMs),
  );
}

export function resolveRetryAfterMs(
  message: string | undefined,
  nowMs = Date.now(),
  errorBody?: unknown,
): number | undefined {
  const body = typeof errorBody === "string" ? safeParseJsonRecord(errorBody) : errorBody;
  const headers = parseRetryAfterErrorTiming(body, nowMs);
  // A thrown SDK error and its assistant projection must use the same
  // rejection context, even when the caller already filtered the headline.
  const snapshot =
    errorBody && typeof errorBody === "object" ? projectDiagnosticValue(errorBody) : undefined;
  const sdkHeadline =
    snapshot &&
    typeof snapshot === "object" &&
    "message" in snapshot &&
    typeof snapshot.message === "string"
      ? snapshot.message
      : undefined;
  const selected = snapshot
    ? captureApiRejection(sdkHeadline ?? message, snapshot).rejection
    : undefined;
  const filter = (text: string) => retryTimingText(text, selected);
  const timing = providerTimingBody(snapshot);
  const headline = timing.excludedPrimaryTiming ? sdkHeadline : message;
  const seconds =
    maxDefined(
      headers?.explicitSeconds,
      retryTextSeconds(headline && selected ? filter(headline) : headline, nowMs),
      diagnosticRetryDelaySeconds(errorBody, filter, timing.excludedPrimaryTiming),
      nestedRetryInfoSeconds(timing.body),
    ) ?? headers?.resetSeconds;
  return seconds === undefined ? undefined : Math.ceil(seconds * 1000);
}

export function resolveProjectedRetryTextMs(
  failure: ApiRejection | undefined,
  fallbackMessage: () => string | undefined,
  errorBody: string | undefined,
  nowMs?: number,
): number | undefined {
  if (failure?.retryTimingResolved) {
    return undefined;
  }
  return failure?.retryBodyExcluded
    ? resolveRetryAfterMs(failure.retryDiagnostic, nowMs)
    : resolveRetryAfterMs(fallbackMessage(), nowMs, errorBody);
}

export function readErrorRetrySignal(message: string, error: unknown, rawMessage = message) {
  return { message: rawMessage, retryAfterMs: resolveRetryAfterMs(message, Date.now(), error) };
}

export function hasLongWindowRateLimitEvidence(raw: string | undefined): boolean {
  const message = raw && withoutRejectedInput(raw);
  return Boolean(
    message &&
    (LONG_WINDOW_RATE_LIMIT_RE.test(message) || isPeriodicUsageLimitErrorMessage(message)) &&
    !SHORT_RATE_LIMIT_UNIT_RE.test(message),
  );
}

const ORGANIZATION_MINUTE_LIMIT =
  /\brate limit reached\b[^\r\n]*?\bin organization\b[^:\r\n]*?\bon (tokens|requests) per min(?:ute)?\b/i;

export function hasOrganizationTpmRateLimitEvidence(raw: string | undefined): boolean {
  const message = raw && withoutRejectedInput(raw);
  return message?.match(ORGANIZATION_MINUTE_LIMIT)?.[1]?.toLowerCase() === "tokens";
}

export function hasSharedRateLimitEvidence(raw: string | undefined): boolean {
  const message = raw && withoutRejectedInput(raw);
  return Boolean(
    message &&
    (ORGANIZATION_MINUTE_LIMIT.test(message) ||
      /\b(?:(?:organization|workspace|project)(?:['’]s|[- ]wide)?|provider[- ]wide)\s+(?:(?:has\s+)?(?:reached|exceeded|exhausted|hit)\s+(?:(?:its|the)\s+)?)?(?:(?:daily|weekly|monthly)\s+)?(?:quota|allowance|(?:(?:rate|usage|spend(?:ing)?|token|request)\s*)?limit)s?\b/i.test(
        message,
      )),
  );
}

export function classifyRateLimitWindow(
  message:
    | string
    | Pick<FailoverSignal, "message" | "errorType" | "retryAfterMs" | "status">
    | undefined,
  nowMs = Date.now(),
): RateLimitWindow {
  if (typeof message === "object" && message.errorType === "usage_limit_reached") {
    return { kind: "long" };
  }
  const signal = typeof message === "object" ? message : undefined;
  const text = (typeof message === "string" ? message : signal?.message)?.trim();
  if (!text) {
    return { kind: "unknown" };
  }
  const failure = signal && readProviderFailure(signal, text);
  const resolved = failure?.retryTimingResolved;
  const usesSelectedResponse = resolved || failure?.retryBodyExcluded;
  const raw = retryEvidenceMessage(text, failure);
  const hasShortRateLimitUnit = SHORT_RATE_LIMIT_UNIT_RE.test(raw);
  const retryAfterMs = signal?.retryAfterMs;
  const selectedFloor =
    usesSelectedResponse && retryAfterMs !== undefined ? retryAfterMs / 1000 : undefined;
  const retryAfterSeconds = resolved
    ? selectedFloor
    : maxDefined(selectedFloor, retryTextSeconds(raw, nowMs));

  if (retryAfterSeconds !== undefined) {
    return retryAfterSeconds > MAX_SHORT_WINDOW_RETRY_AFTER_SECONDS
      ? { kind: "long" }
      : { kind: "short", retryAfterSeconds };
  }
  if (!resolved && RETRY_AFTER_VALUE_RE.test(raw) && !hasShortRateLimitUnit) {
    return { kind: "long" };
  }
  if (hasLongWindowRateLimitEvidence(raw)) {
    return { kind: "long" };
  }
  if (
    SHORT_WINDOW_RATE_LIMIT_RE.test(raw) ||
    (usesSelectedResponse
      ? (failure?.status ?? signal?.status ?? extractFailoverHttpStatus(text))
      : extractLeadingHttpStatus(raw)?.code) === 429
  ) {
    return { kind: "short" };
  }
  return { kind: "unknown" };
}

export function shouldRetryFailoverSignal(params: {
  classification: FailoverClassification | null;
  signal: Pick<
    FailoverSignal,
    "code" | "message" | "status" | "details" | "errorType" | "retryAfterMs" | "retryDetails"
  >;
}): boolean {
  const { signal } = classificationSignal(params.signal);
  const reason =
    params.classification?.kind === "reason" ? params.classification.reason : undefined;
  if (
    (params.classification?.kind === "reason" && params.classification.sameModelRetry === false) ||
    reason === "route_unavailable" ||
    !hasTransientRetryEvidence(signal)
  ) {
    return false;
  }
  const status = resolveRetrySignalStatus(signal);
  if (
    reason === "format" &&
    (status === undefined ||
      (status >= 500 && status < 600) ||
      (classifyFailoverReasonFromCode(signal.code) ??
        classifyFailoverReasonFromCode(parseApiErrorInfo(signal.message)?.code)) === "format")
  ) {
    return false;
  }
  const hasLongLimitWindow = classifyRateLimitWindow(params.signal).kind === "long";
  return !(
    hasLongLimitWindow &&
    (reason === "billing" || reason === "rate_limit" || hasRateLimitRetryContext(signal))
  );
}
