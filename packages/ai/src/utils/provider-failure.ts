import { extractBalancedJsonPrefix } from "@openclaw/normalization-core";
import { safeParseJson, safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord, readStringField } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { ProviderErrorProjection } from "./provider-error.js";

const ERROR_PAYLOAD_PREFIX_RE =
  /^(?:error|(?:[a-z][\w-]*\s+)?api\s*error|apierror|openai\s*error|anthropic\s*error|gateway\s*error|codex\s*error)(?:\s+\d{3})?[:\s-]+/i;
const HTTP_STATUS_DELIMITER_RE = /(?:\s*:\s*|\s+)/;
const HTTP_STATUS_PREFIX_RE = new RegExp(
  `^(?:http\\s*)?(\\d{3})${HTTP_STATUS_DELIMITER_RE.source}(.+)$`,
  "i",
);
const HTTP_STATUS_CODE_PREFIX_RE = new RegExp(
  `^(?:http\\s*)?(\\d{3})(?:${HTTP_STATUS_DELIMITER_RE.source}([\\s\\S]+))?$`,
  "i",
);
const PROVIDER_WRAPPED_HTTP_STATUS_RE =
  /^(?:[a-z][\w-]*(?:\s+[a-z][\w-]*){0,3}\s+)?api\s*error\s*\((\d{3})\)(?:\s*:\s*([\s\S]*))?$/i;
const LABELED_HTTP_STATUS_RE =
  /^(?:status code|unexpected status|http status)\s*[:=]?\s*(\d{3})\b(?:\s*[:,]?\s*(?:message\s*:\s*)?([\s\S]*))?$/i;
const ERROR_STATUS_ENVELOPE_RE = /^error\s*[:,]\s*/i;
// A proxy message can start with a token count. A bare number needs
// a status delimiter, a response body or HTTP failure text.
const HTTP_FAILURE_TEXT =
  /upstream|unauthorized|forbidden|not found|too many requests|rate limit(?:ed)?|internal server error|bad gateway|service unavailable|gateway timeout/i;
const ATTEMPT_STATUS_LINE_RE = new RegExp(
  "^\\d{3}\\s+(?:[:{[]|(?:" + HTTP_FAILURE_TEXT.source + ")\\b)",
  "i",
);
// HTTP reason phrases can precede JSON or a framed event. A validation
// label before a submitted value must not turn that value into retry advice.
const RETRY_REASON_PREFIX_RE = new RegExp(
  "^(?:" +
    HTTP_FAILURE_TEXT.source +
    "|status code \\([^()\\r\\n]+\\)|bad request|request timeout|resource_exhausted|unprocessable (?:entity|content)):?\\s*(?=[{[]|(?:event|data|id|retry)?:)",
  "i",
);
export type ErrorPayload = Record<string, unknown>;

export function isErrorPayloadObject(payload: unknown): payload is ErrorPayload {
  const record = asOptionalRecord(payload);
  if (!record) {
    return false;
  }
  if (record.type === "error" || typeof record.error === "string") {
    return true;
  }
  if (typeof record.request_id === "string" || typeof record.requestId === "string") {
    return true;
  }
  const error = asOptionalRecord(record.error);
  return [error?.message, error?.type, error?.code].some((value) => typeof value === "string");
}

export function readDiagnostic(raw?: string) {
  const value = raw?.trim();
  if (!value?.endsWith("}")) {
    return undefined;
  }
  return safeParseJsonRecord(
    value.startsWith("{") ? value : value.replace(ERROR_PAYLOAD_PREFIX_RE, ""),
  );
}

export function parseApiErrorPayload(raw?: string): ErrorPayload | null {
  const payload = readDiagnostic(raw);
  return isErrorPayloadObject(payload) ? payload : null;
}

function extractHttpStatusMatch(
  match: RegExpMatchArray | null,
): { code: number; rest: string } | null {
  if (!match) {
    return null;
  }
  const code = Number(match[1]);
  if (!Number.isInteger(code) || code < 100 || code > 599) {
    return null;
  }
  return { code, rest: (match[2] ?? "").trim() };
}

export function extractSingleLineHttpStatus(raw: string) {
  return extractHttpStatusMatch(raw.match(HTTP_STATUS_PREFIX_RE));
}

export function extractLeadingHttpStatus(raw: string): { code: number; rest: string } | null {
  return extractHttpStatusMatch(raw.match(HTTP_STATUS_CODE_PREFIX_RE));
}

export function extractProviderWrappedHttpStatus(
  raw: string,
): { code: number; rest: string } | null {
  return extractHttpStatusMatch(raw.match(PROVIDER_WRAPPED_HTTP_STATUS_RE));
}

export function extractErrorHttpStatus(
  raw: string,
  purpose: ErrorDetailPurpose = "display",
): { code: number; rest: string } | null {
  const candidate = raw.trim().replace(ERROR_STATUS_ENVELOPE_RE, "");
  const outer =
    extractLeadingHttpStatus(candidate) ??
    extractProviderWrappedHttpStatus(candidate) ??
    extractHttpStatusMatch(candidate.match(LABELED_HTTP_STATUS_RE));
  if (purpose !== "rejection" || !outer) {
    return outer;
  }
  const inner = extractErrorHttpStatus(outer.rest);
  return inner && isErrorStatus(inner.code)
    ? { code: isNonValidationStatus(outer.code) ? outer.code : inner.code, rest: inner.rest }
    : outer;
}

// The transport appends timing after a complete body. Leave the original
// diagnostic intact for retry scheduling and parse just the JSON here.
export function stripRetryTiming(candidate: string): string {
  return candidate.replace(/; Retry-After: (?:\d+(?:\.\d+)?(?:e[+-]?\d+)?|Infinity) seconds$/i, "");
}

export function ownDataValue(value: unknown, key: string): unknown {
  return value && typeof value === "object"
    ? Object.getOwnPropertyDescriptor(value, key)?.value
    : undefined;
}

// Both the display projection and retry timing need the SDK's response
// body. Timing also runs on thrown errors, so never invoke their getters.
export function providerErrorParts(error: unknown) {
  const response = asOptionalRecord(ownDataValue(error, "response"));
  const nestedError =
    asOptionalRecord(ownDataValue(error, "error")) ??
    asOptionalRecord(ownDataValue(response, "error")) ??
    asOptionalRecord(ownDataValue(ownDataValue(error, "payload"), "error"));
  const bodyValue =
    ownDataValue(error, "errorBody") ??
    ownDataValue(error, "body") ??
    ownDataValue(response, "body") ??
    ownDataValue(response, "data") ??
    nestedError;
  return { response, nestedError, bodyValue };
}

// An SDK can report a status outside the response and put the only
// explicit wait inside it. An attempt list owns its own selection.
export function detachedRetryMessage(source: unknown) {
  let value: unknown = typeof source === "string" ? source : providerErrorParts(source).bodyValue;
  // A message can itself contain an HTTP error. Decode each envelope before
  // reading prose so a quoted request or trace cannot displace a quota reset.
  for (;;) {
    if (typeof value === "string") {
      if (!/(?:^\s*[{[]|[{[]\s*["{[])/u.test(value)) {
        return value;
      }
      value = readRetryDiagnostic(stripRetryTiming(value.trim()));
    }
    const nested = ownDataValue(value, "error");
    if (Array.isArray(ownDataValue(nested, "attempts") ?? ownDataValue(value, "attempts"))) {
      return undefined;
    }
    value = ownDataValue(nested, "message") ?? ownDataValue(value, "message");
    if (typeof value !== "string") {
      return undefined;
    }
  }
}

// Extraction and rejection filtering must traverse the same diagnostic fields.
export const FAILOVER_DETAIL_KEYS: readonly string[] = [
  "message",
  "param",
  "code",
  "type",
  "error",
  "detail",
  "body",
];
const ATTEMPT_DETAIL_KEYS = [
  "details",
  ...FAILOVER_DETAIL_KEYS,
  "errorBody",
  "response",
].toReversed();
const RESPONSE_DETAIL_KEYS = ["data", "body"];

// Only an HTTP response gives "data" a diagnostic meaning. Arbitrary
// request metadata must never contribute a quota or delay.
export function retryDetailKeys(response: boolean) {
  return response ? RESPONSE_DETAIL_KEYS : ATTEMPT_DETAIL_KEYS;
}

const ERROR_EVENT_PREFIX = /^(?:event:|data:|id:|retry:|:)/;

// A provider can put a reason phrase or RPC status before its JSON.
// Quota text and retry delays must agree about where that response begins.
function diagnosticBody(text: string, httpStatus: number | undefined) {
  const response = text.replace(
    /^(?:[a-z][\w-]*[ \t]+){0,4}api[ \t]+error[ \t]+http[ \t]+[45]\d{2}:\s*/i,
    "",
  );
  // Strip the HTTP envelope before its reason phrase. A phrase alone
  // cannot turn arbitrary provider prose into a retry event.
  const failure = response !== text || (httpStatus !== undefined && httpStatus >= 400);
  const message =
    failure || httpStatus !== undefined ? response.replace(RETRY_REASON_PREFIX_RE, "") : response;
  const body = message.replace(/^got status: [a-z][a-z0-9_]*\. (?=\{)/i, "");
  if (!failure || !ERROR_EVENT_PREFIX.test(body)) {
    return body;
  }
  // Interactions can include keepalives around a single SSE error.
  // Skip metadata but never combine data from separate events.
  const data: string[] = [];
  let closed = false;
  for (const line of body.split(/\r\n|\r|\n/)) {
    if (!line) {
      closed ||= data.length > 0;
    } else if (line.startsWith("data:")) {
      if (closed) {
        return "";
      }
      data.push(line.slice(5));
    } else if (!/^(?:id:|retry:|:|event:[ \t]*error[ \t]*$)/.test(line)) {
      return "";
    }
  }
  return data.join("\n").trim();
}

export const MAX_GOOGLE_ERROR_DETAILS = 16;

// Each response has its own bounded list of details. Only the last
// response may be incomplete, and only complete details carry a wait.
function readClippedRecords(text: string, responses: boolean) {
  const records: ErrorPayload[] = [];
  let rest = text.slice(1).trimStart();
  while (records.length < MAX_GOOGLE_ERROR_DETAILS && rest.startsWith("{")) {
    const fragment = extractBalancedJsonPrefix(rest);
    if (!fragment) {
      if (responses) {
        records.push(readClippedStatus(rest, true));
      }
      break;
    }
    const record = safeParseJsonRecord(fragment.json);
    if (!record) {
      break;
    }
    records.push(record);
    rest = rest.slice(fragment.endIndex + 1).trimStart();
    if (!rest.startsWith(",")) {
      break;
    }
    rest = rest.slice(1).trimStart();
  }
  return records;
}

// Skip complete siblings as JSON values. Never descend into a request,
// trace or attempt, or close a partial string on the provider's behalf.
function readClippedStatus(text: string, envelope: boolean): ErrorPayload {
  const result: ErrorPayload = {};
  let rest = text.slice(1).trimStart();
  for (;;) {
    const key = /^("(?:[^"\\]|\\.)*")\s*:\s*/.exec(rest);
    if (!key) {
      break;
    }
    const name = safeParseJson(key[1] ?? "");
    if (typeof name !== "string") {
      break;
    }
    rest = rest.slice(key[0].length);
    // A clipped proxy history cannot establish which attempt is current.
    // Its headline must not become a mandatory delay on the SDK error.
    if (name === "attempts" && rest.startsWith("[")) {
      return {};
    }
    const raw = /^[{[]/.test(rest)
      ? extractBalancedJsonPrefix(rest)?.json
      : /^(?:"(?:[^"\\]|\\.)*"|[^"{}[\],\s]+)/.exec(rest)?.[0];
    if (!raw) {
      if (name === "details" && rest.startsWith("[")) {
        result.details = readClippedRecords(rest, false);
      } else if (envelope && name === "error" && rest.startsWith("{")) {
        result.error = readClippedStatus(rest, false);
      }
      break;
    }
    const value = safeParseJson(raw);
    if (value === undefined) {
      break;
    }
    if (name === "error" && Array.isArray(ownDataValue(value, "attempts"))) {
      return {};
    }
    if (name === "message" || name === "details" || (envelope && name === "error")) {
      result[name] = value;
    }
    rest = rest.slice(raw.length).trimStart();
    if (!rest.startsWith(",")) {
      break;
    }
    rest = rest.slice(1).trimStart();
  }
  return result;
}

export function readHttpRetryBody(text: string, status?: number, truncated?: boolean): unknown {
  const input = text.trim();
  const prefix = extractErrorHttpStatus(input, "rejection");
  if (prefix && !isErrorStatus(prefix.code)) {
    // Under a real HTTP error a bare number can be a quota count. Only
    // an unambiguous success envelope should suppress that response.
    if (
      !isErrorStatus(status) ||
      !/^\d{3}\s/u.test(input) ||
      ATTEMPT_STATUS_LINE_RE.test(input) ||
      /^ok\b/i.test(prefix.rest) ||
      ERROR_EVENT_PREFIX.test(prefix.rest)
    ) {
      return undefined;
    }
  }
  const body = diagnosticBody(prefix?.rest ?? input, prefix?.code ?? status);
  // A leading [requests] label can introduce retry prose. Quoted
  // elements and structured diagnostics still require the JSON reader.
  if (!/^[{[]/.test(body) || /^\[[\p{L}\p{N}_.:/ -]+\](?=[:\s])/u.test(body)) {
    return ERROR_EVENT_PREFIX.test(body) || /[{[]\s*["{[]/u.test(body) ? undefined : body;
  }
  const parsed = safeParseJson(body);
  if (parsed !== undefined || !truncated || !isErrorStatus(status)) {
    return parsed;
  }
  return body.startsWith("[") ? readClippedRecords(body, true) : readClippedStatus(body, true);
}

// SDKs can serialize an array of errors. Only retry diagnostics use the
// entire list. Field selection still requires a single response object.
function readRetryDiagnostic(text: string, sdkError?: unknown) {
  const status = extractErrorHttpStatus(text, "rejection");
  let code = status?.code;
  // SDKs can expose HTTP status outside an event body. Only the response
  // itself can inherit that status, never a quoted field inside the event.
  if (
    code === undefined &&
    sdkError &&
    (ERROR_EVENT_PREFIX.test(text) || RETRY_REASON_PREFIX_RE.test(text))
  ) {
    const response = ownDataValue(sdkError, "response");
    const transport = [
      ownDataValue(sdkError, "status"),
      ownDataValue(sdkError, "statusCode"),
      ownDataValue(response, "status"),
      ownDataValue(response, "statusCode"),
    ];
    code = transport.find(isErrorStatus);
  }
  const body = diagnosticBody(status?.rest ?? text, code);
  if (body.endsWith("]")) {
    const list = safeParseJson(body.replace(ERROR_PAYLOAD_PREFIX_RE, ""));
    return Array.isArray(list) ? list : undefined;
  }
  return readDiagnostic(body);
}

type RetryDetailReader =
  | { text(value: string): void }
  | {
      envelope(value: object): void;
      record(value: object, encoded: boolean): void;
      maxRecords: number;
      maxItems: number;
      sdkError?: unknown;
    };

// Both retry prose and structured delays belong to the same selected
// path. Field selection has a depth limit, but the retained JSON can
// carry an independent wait below it. Walk it without recursion.
export function visitRetryDetails(root: unknown, reader: RetryDetailReader) {
  const pending = [{ value: root, selected: true, encoded: false, response: false }];
  const seen = new Set<object>();
  for (let item = pending.pop(); item; item = pending.pop()) {
    const { value, selected, encoded, response } = item;
    if (typeof value === "string") {
      const text = value.trim();
      const body = stripRetryTiming(text);
      // Encoded records have the same diagnostic fields as objects. Scanning
      // their raw JSON as prose would treat request echoes as retry advice.
      const nested =
        ("text" in reader || text.includes("retryDelay")) &&
        readRetryDiagnostic(
          body,
          value === root && "record" in reader ? reader.sdkError : undefined,
        );
      if (nested) {
        // A transport can put a typed minimum wait beside its attempt list.
        // Only the original response can supply this independent floor.
        if ("record" in reader && value === root) {
          reader.envelope(nested);
        }
        pending.push({ value: nested, selected: false, encoded: true, response });
        if ("text" in reader && body !== text) {
          reader.text(text.slice(body.length));
        }
      } else if ("text" in reader) {
        reader.text(text);
      }
      continue;
    }
    if (
      !value ||
      typeof value !== "object" ||
      seen.has(value) ||
      ("record" in reader && seen.size >= reader.maxRecords)
    ) {
      continue;
    }
    seen.add(value);
    if (Array.isArray(value)) {
      // Details accumulate. Only attempt lists supersede earlier entries.
      const size = "record" in reader ? Math.min(value.length, reader.maxItems) : value.length;
      for (let i = size - 1; i >= 0; i--) {
        pending.push({
          value: ownDataValue(value, String(i)),
          selected: false,
          encoded,
          response: false,
        });
      }
      continue;
    }
    const error = ownDataValue(value, "error");
    const attempts = ownDataValue(error, "attempts") ?? ownDataValue(value, "attempts");
    if (Array.isArray(attempts)) {
      pending.push({
        value: ownDataValue(attempts, String(attempts.length - 1)),
        selected: true,
        encoded,
        response: false,
      });
      // A selected attempt keeps its own wait next to its nested history.
      // A proxy wrapper only contributes its last attempt.
      if (!selected) {
        continue;
      }
    }
    if ("record" in reader) {
      reader.record(value, encoded);
    }
    for (const key of retryDetailKeys(response)) {
      const child = key === "error" ? error : ownDataValue(value, key);
      if (child != null) {
        pending.push({ value: child, selected: false, encoded, response: key === "response" });
      }
    }
  }
}

type ErrorDetailPurpose = "display" | "rejection";

type RejectedAttempt = (
  diagnostic: ErrorPayload,
  namesField: boolean,
  selection: {
    attempts: readonly unknown[] | undefined;
    retryRoot: ErrorPayload | undefined;
    clientStatus: number | undefined;
  },
) => boolean;

export function parseApiErrorInfo(
  raw?: string | ErrorPayload,
  purpose: ErrorDetailPurpose = "display",
  rejectedAttempt?: RejectedAttempt,
) {
  // A proxy can return the same body as a record or a JSON string.
  if (raw && typeof raw === "object") {
    return apiErrorInfo(raw, undefined, purpose, rejectedAttempt);
  }
  const trimmed = normalizeOptionalString(raw);
  if (!trimmed) {
    return null;
  }

  const httpPrefix =
    purpose === "rejection"
      ? extractErrorHttpStatus(trimmed, purpose)
      : extractLeadingHttpStatus(trimmed);
  const body = stripRetryTiming(httpPrefix?.rest ?? trimmed);
  // An SDK can print the inner object without the usual error envelope.
  // Never interpret a trace or superseded attempt in JSON as plain prose.
  const payload =
    purpose === "rejection"
      ? readDiagnostic(body.includes('"attempts"') ? diagnosticBody(body, httpPrefix?.code) : body)
      : parseApiErrorPayload(body);
  return payload ? apiErrorInfo(payload, httpPrefix?.code, purpose, rejectedAttempt) : null;
}

export function apiErrorInfo(
  initialPayload: ErrorPayload,
  status?: number,
  purpose: ErrorDetailPurpose = "display",
  rejectedAttempt?: RejectedAttempt,
) {
  let payload = initialPayload;
  let selectedAttempts: readonly unknown[] | undefined;
  const attemptLabels: unknown[] = [];
  let retryRoot: ErrorPayload | undefined;
  const statuses: unknown[] = [];
  const httpCode = status === undefined ? undefined : String(status);
  const maxDepth = 4;
  for (let depth = 0; depth <= maxDepth; depth++) {
    const error = asOptionalRecord(payload.error);
    if (purpose === "rejection") {
      // A proxy can put the upstream status on its body, its error, or
      // the selected attempt. Ignore failures from superseded attempts.
      statuses.push(...rejectionStatuses(payload), ...rejectionStatuses(error));
    }
    const attempts: unknown =
      error?.attempts ?? (purpose === "rejection" ? payload.attempts : undefined);
    const records = Array.isArray(attempts) ? attempts : undefined;
    const finalAttempt = asOptionalRecord(records?.at(-1));
    if (!finalAttempt || depth === maxDepth) {
      // Display can use a wrapper. A retry cannot borrow its offer when
      // a depth or redaction limit hid the list or its last attempt.
      if (purpose === "rejection" && attempts !== undefined) {
        payload = {};
      }
      break;
    }
    const { details } = finalAttempt;
    if (purpose === "display" && !isErrorPayloadObject(details)) {
      break;
    }
    // The deepest attempt owns the rejected field. An enclosing selected
    // attempt can still set a quota or wait beside its nested details.
    if (purpose === "rejection" && !rejectedAttempt && selectedAttempts) {
      // An enclosing diagnostic on the selected path can veto a replay.
      // Ignore the outer proxy headline and all superseded siblings.
      attemptLabels.push(payload.code, payload.type, error?.code, error?.type);
    }
    retryRoot ??= finalAttempt;
    selectedAttempts = records;
    // A proxy may serialize the final diagnostic. Keep its type and code
    // with the message, just as for an object in the same position.
    payload =
      typeof details === "string"
        ? (safeParseJsonRecord(details) ?? { message: details })
        : (asOptionalRecord(details) ?? {});
    if (purpose === "rejection") {
      statuses.push(...rejectionStatuses(finalAttempt));
      // Retry classification needs the cause of the last failure. For an
      // effort change, a conflicting label on any enclosing selected attempt
      // can veto the offer. Never collect labels from earlier siblings.
      if (rejectedAttempt) {
        attemptLabels.length = 0;
      }
      attemptLabels.push(finalAttempt.code, finalAttempt.type);
      // A proxy can put the status directly in its last message. Reading the
      // whole attempt as details would also invent a new effort offer.
      if (details == null && typeof finalAttempt.message === "string") {
        const message = finalAttempt.message.trim().replace(ERROR_STATUS_ENVELOPE_RE, "");
        const direct =
          !/^\d{3}\s/u.test(message) || ATTEMPT_STATUS_LINE_RE.test(message)
            ? extractErrorHttpStatus(message, "rejection")?.code
            : undefined;
        if (isNonValidationStatus(direct)) {
          statuses.push(direct);
        }
      }
    } else {
      statuses.push(finalAttempt.status);
    }
  }

  const selectedAttempt = asOptionalRecord(selectedAttempts?.at(-1));
  const attemptStatus = selectFailureStatus(statuses);
  const error = asOptionalRecord(payload.error);
  const errorCode = readStringField(error, "code");
  const errorType = readStringField(error, "type");
  const nestedType = error
    ? errorCode !== undefined && !errorType
      ? errorCode
      : errorType
    : typeof payload.message === "string"
      ? readStringField(payload, "error")
      : undefined;
  const type = nestedType ?? readStringField(payload, "type");
  const providerCode = error?.code ?? payload.code;
  const code = isErrorStatus(providerCode)
    ? String(providerCode)
    : (errorCode ?? readStringField(payload, "code"));
  // A final typed rejection can omit its message. Keep its field and
  // code together without borrowing a retry offer from the wrapper.
  const message = readStringField(error, "message");
  const field = readStringField(error, "param");
  const nested =
    message !== undefined ||
    (purpose === "rejection" &&
      field !== undefined &&
      (error?.code !== undefined || errorType !== undefined));
  const param = nested ? field : readStringField(payload, "param");
  // Some proxies put the diagnostic on the attempt itself. Check its
  // field and rejected input together, giving explicit details precedence.
  const diagnostic = selectedAttempt && selectedAttempt.details == null ? selectedAttempt : payload;
  const nestedError = asOptionalRecord(diagnostic.error);
  const namesField = (record: ErrorPayload | undefined) =>
    Boolean(readStringField(record, "param") || readStringField(selectedAttempt, "param"));
  return {
    httpCode,
    ...(attemptStatus === undefined ? {} : { upstreamStatus: attemptStatus }),
    type,
    ...(code === undefined ? {} : { code }),
    // A proxy headline outside the selected path can describe a different request.
    ...(purpose === "rejection" &&
      extraFailureLabels(code, type, [
        ...attemptLabels,
        nestedError?.code,
        nestedError?.type,
        payload.code,
        payload.type,
      ])),
    // The selected failure can name a field without an associated message.
    // Use that fact for classification without pairing a nested parameter
    // with the wrapper's headline when negotiating a retry.
    ...(purpose === "rejection" && {
      // The predicate walks the selected diagnostic once, including its nested error.
      hasRejectionField: rejectedAttempt
        ? rejectedAttempt(diagnostic, namesField(diagnostic), {
            attempts: selectedAttempts,
            retryRoot,
            // Keep the first explicit client failure on this path. A proxy 5xx
            // can wrap a 429, but a later 429 cannot supersede an earlier 403.
            clientStatus: [status, ...statuses].find(isNonValidationClientStatus),
          })
        : namesField(diagnostic) || namesField(nestedError),
    }),
    ...(param === undefined ? {} : { param }),
    message: nested
      ? message
      : (readStringField(payload, "message") ?? readStringField(payload, "error")),
    requestId: readStringField(payload, "request_id") ?? readStringField(payload, "requestId"),
  };
}

function isErrorStatus(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599;
}

// A validation label and an upstream failure code can coexist in one
// attempt or arrive in separate copies. Neither may mask the other.
function extraFailureLabels(
  code: string | undefined,
  type: string | undefined,
  values: unknown[],
): { additionalLabels?: readonly string[] } {
  const labels = new Set<string>();
  for (const value of values) {
    const label = isErrorStatus(value) ? String(value) : normalizeOptionalString(value);
    if (label && label !== code && label !== type) {
      labels.add(label);
    }
  }
  return labels.size ? { additionalLabels: [...labels] } : {};
}

// Keep the last validation status only if the selected path contains no
// conflicting HTTP error. A nested 400 cannot undo a transient failure.
function selectFailureStatus(statuses: unknown[]) {
  const errors = statuses.filter(isErrorStatus);
  return errors.find(isNonValidationStatus) ?? errors.at(-1);
}

export function isNonValidationStatus(status: number | undefined): boolean {
  return status !== undefined && status !== 400 && status !== 422;
}

export type ApiRejection = {
  message: string;
  status?: number;
  errorCode?: string;
  errorType?: string;
  rejection?: {
    message: string;
    codePrefixed?: boolean;
    param?: string;
    code?: string;
    type?: string;
    additionalLabels?: readonly string[];
    upstreamStatus?: number;
  };
};

// Transport and runner can be separate bundles. Spreads carry this symbol
// through the current turn, while JSON transcripts only get the display fields.
const selectedFailure = Symbol.for("openclaw.ai.selectedProviderFailure");

type RecordedFailure = ApiRejection & { resetAfterMs?: number };

function readProviderFailure(value: unknown, message: string): RecordedFailure | undefined {
  // SAFETY: The transport only installs frozen, bounded fields under this symbol.
  const source = value as { [selectedFailure]?: RecordedFailure } | undefined;
  const failure = source?.[selectedFailure];
  return failure?.message === message ? failure : undefined;
}

// An exhausted bucket is a fallback, not a minimum. Only the current
// failure can use this header after selection discards a quoted or stale wait.
export function readProviderResetAfterMs(value: { errorMessage?: string }) {
  return value.errorMessage
    ? readProviderFailure(value, value.errorMessage)?.resetAfterMs
    : undefined;
}

// Only the transport can vouch for a redacted projection. Index it by the
// immutable decision and by any replay error created from that decision.
// A clipped JSON preview cannot safely be parsed or redacted a second time.
const projections = new WeakMap<object, ProviderErrorProjection>();

export function replayedProviderFailure(error: unknown) {
  return typeof error === "object" && error !== null ? projections.get(error) : undefined;
}

export function linkProviderFailure(error: Error, failure: object) {
  const selected = readProviderFailure(failure, error.message);
  const projection = selected && projections.get(selected);
  if (projection) {
    projections.set(error, projection);
  }
  return error;
}

export function copyProviderFailure(target: { errorMessage?: string }, source: object) {
  const failure = target.errorMessage && readProviderFailure(source, target.errorMessage);
  if (failure) {
    Object.assign(target, { [selectedFailure]: failure });
  }
}

export function rememberProviderFailure(
  target: ProviderErrorProjection,
  failure: ApiRejection,
  deferredResetSeconds?: number,
): ProviderErrorProjection {
  const detail = failure.rejection;
  // Plain connection errors have no response facts to carry across copies.
  if (
    !detail &&
    failure.status === undefined &&
    target.retryAfterMs === undefined &&
    deferredResetSeconds === undefined &&
    !target.errorBody
  ) {
    return target;
  }
  const label = (value?: string) => value && truncateUtf16Safe(value, 256);
  const rejection =
    detail &&
    Object.freeze({
      message: truncateUtf16Safe(detail.message, 4096),
      ...(detail.codePrefixed && { codePrefixed: true }),
      ...(detail.param ? { param: label(detail.param) } : {}),
      ...(detail.code ? { code: label(detail.code) } : {}),
      ...(detail.type ? { type: label(detail.type) } : {}),
      ...(detail.additionalLabels && {
        additionalLabels: Object.freeze(
          detail.additionalLabels.map((value) => truncateUtf16Safe(value, 256)),
        ),
      }),
      ...(detail.upstreamStatus === undefined ? {} : { upstreamStatus: detail.upstreamStatus }),
    });
  const status = failure.status;
  // Plain-text failures can have a retry delay without a structured field.
  // Tie replay to the whole failure so it preserves those headers too.
  const selected = Object.freeze({
    message: target.errorMessage,
    ...(deferredResetSeconds === undefined
      ? {}
      : { resetAfterMs: Math.ceil(deferredResetSeconds * 1000) }),
    ...(status === undefined ? {} : { status }),
    ...(rejection ? { rejection } : {}),
  });
  Object.assign(target, { [selectedFailure]: selected });
  projections.set(selected, Object.freeze({ ...target }));
  return target;
}

function rejectionStatuses(body?: ErrorPayload) {
  const response = asOptionalRecord(body?.response);
  return [body?.status, body?.statusCode, response?.status, response?.statusCode];
}

export function isNonValidationClientStatus(value: unknown): value is number {
  return isErrorStatus(value) && value < 500 && isNonValidationStatus(value);
}

export function rejectionStatus(body?: Record<string, unknown>) {
  const statuses = rejectionStatuses(body);
  return (
    selectFailureStatus(statuses) ??
    statuses.find(
      (value): value is number =>
        typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599,
    )
  );
}

// The SDK may expose the field in its bounded response body or directly on
// the error. Pair it with the displayed message, or with the final attempt
// when a proxy supplied that message on behalf of several requests.
export function captureApiRejection(
  message = "",
  details?: unknown,
  projection?: ProviderErrorProjection,
): ApiRejection {
  const sdk = asOptionalRecord(details);
  const fields = projection ?? sdk;
  // Thrown errors can lack the HTTP prefix or routing note that the
  // transport added. Its projection is paired with this SDK exception.
  const saved = readProviderFailure(
    fields,
    projection && message === readStringField(sdk, "message") ? projection.errorMessage : message,
  );
  const result: ApiRejection = { message };
  for (const key of ["errorCode", "errorType"] as const) {
    const label = readStringField(fields, key);
    if (label) {
      result[key] = label;
    }
  }
  if (saved) {
    // Keep the caller's original text. The status belongs in its own field.
    return Object.assign({ ...saved, ...result }, { [selectedFailure]: saved });
  }
  const detached =
    asOptionalRecord(fields?.errorBody) ??
    readDiagnostic(typeof details === "string" ? details : readStringField(fields, "errorBody"));
  if (!message || (!sdk && !detached)) {
    return result;
  }
  const status = rejectionStatus(sdk);
  if (status !== undefined) {
    result.status = status;
  }
  const text = (value: string) =>
    stripRetryTiming(extractErrorHttpStatus(value, "rejection")?.rest ?? value.trim());
  const actual = text(message);
  // The transport may prepend one status to an already wrapped SDK message.
  // Match that exact remainder before normalizing both sides independently,
  // or the extra prefix can detach the field or the final proxy attempt.
  const unwrapped = extractErrorHttpStatus(stripRetryTiming(message.trim()))?.rest;
  // A proxy attempt is self-contained. Prefer the complete SDK attempt
  // when available since a bounded preview may contain only its labels.
  const attached = asOptionalRecord(sdk?.error) ?? sdk;
  // An SDK exception can itself hold a complete provider error envelope.
  const diagnostic = asOptionalRecord(attached?.error) ? attached : sdk;
  const sources = Array.isArray(attached?.attempts)
    ? [diagnostic, detached]
    : [detached, diagnostic];
  // The SDK may render the entire proxy body, or a JSON message inside it.
  // The first matching proxy owns the offer. Another rendering of that
  // final attempt can have a more complete set of failure labels.
  const rendered = readDiagnostic(actual);
  const statuses: unknown[] = [];
  let selectedProxy = false;
  let directField: { param: string; message: string } | undefined;
  for (const body of [rendered, ...sources]) {
    if (!body) {
      continue;
    }
    const outer = asOptionalRecord(body.error) ?? body;
    const proxy = outer.attempts !== undefined || body.attempts !== undefined;
    const info = apiErrorInfo(body, undefined, "rejection");
    const wrapped = proxy
      ? readStringField(outer, "message")
      : body !== sdk && info.param && readStringField(body, "message");
    // Responses adds the provider code to error and response.failed events.
    // Match only that diagnostic's code so a different error cannot supply the field.
    const detail = info.message && text(info.message);
    const matchesDetail = detail && (detail === actual || info.message === unwrapped);
    // A status inside the provider message follows the Responses code.
    // Compare the intact explanation before stripping those inner statuses.
    const matchesCode =
      info.code &&
      info.message &&
      [stripRetryTiming(info.message), detail].some((value) => {
        const tagged = `${info.code}: ${value}`;
        return tagged === actual || `Error Code ${tagged}` === actual;
      });
    const matched =
      body === rendered ||
      matchesDetail ||
      matchesCode ||
      (wrapped && (wrapped === unwrapped || text(wrapped) === actual));
    if (!matched) {
      continue;
    }
    // A detached diagnostic cannot override the transport status.
    if (body === detached && status === undefined && !extractErrorHttpStatus(message)) {
      const bodyStatus = rejectionStatus(body);
      if (bodyStatus !== undefined) {
        result.status = bodyStatus;
      }
    }
    const prior = proxy && !selectedProxy ? undefined : result.rejection;
    // Without a message on either copy, require the same explicit field.
    const sameAttempt =
      !selectedProxy ||
      (proxy &&
        prior?.message === (info.message ?? "") &&
        (prior.param && info.param ? prior.param === info.param : Boolean(prior.message)));
    // A matching response can veto a retry even when its copy of the last
    // attempt differs. Only the same attempt can contribute nested failures.
    const upstream = sameAttempt
      ? info.upstreamStatus
      : selectFailureStatus([rejectionStatus(body), rejectionStatus(outer)]);
    if (!selectedProxy || isNonValidationStatus(upstream)) {
      statuses.push(upstream);
    }
    if (
      !sameAttempt ||
      (!proxy && !info.param && !info.code && !info.type && !isNonValidationStatus(upstream))
    ) {
      continue;
    }
    // The SDK can print a second JSON error as the entire message of a
    // named field. Keep the outer field and message together so a quoted
    // effort offer cannot override it. A proxy still owns its final attempt.
    if (rendered && body !== rendered && !proxy && info.param && info.message && matchesDetail) {
      directField ??= { param: info.param, message: info.message };
    }
    const selected = proxy ? prior : (directField ?? prior);
    const selectedMessage = selected?.message ?? info.message ?? "";
    // Only the message that matched the displayed Responses code is public.
    // Do not transfer that match to a different attempt or a quoted child.
    const codePrefixed =
      (matchesCode && selectedMessage === info.message) ||
      (prior?.codePrefixed && selectedMessage === prior.message);
    const param = selected?.param ?? info.param;
    const code = prior?.code ?? info.code ?? (proxy ? undefined : result.errorCode);
    const type = prior?.type ?? info.type ?? (proxy ? undefined : result.errorType);
    result.rejection = {
      message: selectedMessage,
      ...(codePrefixed ? { codePrefixed: true } : {}),
      ...(param ? { param } : {}),
      ...(code ? { code } : {}),
      ...(type && type !== code ? { type } : {}),
      ...extraFailureLabels(code, type, [
        ...(prior?.additionalLabels ?? []),
        info.code,
        info.type,
        ...(info.additionalLabels ?? []),
        // Direct SDK errors can label the same field separately. A status
        // echoed as the display code is already recorded on the response.
        !proxy && result.errorCode !== String(status) ? result.errorCode : undefined,
        !proxy ? result.errorType : undefined,
      ]),
    };
    selectedProxy = proxy;
  }
  const upstreamStatus = selectFailureStatus(statuses);
  if (result.rejection && upstreamStatus !== undefined) {
    result.rejection.upstreamStatus = upstreamStatus;
  }
  return result;
}
