import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  selectedTimingRecord,
  timingDetails,
  withoutRejectedInput,
} from "../utils/provider-failure.js";
import {
  createProviderAttemptSelector,
  lastProviderAttempt,
  ownDataValue,
} from "./provider-attempt.js";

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
    const status = httpTimingStatus(error);
    const response = ownDataValue(error, "response");
    const responseStatus = httpDiagnosticTimingStatus(response);
    const direct = parseRetryAfterHeadersTiming(ownDataValue(error, "headers"), nowMs, status);
    // A nested response for a different HTTP status cannot extend the active wait.
    const responseTiming = httpTimingStatusesConflict(status, responseStatus)
      ? undefined
      : parseRetryAfterHeadersTiming(
          ownDataValue(response, "headers"),
          nowMs,
          responseStatus ?? status,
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

function parseRetryTextFloorSeconds(text: unknown, nowMs: number): number | undefined {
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

const GOOGLE_RETRY_DELAY_TEXT_RE = /"retryDelay"\s*:\s*"(\d+(?:\.\d{1,9})?)s"/g;
const GOOGLE_RETRY_DELAY_VALUE_RE = /^(\d+(?:\.\d{1,9})?)s$/;
const GOOGLE_RETRY_INFO_TYPE = "type.googleapis.com/google.rpc.RetryInfo";
const MAX_GOOGLE_ERROR_DETAILS = 16;

function googleRetryDelayTextSeconds(text: string): number | undefined {
  let floor: number | undefined;
  for (const match of text.matchAll(GOOGLE_RETRY_DELAY_TEXT_RE)) {
    floor = maxDefined(floor, Number(match[1]));
  }
  return floor;
}

function retryInfoSeconds(detail: unknown): number | undefined {
  if (ownDataValue(detail, "@type") !== GOOGLE_RETRY_INFO_TYPE) {
    return undefined;
  }
  const delay = ownDataValue(detail, "retryDelay");
  const match = typeof delay === "string" ? GOOGLE_RETRY_DELAY_VALUE_RE.exec(delay) : null;
  return match?.[1] ? Number(match[1]) : undefined;
}

function googleStatusRetryDelaySeconds(status: unknown): number | undefined {
  if (typeof status === "string") {
    return googleRetryDelayTextSeconds(status);
  }
  const details = ownDataValue(status, "details");
  if (!Array.isArray(details)) {
    return undefined;
  }
  let floor: number | undefined;
  for (let index = 0; index < Math.min(details.length, MAX_GOOGLE_ERROR_DETAILS); index += 1) {
    floor = maxDefined(floor, retryInfoSeconds(ownDataValue(details, String(index))));
  }
  return floor;
}

export function nestedRetryInfoSeconds(snapshot: unknown): number | undefined {
  const { select } = createProviderAttemptSelector();
  const seen = new Set<object>();
  let floor: number | undefined;
  function visit(value: unknown, parentKey?: string) {
    if (!value || typeof value !== "object" || seen.has(value) || seen.size >= 64) {
      return;
    }
    seen.add(value);
    if (Array.isArray(value)) {
      for (const key of Object.keys(value)) {
        if (/^(?:0|[1-9]\d*)$/u.test(key)) {
          visit(ownDataValue(value, key));
        }
      }
      return;
    }
    floor = maxDefined(floor, retryInfoSeconds(value));
    const attempt = select(value, parentKey);
    if (attempt) {
      visit(attempt);
    }
    for (const child of ["error", "body", "errorBody", "detail", "details"]) {
      const field = ownDataValue(value, child);
      if (typeof field === "string") {
        visit(timingDetails(field));
      } else {
        visit(field, child);
      }
    }
  }
  visit(snapshot);
  return floor;
}

type FilterRetryText = (text: string) => string;

export function selectProviderErrorBody(error: unknown) {
  const response = ownDataValue(error, "response");
  const present = (value: unknown) =>
    typeof value === "string" && !value.trim() ? undefined : value;
  const direct = present(ownDataValue(error, "errorBody")) ?? present(ownDataValue(error, "body"));
  if (direct != null) {
    return { body: direct, fromResponse: false };
  }
  return {
    body: present(ownDataValue(response, "body")) ?? present(ownDataValue(response, "data")),
    fromResponse: true,
  };
}

export function parseGoogleRetryDelaySeconds(
  value: unknown,
  filterText?: FilterRetryText,
  excludePrimaryBody = false,
): number | undefined {
  try {
    const delay = (candidate: unknown) =>
      googleStatusRetryDelaySeconds(
        filterText && typeof candidate === "string" && candidate.includes('"retryDelay"')
          ? filterText(candidate)
          : candidate,
      );
    if (typeof value === "string") {
      return delay(value);
    }
    const body = excludePrimaryBody
      ? undefined
      : (selectProviderErrorBody(value).body ?? ownDataValue(value, "error"));
    return maxDefined(
      delay(value),
      delay(ownDataValue(value, "message")),
      delay(body),
      delay(ownDataValue(body, "error")),
    );
  } catch {
    return undefined;
  }
}

export function resolveProviderErrorRetrySeconds(
  error: unknown,
  nowMs = Date.now(),
  filterText?: FilterRetryText,
  diagnosticSnapshot?: unknown,
  excludePrimaryBody = false,
): number | undefined {
  try {
    const timing = parseRetryAfterErrorTiming(error, nowMs);
    const explicitSeconds = maxDefined(
      timing?.explicitSeconds,
      parseGoogleRetryDelaySeconds(error, filterText, excludePrimaryBody),
      nestedRetryInfoSeconds(diagnosticSnapshot),
    );
    if (explicitSeconds !== undefined || timing?.resetSeconds === undefined) {
      return explicitSeconds;
    }
    const textSources = [
      ownDataValue(error, "message"),
      excludePrimaryBody ? undefined : selectProviderErrorBody(error).body,
      ownDataValue(ownDataValue(error, "error"), "message"),
    ];
    return textSources.some((source) =>
      hasExplicitRetryText(
        filterText && typeof source === "string" ? filterText(source) : source,
        nowMs,
      ),
    )
      ? undefined
      : timing.resetSeconds;
  } catch {
    return undefined;
  }
}

type HttpRetryInput = {
  headers: unknown;
  status?: number;
  bodyText?: string;
  nowMs?: number;
};

/** The shipped floor helper reads the response headline and its direct timing details. */
export function resolveHttpResponseRetryFloorSeconds(params: HttpRetryInput): number | undefined {
  const nowMs = params.nowMs ?? Date.now();
  const headerTiming = parseRetryAfterHeadersTiming(params.headers, nowMs, params.status);
  const body = params.bodyText ? safeParseJson(params.bodyText) : undefined;
  const response = ownDataValue(body, "response");
  const message =
    ownDataValue(ownDataValue(body, "error"), "message") ?? ownDataValue(body, "message");
  const candidates = [
    body ?? params.bodyText,
    ownDataValue(body, "error"),
    ownDataValue(body, "message"),
    ownDataValue(body, "errorBody"),
    ownDataValue(body, "body"),
    ownDataValue(response, "body"),
    ownDataValue(response, "data"),
  ];
  return maxDefined(
    headerTiming?.explicitSeconds ?? headerTiming?.resetSeconds,
    ...candidates.flatMap((candidate) => [
      googleStatusRetryDelaySeconds(candidate),
      googleStatusRetryDelaySeconds(ownDataValue(candidate, "error")),
    ]),
    parseRetryTextFloorSeconds(typeof message === "string" ? message : params.bodyText, nowMs),
  );
}

const HTTP_DIAGNOSTIC_FIELDS = [
  "error",
  "body",
  "errorBody",
  "detail",
  "message",
  "error_description",
] as const;

const HTTP_RESPONSE_CARRIERS = ["error", "body", "data"] as const;
const MAX_HTTP_DIAGNOSTIC_DEPTH = 16;
const GOOGLE_DIAGNOSTIC_DETAIL_FIELDS = new Set([
  "reason",
  "domain",
  "metadata",
  "message",
  "@type",
]);

type HttpResponseClassification = {
  parameterRejected: boolean;
  attemptLabels?: { code?: string; type?: string };
  selectedHeadline?: true;
  selectedMessage?: string;
};

function hasHttpDiagnosticLabels(record: Record<string, unknown> | undefined): boolean {
  return Boolean(normalizeOptionalString(record?.code) ?? normalizeOptionalString(record?.type));
}

function selectHttpMessage(
  record: Record<string, unknown>,
  active: Record<string, unknown> | undefined,
  transportStatus: number | undefined,
): void {
  if (!active) {
    return;
  }
  const hasProse = (value: unknown) =>
    normalizeOptionalString(value) !== undefined || asOptionalRecord(value) !== undefined;
  const hasMessage = hasProse(active.message);
  const namedError = hasHttpDiagnosticLabels(active);
  for (const field of ["message", "error_description"] as const) {
    if (hasMessage || hasProse(active[field]) || (namedError && asOptionalRecord(record[field]))) {
      // Only explicit RetryInfo survives a newer headline. An unlabeled preview
      // object cannot attach its separate detail list to the active error.
      const previous = record[field];
      const status = normalizeOptionalString(ownDataValue(previous, "status"));
      const activeStatus = normalizeOptionalString(active.status);
      const previousHttpStatus = httpTimingStatus(previous);
      const activeHttpStatus = transportStatus ?? httpTimingStatus(active);
      const matchesStatus =
        previousHttpStatus !== undefined
          ? activeHttpStatus === undefined || previousHttpStatus === activeHttpStatus
          : status && (!activeStatus || status === activeStatus);
      const statusDetails = matchesStatus
        ? retainedHttpDetails(ownDataValue(previous, "details"))
        : [];
      const candidates = Array.isArray(previous) ? previous : [previous, ...statusDetails];
      const retryInfo = candidates.filter(
        (entry) => ownDataValue(entry, "@type") === GOOGLE_RETRY_INFO_TYPE,
      );
      if (retryInfo.length) {
        record[field] = retryInfo;
      } else {
        delete record[field];
      }
    }
  }
}

function retainedHttpDetails(value: unknown): unknown[] {
  return Array.isArray(value)
    ? value.slice(0, MAX_GOOGLE_ERROR_DETAILS)
    : value === undefined
      ? []
      : [value];
}

function normalizeHttpDetails(
  value: unknown,
  remaining: number,
  transportStatus: number | undefined,
  checkResponseStatus = false,
): unknown {
  if (remaining <= 0) {
    return undefined;
  }
  const details = Array.isArray(value) ? value : timingDetails(value);
  const normalize = (entry: unknown) => {
    const decoded = timingDetails(entry);
    if (checkResponseStatus && Array.isArray(decoded)) {
      return normalizeHttpDetails(decoded, remaining - 1, transportStatus, checkResponseStatus);
    }
    const record = asOptionalRecord(decoded);
    return record
      ? normalizeHttpRetryRecord(record, remaining, transportStatus, checkResponseStatus)
      : entry;
  };
  if (!Array.isArray(details)) {
    return normalize(details);
  }
  const entries = details.map(timingDetails);
  const hasType = (entry: unknown) => typeof ownDataValue(entry, "@type") === "string";
  const isNamedDetail = (entry: unknown) => {
    const detail = asOptionalRecord(entry);
    return (
      typeof detail?.reason === "string" &&
      Object.keys(detail).every((key) => GOOGLE_DIAGNOSTIC_DETAIL_FIELDS.has(key))
    );
  };
  const isProviderList = entries.some((entry) => hasType(entry) || isNamedDetail(entry));
  const unambiguous =
    entries.length === 1 ||
    entries.every((entry) => {
      const description = asOptionalRecord(entry);
      return (
        typeof entry === "string" ||
        hasType(entry) ||
        isNamedDetail(entry) ||
        (isProviderList &&
          description &&
          Object.keys(description).length === 1 &&
          typeof description.message === "string")
      );
    });
  const selected = unambiguous
    ? entries
    : entries.filter(
        (entry) => ownDataValue(entry, "@type") === GOOGLE_RETRY_INFO_TYPE || isNamedDetail(entry),
      );
  return selected.map(normalize);
}

function numericHttpTimingStatus(raw: unknown): number | undefined {
  const status = typeof raw === "string" && /^[1-5]\d{2}$/u.test(raw.trim()) ? Number(raw) : raw;
  return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : undefined;
}

export function httpTimingStatus(record: unknown): number | undefined {
  return numericHttpTimingStatus(
    ownDataValue(record, "status") ?? ownDataValue(record, "statusCode"),
  );
}

export function httpTimingStatusesConflict(
  active: number | undefined,
  declared: number | undefined,
): boolean {
  return active !== undefined && declared !== undefined && active !== declared;
}

export function httpDiagnosticTimingStatus(
  record: unknown,
  includeNumericStatus = true,
): number | undefined {
  const status = ownDataValue(record, "status");
  // AIP-193 represents these Google REST errors as a numeric HTTP code
  // paired with its canonical RPC status.
  if (status === "RESOURCE_EXHAUSTED" || status === "UNAVAILABLE") {
    if (ownDataValue(record, "statusCode") !== undefined) {
      return undefined;
    }
    const code = status === "RESOURCE_EXHAUSTED" ? 429 : 503;
    return ownDataValue(record, "code") === code ? code : undefined;
  }
  return includeNumericStatus
    ? numericHttpTimingStatus(status ?? ownDataValue(record, "statusCode"))
    : undefined;
}

function normalizeHttpRetryRecord(
  value: unknown,
  remaining: number,
  transportStatus: number | undefined,
  checkResponseStatus = false,
): Record<string, unknown> | undefined {
  const record = asOptionalRecord(timingDetails(value));
  if (
    !record ||
    remaining <= 0 ||
    httpTimingStatusesConflict(
      transportStatus,
      httpDiagnosticTimingStatus(record, checkResponseStatus),
    )
  ) {
    return undefined;
  }
  const normalized = { ...record };
  for (const key of HTTP_DIAGNOSTIC_FIELDS) {
    const field = timingDetails(record[key]);
    if (Array.isArray(field)) {
      normalized[key] = normalizeHttpDetails(
        field,
        remaining - 1,
        transportStatus,
        checkResponseStatus,
      );
    } else if (asOptionalRecord(field)) {
      normalized[key] = normalizeHttpRetryRecord(
        field,
        remaining - 1,
        transportStatus,
        checkResponseStatus,
      );
    }
  }
  selectHttpMessage(normalized, asOptionalRecord(normalized.error), transportStatus);
  if (record.details !== undefined) {
    normalized.details = normalizeHttpDetails(
      record.details,
      remaining - 1,
      transportStatus,
      checkResponseStatus,
    );
  }
  const response = asOptionalRecord(timingDetails(record.response));
  const responseStatus = httpTimingStatus(response);
  if (httpTimingStatusesConflict(transportStatus, responseStatus)) {
    delete normalized.response;
  } else if (response) {
    const carrierStatus = transportStatus ?? responseStatus;
    const retain = (carrier: unknown) => {
      const decoded = timingDetails(carrier);
      if (typeof decoded === "string") {
        return decoded;
      }
      return Array.isArray(decoded)
        ? normalizeHttpDetails(decoded, remaining - 1, carrierStatus, true)
        : normalizeHttpRetryRecord(decoded, remaining - 1, carrierStatus, true);
    };
    normalized.response = Object.fromEntries(
      HTTP_RESPONSE_CARRIERS.map((key) => [key, retain(response[key])]),
    );
  }
  if (Array.isArray(record.attempts)) {
    const selected = lastProviderAttempt(record.attempts);
    const attemptStatus = httpDiagnosticTimingStatus(selected);
    const selectedStatus = attemptStatus ?? transportStatus;
    // The recorded attempt can establish a new status for its own details.
    const attempt = normalizeHttpRetryRecord(
      selected,
      remaining - 1,
      selectedStatus,
      checkResponseStatus && attemptStatus !== undefined,
    );
    if (attempt) {
      const details = asOptionalRecord(timingDetails(attempt.details));
      selectHttpMessage(attempt, asOptionalRecord(details?.error), selectedStatus);
    }
    normalized.attempts = attempt ? [attempt] : [];
  }
  return normalized;
}

export function resolveHttpResponseRetryAdvice(params: HttpRetryInput) {
  const nowMs = params.nowMs ?? Date.now();
  const headerTiming = parseRetryAfterHeadersTiming(params.headers, nowMs, params.status);
  const rawBody = params.bodyText ?? "";
  const decoded = timingDetails(safeParseJson(rawBody) ?? rawBody);
  const body = normalizeHttpRetryRecord(decoded, MAX_HTTP_DIAGNOSTIC_DEPTH, params.status);
  const records: Record<string, unknown>[] = [];
  const supersededHeadlines = new Set<Record<string, unknown>>();
  const filteredText = (record: Record<string, unknown>, field: unknown) =>
    typeof field === "string"
      ? withoutRejectedInput(field, {
          timing: true,
          param: typeof record.param === "string" ? record.param : undefined,
        })
      : undefined;
  const messageDelay = (record: Record<string, unknown>, field: unknown) => {
    const text = filteredText(record, field);
    return text === undefined
      ? undefined
      : maxDefined(parseRetryTextFloorSeconds(text, nowMs), googleRetryDelayTextSeconds(text));
  };
  const headlineRecords = (attempt: Record<string, unknown>, payload?: Record<string, unknown>) => [
    asOptionalRecord(payload?.error),
    payload,
    asOptionalRecord(attempt.error),
    attempt,
  ];
  const carriers = (record?: Record<string, unknown>) => {
    const response = asOptionalRecord(record?.response);
    return HTTP_RESPONSE_CARRIERS.map((key) => response?.[key]);
  };
  function suppressHeadline(record: Record<string, unknown> | undefined) {
    if (!record) {
      return;
    }
    supersededHeadlines.add(record);
    const error = asOptionalRecord(record.error);
    if (error) {
      supersededHeadlines.add(error);
    }
  }
  function collect(value: unknown, depth: number): HttpResponseClassification | undefined {
    const envelope = asOptionalRecord(value);
    if (!envelope || depth > 4) {
      return undefined;
    }
    const { payload, selectedAttempt, selectedPath } = selectedTimingRecord(envelope);
    const payloadError = asOptionalRecord(payload.error);
    const attemptError = asOptionalRecord(selectedAttempt?.error);
    for (const entry of [envelope, ...selectedPath]) {
      records.push(entry);
      const error = asOptionalRecord(entry.error);
      if (error && entry !== payload) {
        records.push(error);
      }
    }
    const hasPayloadLabels = hasHttpDiagnosticLabels(payloadError);
    const nested = [payload, selectedAttempt].flatMap((record) =>
      [
        ...HTTP_DIAGNOSTIC_FIELDS.map((key) => record?.[key]),
        ...retainedHttpDetails(record?.details).map(timingDetails),
        ...carriers(record),
      ].map((entry) => collect(entry, depth + 1)),
    );
    const selectedNested = nested.find((entry) => entry?.attemptLabels !== undefined);
    const nearestTimed = selectedPath.findLastIndex(
      (entry, index) =>
        index % 2 === 0 &&
        headlineRecords(entry, selectedPath[index + 1]).some(
          (owner) =>
            owner &&
            (messageDelay(owner, owner.message) !== undefined ||
              messageDelay(owner, owner.error_description) !== undefined),
        ),
    );
    const nestedSelectedHeadline = selectedNested?.selectedHeadline;
    const selectedHeadline = nestedSelectedHeadline || nearestTimed >= 0;
    if (selectedHeadline) {
      const wrappers = nestedSelectedHeadline ? selectedPath : selectedPath.slice(0, nearestTimed);
      for (const entry of [envelope, ...wrappers]) {
        suppressHeadline(entry);
        for (const carrier of [...carriers(entry), ...carriers(asOptionalRecord(entry.error))]) {
          suppressHeadline(asOptionalRecord(carrier));
        }
      }
    }
    if (selectedNested) {
      return { ...selectedNested, ...(selectedHeadline && { selectedHeadline: true }) };
    }
    const labels = [
      payloadError,
      payload,
      hasPayloadLabels ? undefined : attemptError,
      selectedAttempt,
    ];
    const coded = labels.find((record) => normalizeOptionalString(record?.code) !== undefined);
    const labeled = coded ?? labels.find(hasHttpDiagnosticLabels);
    const explicitRejection =
      normalizeLowercaseStringOrEmpty(labeled?.code) === "unknown_parameter" ||
      (normalizeLowercaseStringOrEmpty(labeled?.type) === "invalid_request_error" &&
        labels.some((entry) => normalizeOptionalString(entry?.param)));
    const active =
      coded ??
      (explicitRejection
        ? labeled
        : labels.find(
            (record) =>
              record &&
              (record === labeled || normalizeOptionalString(record.status) !== undefined),
          ));
    const code = normalizeOptionalString(active?.code) ?? normalizeOptionalString(active?.status);
    const type = normalizeOptionalString(active?.type);
    const parameterRejected =
      explicitRejection ||
      normalizeLowercaseStringOrEmpty(code) === "unknown_parameter" ||
      nested.some((entry) => entry?.parameterRejected);
    const selectedMessage = selectedAttempt
      ? headlineRecords(selectedAttempt, payload)
          .filter((record) => record !== undefined)
          .map((record) => filteredText(record, record.message ?? record.error_description))
          .find((message) => message !== undefined)
      : undefined;
    return {
      parameterRejected,
      selectedMessage,
      ...(selectedAttempt && { attemptLabels: { code, type } }),
      ...(selectedHeadline && { selectedHeadline: true as const }),
    };
  }
  const classification = collect(body, 0);
  const recordDelay = (record: Record<string, unknown>, descend = false): number | undefined => {
    const delays = HTTP_DIAGNOSTIC_FIELDS.map((key) => {
      if (supersededHeadlines.has(record) && (key === "message" || key === "error_description")) {
        return undefined;
      }
      const field = record[key];
      const child = descend ? asOptionalRecord(field) : undefined;
      return child ? recordDelay(child, true) : messageDelay(record, field);
    });
    if (!supersededHeadlines.has(record)) {
      for (const value of carriers(record)) {
        delays.push(messageDelay(record, value));
      }
    }
    for (const value of retainedHttpDetails(record.details)) {
      const decodedDetail = timingDetails(value);
      const detail = asOptionalRecord(decodedDetail);
      delays.push(detail ? recordDelay(detail, true) : messageDelay(record, decodedDetail));
    }
    if (descend) {
      const attempt = asOptionalRecord(lastProviderAttempt(record.attempts));
      if (attempt) {
        delays.push(recordDelay(attempt, true));
      }
    }
    return maxDefined(...delays);
  };
  const filter = (text: string) => withoutRejectedInput(text, { timing: true });
  // A structured body rejected by status must not re-enter as raw text.
  const fallback = typeof decoded === "string";
  const floorSeconds = maxDefined(
    headerTiming?.explicitSeconds ?? headerTiming?.resetSeconds,
    nestedRetryInfoSeconds(
      records.flatMap((record) => [
        record,
        ...carriers(record),
        ...(Array.isArray(record.message) ? [record.message] : []),
        ...(Array.isArray(record.error_description) ? [record.error_description] : []),
      ]),
    ),
    ...records.map((record) => recordDelay(record)),
    fallback ? parseRetryTextFloorSeconds(filter(params.bodyText ?? ""), nowMs) : undefined,
    fallback ? parseGoogleRetryDelaySeconds(body ?? params.bodyText, filter) : undefined,
  );
  return {
    floorSeconds,
    parameterRejected: classification?.parameterRejected ?? false,
    attemptLabels: classification?.attemptLabels,
    selectedMessage: classification?.selectedMessage,
  };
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
