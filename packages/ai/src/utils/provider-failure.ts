import { extractBalancedJsonPrefix } from "@openclaw/normalization-core";
import { safeParseJson, safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord, readStringField } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  createProviderAttemptSelector,
  lastProviderAttempt,
  ownDataValue,
  providerAttemptList,
} from "../internal/provider-attempt.js";
import type { ProviderErrorProjection } from "./provider-error.js";

export const PROVIDER_TRUNCATION_SUFFIX = "... [truncated]";
export const REJECTED_LABEL =
  /\b(?:(?:invalid (?:choice|value)|unsupported value)(?:[ \t]+for[ \t]+["'`]?[\w.[\]-]+["'`]?)?|invalid request|param(?:eter)? incorrect)[ \t]*(?::[ \t]*)?/iu;
const REJECTED_INPUT = new RegExp("(?:" + REJECTED_LABEL.source + ")$", "iu");
const QUOTED_VALUE =
  /(?<quote>["'`])(?:\\.|(?!\\|\k<quote>).)*\k<quote>(?![\p{ID_Continue}"'`\\])/u;
const QUOTED_INPUT = new RegExp("(" + REJECTED_LABEL.source + ")" + QUOTED_VALUE.source, "gisu");
const OFFER = /^\s*(?:[.,;]\s*)?supported values(?: are)?:/iu;

export function namesRejectedField(label: string) {
  return /\sfor\s/iu.test(label) && /:[ \t]*$/u.test(label);
}

function isFailureEnvelope(value: unknown): boolean {
  const record = asOptionalRecord(value);
  return Boolean(
    record?.error || (record?.attempts != null && typeof record.attempts !== "number"),
  );
}

type DiagnosticFilter = {
  rejected?: string[];
  onRejectedParam?: () => void;
  param?: string;
  timing?: boolean;
  selected?: ApiRejection["rejection"];
};

export function retryTimingText(raw: string, selected?: ApiRejection["rejection"]) {
  return withoutRejectedInput(raw, { timing: true, selected });
}

function matchesSelectedMessage(raw: string, selected: ApiRejection["rejection"]) {
  if (!selected?.param?.trim() || !selected.message) {
    return false;
  }
  const text = stripRetryTiming(raw);
  const payload = extractErrorHttpStatus(text)?.rest ?? text;
  return (
    selected.message === text ||
    selected.message === payload ||
    Boolean(
      selected.codePrefixed &&
      selected.code &&
      (payload === selected.code + ": " + selected.message ||
        payload === "Error Code " + selected.code + ": " + selected.message),
    )
  );
}

function messageParam(owner: Record<string, unknown> | undefined, key: string) {
  return key === "message" || (key === "error" && !owner?.message)
    ? readStringField(owner, "param")
    : undefined;
}

function cleanDiagnostic(
  json: string,
  depth: number,
  { rejected, timing }: DiagnosticFilter,
): string {
  const envelope = asOptionalRecord(timingDetails(json));
  if (!envelope) {
    return json;
  }
  let changed = false;
  const cleanText = (field: unknown, param?: string) => {
    if (typeof field !== "string") {
      return field;
    }
    const prose = withoutRejectedInput(field, { rejected, param, timing }, depth + 1);
    changed ||= prose !== field;
    return prose;
  };
  try {
    const selector = timing ? createProviderAttemptSelector() : undefined;
    const cleaned = JSON.stringify(envelope, function (this: unknown, key, field: unknown) {
      if (selector && asOptionalRecord(field)) {
        selector.select(field, key);
      }
      if (selector && key === "attempts" && Array.isArray(field)) {
        if (!selector.histories.has(field)) {
          changed = true;
          return undefined;
        }
        if (field.length > 1) {
          changed = true;
          return field.slice(-1);
        }
      }
      if (key === "received") {
        const parent = asOptionalRecord(this);
        const label = parent?.error ?? parent?.message;
        if (
          typeof label === "string" &&
          /^(?:input )?validation (?:failed|error)[.!:]?$/iu.test(label.trim())
        ) {
          changed = true;
          return "(omitted)";
        }
      }
      if (!["message", "details", "detail", "body", "error"].includes(key)) {
        return field;
      }
      const param = messageParam(asOptionalRecord(this), key);
      return Array.isArray(field) ? field.map((item) => cleanText(item)) : cleanText(field, param);
    });
    return changed ? cleaned : json;
  } catch {
    return json;
  }
}

function nextDiagnosticFragment(text: string, offset: number) {
  const fragment = extractBalancedJsonPrefix(text.slice(offset), { skipQuotedOpeners: true });
  if (fragment) {
    fragment.startIndex += offset;
    fragment.endIndex += offset;
  }
  return fragment;
}

export function withoutRejectedInput(
  raw: string,
  filter: DiagnosticFilter = {},
  depth = 0,
): string {
  const { rejected, param, timing } = filter;
  if (
    depth > 4 ||
    !/["'`]/u.test(raw) ||
    (!/\b(?:invalid|unsupported|incorrect|validation)\b/iu.test(raw) &&
      !(timing && raw.includes('"attempts"')))
  ) {
    return raw;
  }
  const bound = Boolean(param?.trim()) || matchesSelectedMessage(raw, filter.selected);
  const canOmit = (label: string, tail: string) =>
    bound || namesRejectedField(label) || OFFER.test(tail);
  const recordOmission = (text: string) => {
    if (param?.trim()) {
      filter.onRejectedParam?.();
    }
    rejected?.push(text);
  };
  let fragment = nextDiagnosticFragment(raw, 0);
  const text = raw.replace(
    QUOTED_INPUT,
    (match: string, label: string, _quote: string, index: number) => {
      while (fragment && fragment.endIndex < index) {
        fragment = nextDiagnosticFragment(raw, fragment.endIndex + 1);
      }
      if (fragment && fragment.startIndex <= index) {
        return match;
      }
      if (!canOmit(label, raw.slice(index + match.length))) {
        return match;
      }
      recordOmission(match);
      return label + "(omitted)";
    },
  );
  let filtered = "";
  let offset = 0;
  for (
    let part = nextDiagnosticFragment(text, 0);
    part;
    part = nextDiagnosticFragment(text, part.endIndex + 1)
  ) {
    const { json, startIndex, endIndex } = part;
    if (!json.includes('"')) {
      continue;
    }
    const prefix = text.slice(offset, startIndex);
    const label = REJECTED_INPUT.exec(prefix)?.[0];
    let value: string | undefined;
    if (label && canOmit(label, text.slice(endIndex + 1))) {
      const named = namesRejectedField(label);
      const data = safeParseJson(json);
      if (
        Array.isArray(data)
          ? named || !data.some(isFailureEnvelope)
          : asOptionalRecord(data) && (named || !isFailureEnvelope(data))
      ) {
        recordOmission(label + json);
        value = "(omitted)";
      }
    }
    filtered += prefix + (value ?? cleanDiagnostic(json, depth, filter));
    offset = endIndex + 1;
  }
  return filtered + text.slice(offset);
}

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

type ErrorDetailPurpose = "display" | "rejection";

export function parseApiErrorInfo(raw?: string, purpose: ErrorDetailPurpose = "display") {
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
  const payload = purpose === "rejection" ? readDiagnostic(body) : parseApiErrorPayload(body);
  return payload ? apiErrorInfo(payload, httpPrefix?.code, purpose) : null;
}

const MAX_DETAIL_CANDIDATES = 12;
const MAX_DETAIL_CHARS = 1_000;

function boundedDetail(text: string, filter: boolean, param?: string) {
  return truncateUtf16Safe(
    filter || param ? withoutRejectedInput(text, { param }) : text,
    MAX_DETAIL_CHARS,
  );
}

export type ProxyDiagnostic = {
  status?: number;
  paramEvidence?: "present" | "rejected";
  message?: string;
  code?: string;
  type?: string;
};

// A closed proxy label is prose. A clipped array can still contain an
// earlier attempt, so it cannot establish an independent outage.
export function startsJsonDiagnostic(text: string) {
  const start = text.trimStart();
  return (
    start.startsWith("{") ||
    (start.startsWith("[") &&
      (!start.includes("]") ||
        /^\[\s*(?:[[{"\]]|(?:true|false|null|-?\d[\d.eE+-]*)\s*[,\]])/.test(start)))
  );
}

function skipProxyLabels(text: string) {
  let rest = text;
  while (rest.startsWith("[") && !startsJsonDiagnostic(rest)) {
    const end = rest.indexOf("]");
    if (/[[{]/u.test(rest.slice(1, end))) {
      break;
    }
    rest = rest.slice(end + 1).trimStart();
  }
  return rest;
}

export function independentHttpBody(raw: string) {
  const text = stripRetryTiming(raw);
  const rest = skipProxyLabels(text);
  const body = startsJsonDiagnostic(rest) ? rest : text;
  const first = startsJsonDiagnostic(body) && extractBalancedJsonPrefix(body);
  if (!first) {
    return body;
  }
  const suffix = body.slice(first.endIndex + 1);
  const next = suffix.search(/[[{]/u);
  return next >= 0 && /[[{]/u.test(skipProxyLabels(suffix.slice(next))) ? body : first.json;
}

function independentAttemptList(envelope: unknown) {
  const attempts = providerAttemptList(envelope);
  return Array.isArray(attempts) && attempts.length === 0 ? undefined : attempts;
}

// Only selectFailurePayload selects attempts. Following attempt lists here would
// let a superseded failure turn a rejection into a retry.
export function extractProviderFailureDetails(
  values: unknown[],
  scope: "signal" | "hook",
): string[] | undefined;
export function extractProviderFailureDetails(
  values: unknown[],
  scope: "proxy",
): (string | ProxyDiagnostic)[] | undefined;
export function extractProviderFailureDetails(
  values: unknown[],
  scope: "signal" | "hook" | "proxy",
) {
  const proxy = scope === "proxy";
  const diagnostics = ["detail", "body", "details"];
  const fields = proxy
    ? ["message", "error", ...diagnostics]
    : ["message", "param", "code", "type", "error", "detail", "body"];
  const candidates = new Set<string | ProxyDiagnostic>();
  const seen = new Set<object>();
  function collect(value: unknown, independent = false, httpStatus?: number, param?: string): void {
    if (candidates.size >= MAX_DETAIL_CANDIDATES) {
      return;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      const text = String(value).trim();
      // A nested HTTP response can exceed the preview limit. Read its status
      // and JSON together before bounding the diagnostic.
      const http = proxy && independent ? extractErrorHttpStatus(text, "rejection") : null;
      const body = http && http.code >= 500 ? independentHttpBody(http.rest) : text;
      if (http && http.code >= 500 && body.startsWith("[")) {
        // A complete one-item response identifies one diagnostic. Never
        // promote a clipped array or pick a winner from competing entries.
        const list = safeParseJson(body);
        if (Array.isArray(list) && list.length === 1) {
          const [item] = list;
          collect(typeof item === "string" ? { message: item } : item, independent, http.code);
          return;
        }
      }
      const nested = proxy ? readDiagnostic(body) : safeParseJsonRecord(text);
      // A display preview can include the JSON. Do not save an envelope
      // containing earlier attempts as independent evidence for a retry.
      if (!proxy || !nested) {
        const detail =
          scope === "hook"
            ? truncateUtf16Safe(text, MAX_DETAIL_CHARS)
            : boundedDetail(text, proxy || text.length > MAX_DETAIL_CHARS, param);
        if (detail) {
          candidates.add(detail);
        }
      }
      if (nested) {
        collect(nested, independent, http?.code);
      }
      return;
    }
    const record = asOptionalRecord(value);
    if (!record || seen.has(record) || (proxy && seen.size >= MAX_DETAIL_CANDIDATES)) {
      return;
    }
    seen.add(record);
    if (proxy && independent && !values.includes(record)) {
      const error = asOptionalRecord(record.error);
      const providerCode = error?.code ?? record.code;
      const status =
        selectFailureStatus([httpStatus, rejectionStatus(record), rejectionStatus(error)]) ??
        (isErrorStatus(providerCode) && providerCode >= 500 ? providerCode : undefined);
      if ((!status || status >= 500) && !independentAttemptList(record)) {
        const code = readStringField(error, "code") ?? readStringField(record, "code");
        const type = readStringField(error, "type") ?? readStringField(record, "type");
        // A separate error can declare an outage without an HTTP status.
        // Keep its own labels and never borrow the selected attempt's status.
        if (status || code || type) {
          const nested = readStringField(error, "message");
          const headline = readStringField(record, "message");
          const description = readStringField(record, "error");
          const message = nested ?? headline ?? description;
          let paramEvidence: ProxyDiagnostic["paramEvidence"] =
            (readStringField(error, "param") ?? readStringField(record, "param"))
              ? "present"
              : undefined;
          const filtered =
            message &&
            withoutRejectedInput(message, {
              param: readStringField(nested ? error : record, "param"),
              onRejectedParam() {
                paramEvidence = "rejected";
              },
            });
          const diagnostic = Object.freeze({
            status,
            paramEvidence,
            message: filtered && truncateUtf16Safe(filtered, MAX_DETAIL_CHARS),
            code: code && truncateUtf16Safe(code, 256),
            type: type && truncateUtf16Safe(type, 256),
          });
          candidates.add(diagnostic);
          if (status) {
            const other = nested ? headline : description;
            if (other && other !== message && candidates.size < MAX_DETAIL_CANDIDATES) {
              candidates.add(
                Object.freeze({
                  ...diagnostic,
                  status: undefined,
                  message: boundedDetail(
                    other,
                    true,
                    nested ? readStringField(record, "param") : undefined,
                  ),
                }),
              );
            }
            collectFields(record, diagnostics);
            if (error) {
              collectFields(error, diagnostics);
            }
            return;
          }
        }
      }
    }
    collectFields(record, fields);
  }
  function collectFields(record: Record<string, unknown>, keys: string[]) {
    for (const field of keys) {
      const detail = record[field];
      if (proxy && field === "details" && Array.isArray(detail)) {
        for (const item of detail.slice(0, MAX_DETAIL_CANDIDATES)) {
          collect(item, true);
        }
      } else {
        collect(
          detail,
          field === "detail" || field === "details" || field === "body",
          undefined,
          messageParam(record, field),
        );
      }
      if (candidates.size >= MAX_DETAIL_CANDIDATES) {
        break;
      }
    }
  }
  for (const value of values) {
    collect(value);
  }
  return candidates.size ? [...candidates] : undefined;
}

function proxyFailure(payload: ErrorPayload, status: number, selected: ErrorPayload[]) {
  const wrapper = asOptionalRecord(payload.error) ?? payload;
  const message = status >= 500 && readStringField(wrapper, "message");
  const details = status >= 500 && extractProviderFailureDetails([payload, ...selected], "proxy");
  return {
    status,
    code: readStringField(wrapper, "code") ?? readStringField(payload, "code"),
    type: readStringField(wrapper, "type") ?? readStringField(payload, "type"),
    ...(message && { message: boundedDetail(message, true, messageParam(wrapper, "message")) }),
    ...(details && { details: Object.freeze(details) }),
  };
}

export function timingDetails(details: unknown) {
  let value = details;
  if (typeof details === "string") {
    const text = stripRetryTiming(details.trim());
    const body = extractErrorHttpStatus(text, "rejection")?.rest ?? text;
    value = (body.startsWith("[") ? safeParseJson(body) : readDiagnostic(body)) ?? details;
  }
  return Array.isArray(value) && value.length === 1 ? ownDataValue(value, "0") : value;
}

function selectFailurePayload(
  initialPayload: ErrorPayload,
  source: ErrorDetailPurpose | "independent",
  timing = false,
) {
  const purpose = source === "independent" ? "rejection" : source;
  let payload = initialPayload;
  let selectedAttempt: ErrorPayload | undefined;
  const selectedPath: ErrorPayload[] = [];
  const statuses: unknown[] = [];
  const maxDepth = 4;
  for (let depth = 0; depth <= maxDepth; depth++) {
    const error = asOptionalRecord(payload.error);
    if (purpose === "rejection") {
      // A proxy can put the upstream status on its body, its error, or
      // the selected attempt. Ignore failures from superseded attempts.
      statuses.push(rejectionStatus(payload), rejectionStatus(error));
    }
    const attempts =
      purpose === "display"
        ? error?.attempts
        : source === "independent" && depth === 0
          ? independentAttemptList(payload)
          : providerAttemptList(payload);
    const finalAttempt = asOptionalRecord(lastProviderAttempt(attempts));
    if (!finalAttempt || depth === maxDepth) {
      // Display can use a wrapper. A retry cannot borrow its offer when
      // a depth or redaction limit hid the list or its last attempt.
      if (purpose === "rejection" && attempts !== undefined) {
        payload = {};
      }
      break;
    }
    const details = timing ? timingDetails(finalAttempt.details) : finalAttempt.details;
    if (purpose === "display" && !isErrorPayloadObject(details)) {
      break;
    }
    selectedAttempt = finalAttempt;
    payload =
      typeof details === "string" ? { message: details } : (asOptionalRecord(details) ?? {});
    if (purpose === "rejection") {
      selectedPath.push(finalAttempt, payload);
      statuses.push(rejectionStatus(finalAttempt));
    } else {
      statuses.push(finalAttempt.status);
    }
  }

  return { purpose, payload, selectedAttempt, selectedPath, statuses };
}

export function selectedTimingRecord(preview: ErrorPayload) {
  const { payload, selectedAttempt, selectedPath } = selectFailurePayload(
    preview,
    "rejection",
    true,
  );
  const nested = asOptionalRecord(payload.error);
  return { payload, selectedAttempt, selectedPath, record: nested ?? payload };
}

export function apiErrorInfo(
  initialPayload: ErrorPayload,
  status?: number,
  source: ErrorDetailPurpose | "independent" = "display",
) {
  const { purpose, payload, selectedAttempt, selectedPath, statuses } = selectFailurePayload(
    initialPayload,
    source,
  );
  const httpCode = status === undefined ? undefined : String(status);
  const attemptStatus = selectFailureStatus(statuses);
  const error = asOptionalRecord(payload.error);
  const finalStatus =
    purpose === "rejection" && selectedAttempt
      ? selectFailureStatus([
          rejectionStatus(selectedAttempt),
          rejectionStatus(payload),
          rejectionStatus(error),
        ])
      : undefined;
  const proxy =
    finalStatus === undefined ? undefined : proxyFailure(initialPayload, finalStatus, selectedPath);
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
  return {
    httpCode,
    ...(attemptStatus === undefined ? {} : { upstreamStatus: attemptStatus }),
    ...(proxy && { proxy }),
    type,
    ...(code === undefined ? {} : { code }),
    // Only the last attempt, its details and its nested error describe
    // this failure. An outer proxy label can describe a different request.
    ...(purpose === "rejection" &&
      extraFailureLabels(code, type, [
        selectedAttempt?.code,
        selectedAttempt?.type,
        payload.code,
        payload.type,
      ])),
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
  retryTimingResolved?: boolean;
  retryBodyExcluded?: true;
  retryDiagnostic?: string;
  parameterRejected?: boolean;
  proxy?: ProxyDiagnostic & {
    status: number;
    details?: readonly (string | ProxyDiagnostic)[];
  };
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

export function retryEvidenceMessage(
  message: string,
  failure: ApiRejection | undefined,
  timing = false,
): string {
  if (failure?.retryBodyExcluded) {
    return withoutRejectedInput(failure.retryDiagnostic ?? "", { timing });
  }
  const active = failure?.retryTimingResolved
    ? (failure.retryDiagnostic ?? failure.rejection?.message)
    : undefined;
  return withoutRejectedInput(active ?? message, { selected: failure?.rejection, timing });
}

// Transport and runner can be separate bundles. Spreads carry this symbol
// through the current turn, while JSON transcripts only get the display fields.
const selectedFailure = Symbol.for("openclaw.ai.selectedProviderFailure");
export const httpRetryEvidence = Symbol.for("openclaw.ai.httpRetryEvidence");
export type HttpRetryEvidence = Readonly<{ parameterRejected?: boolean; message?: string }>;

export function readProviderFailure(value: unknown, message: string): ApiRejection | undefined {
  // SAFETY: The transport only installs frozen, bounded fields under this symbol.
  const source = value as { [selectedFailure]?: ApiRejection } | undefined;
  const failure = source?.[selectedFailure];
  return failure?.message === message ? failure : undefined;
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

export function copyProviderFailure(
  target: { errorMessage?: string; message?: string },
  source: object,
) {
  const message = target.errorMessage ?? target.message;
  const failure = message && readProviderFailure(source, message);
  if (failure) {
    Object.assign(target, { [selectedFailure]: failure });
  }
}

export function rememberProviderFailure(
  target: ProviderErrorProjection,
  failure: ApiRejection,
): ProviderErrorProjection {
  const detail = failure.rejection;
  // Plain connection errors have no response facts to carry across copies.
  if (
    !detail &&
    failure.status === undefined &&
    target.retryAfterMs === undefined &&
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
    ...(failure.retryTimingResolved && { retryTimingResolved: true }),
    ...(failure.retryBodyExcluded && { retryBodyExcluded: true }),
    ...(failure.retryDiagnostic !== undefined && {
      retryDiagnostic: truncateUtf16Safe(failure.retryDiagnostic, 4096),
    }),
    ...(failure.parameterRejected && { parameterRejected: true }),
    ...(failure.proxy && {
      proxy: Object.freeze({
        ...failure.proxy,
        code: label(failure.proxy.code),
        type: label(failure.proxy.type),
      }),
    }),
    ...(status === undefined ? {} : { status }),
    ...(rejection ? { rejection } : {}),
  });
  Object.assign(target, { [selectedFailure]: selected });
  projections.set(selected, Object.freeze({ ...target }));
  return target;
}

export function rejectionStatus(body?: Record<string, unknown>) {
  const response = asOptionalRecord(body?.response);
  const statuses = [body?.status, body?.statusCode, response?.status, response?.statusCode];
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
    if (
      proxy &&
      info.proxy &&
      !result.proxy?.code &&
      (!result.proxy || result.proxy.status === info.proxy.status)
    ) {
      result.proxy = info.proxy;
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
