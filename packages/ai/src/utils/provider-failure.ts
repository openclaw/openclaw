import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asOptionalRecord, readStringField } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { AnthropicEffort } from "../provider-options.js";
import type { ProviderErrorProjection } from "./provider-error.js";

const ERROR_PAYLOAD_PREFIX_RE =
  /^(?:error|(?:[a-z][\w-]*\s+)?api\s*error|apierror|openai\s*error|anthropic\s*error|gateway\s*error|codex\s*error)(?:\s+\d{3})?[:\s-]+/i;
const HTTP_STATUS_DELIMITER_RE = /(?:\s*:\s*|\s+)/;
const HTTP_STATUS_PREFIX_RE = new RegExp(
  `^(?:http(?:/\\d(?:\\.\\d)?\\s+|\\s*))?(\\d{3})${HTTP_STATUS_DELIMITER_RE.source}(.+)$`,
  "i",
);
const HTTP_STATUS_CODE_PREFIX_RE = new RegExp(
  `^(?:http(?:/\\d(?:\\.\\d)?\\s+|\\s*))?(\\d{3})(?:${HTTP_STATUS_DELIMITER_RE.source}([\\s\\S]+))?$`,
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

export function apiErrorInfo(
  initialPayload: ErrorPayload,
  status?: number,
  purpose: ErrorDetailPurpose = "display",
) {
  let payload = initialPayload;
  let selectedAttempt: ErrorPayload | undefined;
  const statuses: unknown[] = [];
  const httpCode = status === undefined ? undefined : String(status);
  const maxDepth = 4;
  for (let depth = 0; depth <= maxDepth; depth++) {
    const error = asOptionalRecord(payload.error);
    if (purpose === "rejection") {
      // A proxy can put the upstream status on its body, its error, or
      // the selected attempt. Ignore failures from superseded attempts.
      statuses.push(rejectionStatus(payload), rejectionStatus(error));
    }
    const attempts: unknown =
      error?.attempts ?? (purpose === "rejection" ? payload.attempts : undefined);
    const finalAttempt = Array.isArray(attempts) ? asOptionalRecord(attempts.at(-1)) : undefined;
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
    selectedAttempt = finalAttempt;
    payload =
      typeof details === "string" ? { message: details } : (asOptionalRecord(details) ?? {});
    statuses.push(purpose === "rejection" ? rejectionStatus(finalAttempt) : finalAttempt.status);
  }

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
  return {
    httpCode,
    ...(attemptStatus === undefined ? {} : { upstreamStatus: attemptStatus }),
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
const selectedRequestCredential = Symbol.for("openclaw.ai.selectedProviderRequestCredential");

const selectedMessagesRequest = Symbol.for("openclaw.ai.selectedMessagesRequest");

type MessagesRequestReceipt = Readonly<{
  thinking?: "adaptive" | "enabled" | "disabled" | "between_tools";
  effort?: AnthropicEffort;
  canonicalProjection: boolean;
}>;

type SelectedProviderFailure = ApiRejection & { [selectedRequestCredential]?: true };

type LiveMessagesRequest = {
  receipt: MessagesRequestReceipt;
  origin: WeakRef<Error>;
  dispatchKey?: string;
};

export function recordSelectedProviderRequestCredential(headers: Headers): void {
  Object.assign(headers, { [selectedRequestCredential]: true });
}

function readFailureData(source: unknown, key: PropertyKey): unknown {
  if (typeof source !== "object" || source === null) {
    return undefined;
  }
  try {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function readMessagesRequestReceiptValue(receipt: unknown): MessagesRequestReceipt | undefined {
  const canonicalProjection = readFailureData(receipt, "canonicalProjection");
  if (typeof canonicalProjection !== "boolean") {
    return undefined;
  }
  const thinking = readFailureData(receipt, "thinking");
  const effort = readFailureData(receipt, "effort");
  switch (thinking) {
    case "adaptive":
      return Object.freeze({
        thinking,
        effort:
          effort === "low" ||
          effort === "medium" ||
          effort === "high" ||
          effort === "xhigh" ||
          effort === "max"
            ? effort
            : undefined,
        canonicalProjection,
      });
    case "enabled":
    case "disabled":
    case "between_tools":
    case undefined:
      return Object.freeze({ thinking, canonicalProjection });
    default:
      return undefined;
  }
}

export function recordSelectedMessagesRequest(
  headers: Headers,
  thinking: unknown,
  effort: unknown,
  canonicalProjection: boolean,
  dispatchKey?: string,
): void {
  const receipt = readMessagesRequestReceiptValue({ thinking, effort, canonicalProjection });
  if (receipt) {
    try {
      Object.defineProperty(headers, selectedMessagesRequest, {
        value: Object.freeze({ receipt, dispatchKey }),
      });
    } catch {}
  }
}

function providerFailureUsesSelectedCredential(rejection: unknown): boolean {
  return readFailureData(rejection, selectedRequestCredential) === true;
}

function isNativeError(error: unknown): error is Error {
  return "isError" in Error && typeof Error.isError === "function" && Error.isError(error) === true;
}

function responseUsesSelectedCredential(error: unknown): error is Error {
  return (
    isNativeError(error) && providerFailureUsesSelectedCredential(readFailureData(error, "headers"))
  );
}

function readProviderFailure(value: unknown, message: string): SelectedProviderFailure | undefined {
  // SAFETY: The transport only installs frozen, bounded fields under this symbol.
  const source = value as { [selectedFailure]?: SelectedProviderFailure } | undefined;
  const failure = source?.[selectedFailure];
  return failure?.message === message ? failure : undefined;
}

type ProviderFailureState = {
  projections: WeakMap<object, ProviderErrorProjection>;
  credentialSources: WeakMap<SelectedProviderFailure, WeakRef<object>>;
  messagesRequests?: WeakMap<SelectedProviderFailure, LiveMessagesRequest>;
  foregroundMessagesReplays?: WeakSet<Error>;
};

const providerFailureStateKey = Symbol.for("openclaw.ai.providerFailureState.v1");

function resolveProviderFailureState(): ProviderFailureState {
  // SAFETY: Both builds populate this versioned slot with the same pair of weak maps.
  const scope = globalThis as typeof globalThis & {
    [providerFailureStateKey]?: ProviderFailureState;
  };
  return (scope[providerFailureStateKey] ??= {
    projections: new WeakMap(),
    credentialSources: new WeakMap(),
  });
}

function isCredentialProjectionFrom(selected: SelectedProviderFailure, source: unknown): boolean {
  if (typeof source !== "object" || source === null) {
    return false;
  }
  const { projections, credentialSources } = resolveProviderFailureState();
  const replayed = projections.get(source);
  return (
    credentialSources.get(selected)?.deref() === source ||
    (replayed !== undefined && replayed === projections.get(selected))
  );
}

function readLiveMessagesRequest(
  source: unknown,
  failure: SelectedProviderFailure,
): LiveMessagesRequest | undefined {
  const receipt = readFailureData(source, selectedMessagesRequest);
  if (receipt === undefined) {
    return undefined;
  }
  const recorded = resolveProviderFailureState().messagesRequests?.get(failure);
  return recorded?.receipt === receipt ? recorded : undefined;
}

export function readRejectedMessagesRequest(rejection: unknown) {
  const failure = readFailureData(rejection, selectedFailure);
  if (typeof failure !== "object" || failure === null) {
    return undefined;
  }
  // SAFETY: The identity lookup in readLiveMessagesRequest verifies the branded selected record.
  const live = readLiveMessagesRequest(rejection, failure as SelectedProviderFailure);
  return live && { ...live.receipt, dispatchKey: live.dispatchKey };
}

export function readForegroundMessagesRetryCause(
  error: unknown,
  isMessagesError: (value: unknown) => value is Error,
): Error | undefined {
  const cause = isMessagesError(error) ? readFailureData(error, "cause") : undefined;
  return isMessagesError(cause) &&
    resolveProviderFailureState().foregroundMessagesReplays?.has(cause)
    ? cause
    : undefined;
}

export function replayedProviderFailure(error: unknown) {
  return typeof error === "object" && error !== null
    ? resolveProviderFailureState().projections.get(error)
    : undefined;
}

export function linkProviderFailure(error: Error, failure: object, foregroundMessagesRetry?: true) {
  const selected = readProviderFailure(failure, error.message);
  if (!selected) {
    return error;
  }
  const state = resolveProviderFailureState();
  const projection = state.projections.get(selected);
  if (projection) {
    state.projections.set(error, projection);
    if (foregroundMessagesRetry && readLiveMessagesRequest(failure, selected)?.dispatchKey) {
      (state.foregroundMessagesReplays ??= new WeakSet()).add(error);
    }
  }
  return error;
}

// The host's reading of a message that redaction later altered. Like the
// selected failure, it lasts for the current turn and never holds raw text.
const messageVerdict = Symbol.for("openclaw.ai.providerMessageVerdict");

export function readProviderMessageVerdict(source: { errorMessage?: string }): unknown {
  // SAFETY: Only recordProviderMessageVerdict installs this frozen record.
  const record = (source as { [messageVerdict]?: { message: string; verdict: object } })[
    messageVerdict
  ];
  return record && record.message === source.errorMessage ? record.verdict : undefined;
}

export function recordProviderMessageVerdict(target: { errorMessage?: string }, verdict: unknown) {
  if (verdict) {
    Object.assign(target, {
      [messageVerdict]: Object.freeze({ message: target.errorMessage, verdict }),
    });
  }
}

export function copyProviderFailure(target: { errorMessage?: string }, source: object) {
  if (target.errorMessage) {
    recordProviderMessageVerdict(
      target,
      readProviderMessageVerdict({ ...source, errorMessage: target.errorMessage }),
    );
  }
  const failure = target.errorMessage && readProviderFailure(source, target.errorMessage);
  if (failure) {
    Object.assign(target, { [selectedFailure]: failure });
  }
  const messages = failure && readLiveMessagesRequest(source, failure);
  if (messages) {
    Object.assign(target, { [selectedMessagesRequest]: messages.receipt });
  } else {
    Reflect.deleteProperty(target, selectedMessagesRequest);
  }
}

export function rememberProviderFailure(
  target: ProviderErrorProjection,
  failure: ApiRejection,
  error: unknown,
  isMessagesError: (candidate: unknown) => candidate is Error,
): ProviderErrorProjection {
  const detail = failure.rejection;
  const credentialSource = responseUsesSelectedCredential(error) ? error : undefined;
  const messagesSource = isMessagesError(error) ? error : undefined;
  const messagesResponse =
    messagesSource &&
    readFailureData(readFailureData(messagesSource, "headers"), selectedMessagesRequest);
  const messagesRequest = readMessagesRequestReceiptValue(
    readFailureData(messagesResponse, "receipt"),
  );
  // Plain connection errors have no response facts to carry across copies.
  if (
    !credentialSource &&
    !messagesRequest &&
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
  const selected: SelectedProviderFailure = Object.freeze({
    message: target.errorMessage,
    ...(status === undefined ? {} : { status }),
    ...(rejection ? { rejection } : {}),
    ...(credentialSource ? { [selectedRequestCredential]: true as const } : {}),
  });
  Object.assign(target, { [selectedFailure]: selected });
  const state = resolveProviderFailureState();
  const { projections, credentialSources } = state;
  projections.set(selected, Object.freeze({ ...target }));
  if (credentialSource) {
    credentialSources.set(selected, new WeakRef(credentialSource));
  }
  if (messagesRequest && messagesSource) {
    const requests = (state.messagesRequests ??= new WeakMap());
    const key = readFailureData(messagesResponse, "dispatchKey");
    requests.set(selected, {
      receipt: messagesRequest,
      origin: new WeakRef(messagesSource),
      dispatchKey: typeof key === "string" && /^[a-f0-9]{64}$/u.test(key) ? key : undefined,
    });
    Object.assign(target, { [selectedMessagesRequest]: messagesRequest });
  }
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
    if (
      projection &&
      providerFailureUsesSelectedCredential(saved) &&
      !isCredentialProjectionFrom(saved, details)
    ) {
      const { [selectedRequestCredential]: _receipt, ...unverified } = saved;
      return { ...unverified, ...result };
    }
    // Keep the caller's original text. The status belongs in its own field.
    const messages = readLiveMessagesRequest(fields, saved);
    return Object.assign(
      { ...saved, ...result },
      { [selectedFailure]: saved },
      messages && (!projection || messages.origin.deref() === details)
        ? { [selectedMessagesRequest]: messages.receipt }
        : undefined,
    );
  }
  if (
    !projection &&
    readFailureData(details, "message") === message &&
    responseUsesSelectedCredential(details)
  ) {
    Object.assign(result, { [selectedRequestCredential]: true });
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
