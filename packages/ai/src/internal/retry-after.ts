import {
  MAX_GOOGLE_ERROR_DETAILS,
  ownDataValue,
  readHttpRetryBody,
  visitRetryDetails,
} from "../utils/provider-failure.js";

const HTTP_DATE_MONTH_INDEX = new Map(
  ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].map(
    (month, index) => [month, index],
  ),
);
const HTTP_DATE_SHORT_WEEKDAY_INDEX = new Map(
  ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((weekday, index) => [weekday, index]),
);

const IMF_FIXDATE_RE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const OBSOLETE_RFC850_DATE_RE =
  /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const OBSOLETE_ASCTIME_DATE_RE =
  /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{2}| \d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

type HttpDateComponents = {
  weekday: number | undefined;
  year: number;
  month: number | undefined;
  day: number;
  hours: number;
  minutes: number;
  seconds: number;
};

type HttpDateInstant = {
  timestampMs: number;
  leapSecond: boolean;
};

const QUOTA_RESET_HEADERS = [
  ...["tokens", "requests", "project-tokens"].map((dimension) => ({
    remaining: `x-ratelimit-remaining-${dimension}`,
    reset: `x-ratelimit-reset-${dimension}`,
    parseResetSeconds: parseQuotaResetSeconds,
  })),
  ...["requests", "tokens", "input-tokens", "output-tokens"].map((dimension) => ({
    remaining: `anthropic-ratelimit-${dimension}-remaining`,
    reset: `anthropic-ratelimit-${dimension}-reset`,
    parseResetSeconds: parseRfc3339ResetSeconds,
  })),
];
const TIMING_HEADER_NAMES = new Set([
  "retry-after",
  "retry-after-ms",
  ...QUOTA_RESET_HEADERS.flatMap(({ remaining, reset }) => [remaining, reset]),
]);

export type RetryAfterTiming = { explicitSeconds?: number; resetSeconds?: number };

function maxDefined(...values: Array<number | undefined>): number | undefined {
  let floor: number | undefined;
  for (const value of values) {
    if (value !== undefined) {
      floor = Math.max(floor ?? 0, value);
    }
  }
  return floor;
}

export function parseRetryAfterHeadersSeconds(
  headers: unknown,
  nowMs = Date.now(),
  status?: number,
): number | undefined {
  const timing = parseRetryAfterHeadersTiming(headers, nowMs, status);
  return timing?.explicitSeconds ?? timing?.resetSeconds;
}

export function parseRetryAfterHeadersTiming(
  headers: unknown,
  nowMs = Date.now(),
  status?: number,
): RetryAfterTiming | undefined {
  if (!headers || typeof headers !== "object") {
    return undefined;
  }
  try {
    let entries: Array<[string, unknown]>;
    try {
      entries = [...TIMING_HEADER_NAMES].map<[string, unknown]>((key) => [
        key,
        Headers.prototype.get.call(headers, key),
      ]);
    } catch {
      entries = Object.getOwnPropertyNames(headers).flatMap<[string, unknown]>((key) => {
        const name = key.toLowerCase();
        return TIMING_HEADER_NAMES.has(name) ? [[name, ownDataValue(headers, key)]] : [];
      });
    }
    let floor: number | undefined;
    for (const [key, value] of entries) {
      if (key !== "retry-after" && key !== "retry-after-ms") {
        continue;
      }
      const text =
        typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";
      const milliseconds = key === "retry-after-ms";
      const numeric =
        typeof value === "number"
          ? value >= 0 && (milliseconds || Number.isInteger(value) || value === Infinity)
          : (milliseconds ? /^\d+(?:\.\d+)?$/ : /^\d+$/).test(text);
      const number = typeof value === "number" ? value : Number(text);
      const retryAt =
        !numeric && !milliseconds ? parseRetryAfterHttpDateMs(text, nowMs) : undefined;
      const seconds = numeric
        ? Number.isFinite(number) && number <= Number.MAX_SAFE_INTEGER
          ? number / (milliseconds ? 1000 : 1)
          : Infinity
        : retryAt === undefined
          ? undefined
          : Math.max(0, (retryAt - nowMs) / 1000);
      if (seconds !== undefined) {
        floor = Math.max(floor ?? 0, seconds);
      }
    }
    let resetFloor: number | undefined;
    if (status === 429) {
      const values = new Map(entries);
      for (const {
        remaining: remainingKey,
        reset: resetKey,
        parseResetSeconds,
      } of QUOTA_RESET_HEADERS) {
        const remaining = values.get(remainingKey);
        const numericRemaining =
          typeof remaining === "number"
            ? remaining
            : typeof remaining === "string" && /^-?\d+(?:\.\d+)?$/.test(remaining.trim())
              ? Number(remaining)
              : Number.NaN;
        if (!Number.isFinite(numericRemaining) || numericRemaining > 0) {
          continue;
        }
        const reset = values.get(resetKey);
        const seconds = typeof reset === "string" ? parseResetSeconds(reset, nowMs) : undefined;
        resetFloor = maxDefined(resetFloor, seconds);
      }
    }
    return floor === undefined && resetFloor === undefined
      ? undefined
      : {
          ...(floor === undefined ? {} : { explicitSeconds: floor }),
          ...(resetFloor === undefined ? {} : { resetSeconds: resetFloor }),
        };
  } catch {
    return undefined;
  }
}

function parseRfc3339ResetSeconds(value: string, nowMs: number): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    return undefined;
  }
  const resetAtMs = Date.parse(value);
  return Number.isFinite(resetAtMs) ? Math.max(0, (resetAtMs - nowMs) / 1000) : undefined;
}

function parseQuotaResetSeconds(value: string): number | undefined {
  if (!/^(?:\d+(?:\.\d+)?(?:ms|s|m|h))+$/.test(value)) {
    return undefined;
  }
  const scales: Record<string, number> = { ms: 0.001, s: 1, m: 60, h: 3600 };
  let seconds = 0;
  for (const match of value.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/g)) {
    const scale = scales[match[2] ?? ""];
    if (scale === undefined) {
      return undefined;
    }
    seconds += Number(match[1]) * scale;
  }
  return Number.isFinite(seconds) && seconds <= Number.MAX_SAFE_INTEGER ? seconds : Infinity;
}

export function parseRetryAfterErrorSeconds(
  error: unknown,
  nowMs = Date.now(),
): number | undefined {
  const timing = parseRetryAfterErrorTiming(error, nowMs);
  return timing?.explicitSeconds ?? timing?.resetSeconds;
}

export function parseRetryAfterErrorTiming(
  error: unknown,
  nowMs = Date.now(),
): RetryAfterTiming | undefined {
  try {
    const status = ownDataValue(error, "status") ?? ownDataValue(error, "statusCode");
    const response = ownDataValue(error, "response");
    const responseStatus = ownDataValue(response, "status") ?? ownDataValue(response, "statusCode");
    const direct = parseRetryAfterHeadersTiming(
      ownDataValue(error, "headers"),
      nowMs,
      typeof status === "number" ? status : undefined,
    );
    const responseTiming = parseRetryAfterHeadersTiming(
      ownDataValue(response, "headers"),
      nowMs,
      typeof responseStatus === "number"
        ? responseStatus
        : typeof status === "number"
          ? status
          : undefined,
    );
    const explicitSeconds = maxDefined(direct?.explicitSeconds, responseTiming?.explicitSeconds);
    const resetSeconds = maxDefined(direct?.resetSeconds, responseTiming?.resetSeconds);
    return explicitSeconds === undefined && resetSeconds === undefined
      ? undefined
      : {
          ...(explicitSeconds === undefined ? {} : { explicitSeconds }),
          ...(resetSeconds === undefined ? {} : { resetSeconds }),
        };
  } catch {
    return undefined;
  }
}

export const RETRY_AFTER_TEXT_RE =
  /\b(?:retry[- ]after\b\s*:?\s*(?:in\b\s*)?|(?:please\s+)?(?:try again|retry) in\s+)([^\r\n;]+)/i;

const RETRY_TEXT_NUMBER_RE = /^(\d+(?:\.\d+)?|Infinity)\s*([a-z]+)?\b/i;
const MS_PER_SECOND = 1000;
const RETRY_TEXT_UNIT_MS = new Map<string, number>(
  (
    [
      ["milliseconds millisecond msecs msec ms", 1],
      ["seconds second secs sec s", MS_PER_SECOND],
      ["minutes minute mins min m", 60 * MS_PER_SECOND],
      ["hours hour hrs hr h", 60 * 60 * MS_PER_SECOND],
      ["days day d", 24 * 60 * 60 * MS_PER_SECOND],
    ] as const
  ).flatMap(([aliases, milliseconds]) =>
    aliases.split(" ").map((alias) => [alias, milliseconds] as const),
  ),
);

export function parseRetryAfterTextSeconds(
  valueText: string,
  nowMs = Date.now(),
): number | undefined {
  const secondsMatch = RETRY_TEXT_NUMBER_RE.exec(valueText);
  if (secondsMatch?.[1]) {
    const value = /^infinity$/i.test(secondsMatch[1]) ? Infinity : Number(secondsMatch[1]);
    if (Number.isNaN(value) || value < 0) {
      return undefined;
    }
    const unitMilliseconds = RETRY_TEXT_UNIT_MS.get(secondsMatch[2]?.toLowerCase() ?? "s");
    if (unitMilliseconds === undefined) {
      return undefined;
    }
    return unitMilliseconds === 1
      ? value / MS_PER_SECOND
      : value * (unitMilliseconds / MS_PER_SECOND);
  }
  const retryAtMs = parseRetryAfterHttpDateMs(valueText, nowMs);
  return retryAtMs === undefined ? undefined : Math.max(0, (retryAtMs - nowMs) / MS_PER_SECOND);
}

export function parseRetryTextFloorSeconds(text: unknown, nowMs: number): number | undefined {
  if (typeof text !== "string" || !text) {
    return undefined;
  }
  let floor: number | undefined;
  for (const match of text.matchAll(new RegExp(RETRY_AFTER_TEXT_RE, "gi"))) {
    floor = maxDefined(floor, parseRetryAfterTextSeconds(match[1]?.trim() ?? "", nowMs));
  }
  return floor;
}

export function hasExplicitRetryText(text: unknown, nowMs = Date.now()): boolean {
  return parseRetryTextFloorSeconds(text, nowMs) !== undefined;
}

const GOOGLE_RETRY_DELAY_VALUE_RE = /^(\d+(?:\.\d{1,9})?)s$/;
const GOOGLE_RETRY_INFO_TYPE = "type.googleapis.com/google.rpc.RetryInfo";

function googleDetailDelaySeconds(detail: unknown, encoded = false): number | undefined {
  const type = ownDataValue(detail, "@type");
  // Serialized SDK errors can omit the RetryInfo annotation.
  if (type !== GOOGLE_RETRY_INFO_TYPE && !(encoded && type === undefined)) {
    return undefined;
  }
  const delay = ownDataValue(detail, "retryDelay");
  const match = typeof delay === "string" ? GOOGLE_RETRY_DELAY_VALUE_RE.exec(delay) : null;
  return match?.[1] ? Number(match[1]) : undefined;
}

// Enter the diagnostic only after selecting a proxy attempt or decoding
// a serialized response. Raw SDK envelopes keep their shallow read path.
const MAX_GOOGLE_DIAGNOSTICS = 64;

function diagnosticRetryDelaySeconds(value: unknown, sdkError?: unknown): number | undefined {
  let floor: number | undefined;
  visitRetryDetails(value, {
    sdkError,
    maxRecords: MAX_GOOGLE_DIAGNOSTICS,
    maxItems: MAX_GOOGLE_ERROR_DETAILS,
    envelope(body) {
      // Each entry in an SDK's serialized response list can state a
      // minimum wait. This does not apply to intervening proxy attempts.
      const responses = Array.isArray(body) ? body.slice(0, MAX_GOOGLE_ERROR_DETAILS) : [body];
      for (const status of responses) {
        floor = maxDefined(
          floor,
          googleStatusFloor(status),
          googleStatusFloor(ownDataValue(status, "error")),
        );
      }
    },
    record(detail, encoded) {
      floor = maxDefined(floor, googleDetailDelaySeconds(detail, encoded));
    },
  });
  return floor;
}

function googleStatusRetryDelaySeconds(status: unknown, sdkError?: unknown): number | undefined {
  if (typeof status === "string") {
    return diagnosticRetryDelaySeconds(status, sdkError);
  }
  const floor = googleStatusFloor(status);
  // Preserve the SDK projection's descriptor budget for ordinary errors.
  if (!status || typeof status !== "object" || !("attempts" in status)) {
    return floor;
  }
  const attempts = ownDataValue(status, "attempts");
  return Array.isArray(attempts)
    ? maxDefined(
        floor,
        diagnosticRetryDelaySeconds(ownDataValue(attempts, String(attempts.length - 1))),
      )
    : floor;
}

// A typed RetryInfo belongs to the responding service. An untyped
// duration on a proxy wrapper cannot override the selected attempt.
function googleStatusFloor(status: unknown): number | undefined {
  const details = ownDataValue(status, "details");
  if (!Array.isArray(details)) {
    return undefined;
  }
  let floor: number | undefined;
  for (let index = 0; index < Math.min(details.length, MAX_GOOGLE_ERROR_DETAILS); index += 1) {
    const detail = ownDataValue(details, String(index));
    floor = maxDefined(floor, googleDetailDelaySeconds(detail));
  }
  return floor;
}

export function parseGoogleRetryDelaySeconds(value: unknown): number | undefined {
  try {
    if (typeof value === "string") {
      return diagnosticRetryDelaySeconds(value);
    }
    const response = ownDataValue(value, "response");
    const candidates = [
      value,
      ownDataValue(value, "error"),
      ownDataValue(value, "message"),
      ownDataValue(value, "errorBody"),
      ownDataValue(value, "body"),
      ownDataValue(response, "body"),
      ownDataValue(response, "data"),
    ];
    return maxDefined(
      ...candidates.flatMap((candidate) => [
        googleStatusRetryDelaySeconds(candidate, value),
        typeof candidate === "string"
          ? undefined
          : googleStatusRetryDelaySeconds(ownDataValue(candidate, "error")),
      ]),
    );
  } catch {
    return undefined;
  }
}

export function resolveProviderErrorRetrySeconds(
  error: unknown,
  nowMs = Date.now(),
): number | undefined {
  return resolveProviderErrorRetryTiming(error, nowMs)?.retryAfterSeconds;
}

export function resolveProviderErrorRetryTiming(
  error: unknown,
  nowMs = Date.now(),
): { retryAfterSeconds?: number; resetSeconds?: number } | undefined {
  try {
    const timing = parseRetryAfterErrorTiming(error, nowMs);
    // HTTP transports validate the response before the error body becomes
    // a short, redacted preview. Keep that minimum separate from local backoff.
    const retryAfterMs = error instanceof Error ? ownDataValue(error, "retryAfterMs") : undefined;
    const explicitSeconds = maxDefined(
      timing?.explicitSeconds,
      typeof retryAfterMs === "number" && retryAfterMs >= 0 ? retryAfterMs / 1000 : undefined,
      parseGoogleRetryDelaySeconds(error),
    );
    if (explicitSeconds !== undefined || timing?.resetSeconds === undefined) {
      return explicitSeconds === undefined ? undefined : { retryAfterSeconds: explicitSeconds };
    }
    const response = ownDataValue(error, "response");
    const textSources = [
      ownDataValue(error, "message"),
      ownDataValue(error, "errorBody"),
      ownDataValue(error, "body"),
      ownDataValue(response, "body"),
      ownDataValue(response, "data"),
      ownDataValue(ownDataValue(error, "error"), "message"),
    ];
    // A raw headline may belong to an earlier attempt. Keep the reset
    // separate until the runner has selected the actual failure.
    const resetSeconds = timing.resetSeconds;
    return textSources.some((source) => hasExplicitRetryText(source, nowMs))
      ? { resetSeconds }
      : { retryAfterSeconds: resetSeconds, resetSeconds };
  } catch {
    return undefined;
  }
}

/**
 * Longest wait an HTTP error response asks for, across retry/rate-limit headers,
 * google.rpc.RetryInfo details, and "retry after"/"try again in" prose in the body.
 */
export function resolveHttpResponseRetryFloorSeconds(params: {
  headers: unknown;
  status?: number;
  bodyText?: string;
  bodyTruncated?: boolean;
  nowMs?: number;
}): number | undefined {
  const nowMs = params.nowMs ?? Date.now();
  const headerTiming = parseRetryAfterHeadersTiming(params.headers, nowMs, params.status);
  const body = readHttpRetryBody(params.bodyText ?? "", params.status, params.bodyTruncated);
  // A clipped error can retain a complete validation message. A quoted
  // example in it must not become an irrevocable transport minimum.
  const proseFloor = (message: unknown) =>
    parseRetryTextFloorSeconds(
      typeof message === "string" &&
        /\b(?:invalid|unsupported|incorrect|validation|received)\b/iu.test(message)
        ? message.replace(/"(?:[^"\\]|\\.)*(?:"|$)/gu, '""')
        : message,
      nowMs,
    );
  // A reset is only the fallback when the response has no explicit
  // instruction. Once forwarded, this value cannot be shortened by the host.
  let floor = headerTiming?.explicitSeconds;
  if (typeof body === "string") {
    return maxDefined(floor, proseFloor(body)) ?? headerTiming?.resetSeconds;
  }
  const responses = Array.isArray(body) ? body.slice(0, MAX_GOOGLE_ERROR_DETAILS) : [body];
  for (const response of responses) {
    const message =
      ownDataValue(ownDataValue(response, "error"), "message") ?? ownDataValue(response, "message");
    floor = maxDefined(floor, parseGoogleRetryDelaySeconds(response), proseFloor(message));
  }
  return floor ?? headerTiming?.resetSeconds;
}

export function parseRetryAfterHttpDateMs(value: string, nowMs = Date.now()): number | undefined {
  return parseHttpDateInstant(value, nowMs)?.timestampMs;
}

export function parseHttpDateInstant(
  value: string,
  nowMs = Date.now(),
): HttpDateInstant | undefined {
  let fields: readonly (string | undefined)[] | undefined = (
    IMF_FIXDATE_RE.exec(value) ?? OBSOLETE_RFC850_DATE_RE.exec(value)
  )?.slice(1);
  if (!fields) {
    const asctimeDate = OBSOLETE_ASCTIME_DATE_RE.exec(value);
    if (!asctimeDate) {
      return undefined;
    }
    const [, weekday, month, day, hours, minutes, seconds, year] = asctimeDate;
    fields = [weekday, day, month, year, hours, minutes, seconds];
  }
  const [weekday, day, month, year, hours, minutes, seconds] = fields;
  const components: HttpDateComponents = {
    weekday: HTTP_DATE_SHORT_WEEKDAY_INDEX.get((weekday ?? "").slice(0, 3)),
    year: Number.parseInt(year ?? "", 10),
    month: HTTP_DATE_MONTH_INDEX.get(month ?? ""),
    day: Number.parseInt(day ?? "", 10),
    hours: Number.parseInt(hours ?? "", 10),
    minutes: Number.parseInt(minutes ?? "", 10),
    seconds: Number.parseInt(seconds ?? "", 10),
  };
  if (year?.length === 2) {
    const now = new Date(nowMs);
    if (Number.isNaN(now.getTime())) {
      return undefined;
    }
    components.year += Math.floor(now.getUTCFullYear() / 100) * 100;
    const candidate = parseHttpDateCalendarMs(components);
    if (candidate === undefined) {
      return undefined;
    }
    const fiftyYearsFromNow = Date.UTC(
      now.getUTCFullYear() + 50,
      now.getUTCMonth(),
      now.getUTCDate(),
      now.getUTCHours(),
      now.getUTCMinutes(),
      now.getUTCSeconds(),
      now.getUTCMilliseconds(),
    );
    if (candidate > fiftyYearsFromNow) {
      components.year -= 100;
    }
  }
  return parseHttpDateComponents(components);
}

function parseHttpDateComponents(components: HttpDateComponents): HttpDateInstant | undefined {
  const timestamp = parseHttpDateCalendarMs(components);
  if (timestamp === undefined) {
    return undefined;
  }
  const leapSecond = components.seconds === 60;
  const weekdayTimestamp = leapSecond ? timestamp - 1_000 : timestamp;
  if (new Date(weekdayTimestamp).getUTCDay() !== components.weekday) {
    return undefined;
  }
  return { timestampMs: timestamp, leapSecond };
}

function parseHttpDateCalendarMs(
  components: Omit<HttpDateComponents, "weekday">,
): number | undefined {
  const { year, month, day, hours, minutes, seconds } = components;
  if (month === undefined || year < 1900 || seconds > 60) {
    return undefined;
  }

  const calendarSecond = Math.min(seconds, 59);
  const timestamp = Date.UTC(year, month, day, hours, minutes, calendarSecond);
  const parsedDate = new Date(timestamp);
  if (
    parsedDate.getUTCFullYear() !== year ||
    parsedDate.getUTCMonth() !== month ||
    parsedDate.getUTCDate() !== day ||
    parsedDate.getUTCHours() !== hours ||
    parsedDate.getUTCMinutes() !== minutes ||
    parsedDate.getUTCSeconds() !== calendarSecond
  ) {
    return undefined;
  }
  return seconds === 60 ? timestamp + 1_000 : timestamp;
}
