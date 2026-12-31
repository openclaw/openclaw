import { mediaKindFromMime } from "@openclaw/media-core/constants";
import { PRIVATE_ERROR_CODE } from "@openclaw/normalization-core/error-coercion";
import {
  asOptionalObjectRecord,
  asOptionalRecord,
} from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { readTransportDiagnosticLabel } from "../../packages/ai/src/utils/provider-error.js";
import { normalizeOptionalString as trimToUndefined } from "../../packages/normalization-core/src/string-coerce.js";
import {
  readResponseTextPrefix,
  readResponseWithLimit,
  type ReadResponseTextPrefixOptions,
} from "../infra/http-body.js";
import {
  collectRequestHeaderSecretValues,
  createExactSecretValueMatcher,
  createExactSecretValueRedactor,
} from "../infra/request-header-secrets.js";
import {
  parseRetryAfterHeaderSeconds,
  resolveHttpResponseRetryFloorSeconds,
} from "../infra/retry-after.js";
import { redactSensitiveText, redactToolPayloadText } from "../logging/redact.js";
import type { ModelProviderRequestTransportOverrides } from "./provider-request-config.types.js";
import { redactProviderResponseErrorText } from "./provider-request-header-redaction.js";
export { asFiniteNumber } from "../../packages/normalization-core/src/number-coercion.js";
export { asBoolean } from "../utils/boolean.js";
export { normalizeOptionalString as trimToUndefined } from "../../packages/normalization-core/src/string-coerce.js";

const ERROR_BODY_METADATA_LIMIT = 500;
const PROVIDER_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;
const SHORT_BEARER_TOKEN_PATTERN =
  /\b(Bearer)\s+[-A-Za-z0-9._~+/=]{1,17}(?![-A-Za-z0-9._~+/=…])/giu;

type ProviderErrorTextRedactionContext = {
  truncated?: boolean;
};

function extractHeaderCredential(headers: Headers, headerName: string, prefix = ""): string {
  const value = headers.get(headerName) ?? "";
  return prefix && value.startsWith(prefix) ? value.slice(prefix.length) : value;
}

type ProviderRequestCredentialContext = {
  headers: Headers;
  request?: ModelProviderRequestTransportOverrides;
  configuredHeaderNames?: readonly string[];
  defaultAuthHeader: string;
  defaultAuthPrefix?: string;
};

function collectProviderRequestCredentialValues(
  params: ProviderRequestCredentialContext,
  includePrefixedComponents = false,
): string[] {
  const auth = params.request?.auth;
  const headers: [string, string][] = [];
  const names = new Set(
    [
      params.defaultAuthHeader,
      "Authorization",
      "Proxy-Authorization",
      ...(params.configuredHeaderNames ?? []),
      ...Object.keys(params.request?.headers ?? {}),
      ...(auth?.mode === "header" ? [auth.headerName] : []),
    ].map((name) => name.toLowerCase()),
  );
  for (const name of names) {
    const value = params.headers.get(name);
    if (value) {
      headers.push([name, value]);
    }
  }
  return [
    ...collectRequestHeaderSecretValues(headers, { includePrefixedComponents }),
    extractHeaderCredential(params.headers, params.defaultAuthHeader, params.defaultAuthPrefix),
    auth?.mode === "header"
      ? extractHeaderCredential(params.headers, auth.headerName, auth.prefix ?? "")
      : "",
  ];
}

export function createProviderCredentialMatcher(
  params: ProviderRequestCredentialContext,
): (text: string) => boolean {
  return createExactSecretValueMatcher(collectProviderRequestCredentialValues(params));
}

export function createProviderErrorTextRedactor(
  params: ProviderRequestCredentialContext,
): (text: string, context?: ProviderErrorTextRedactionContext) => string {
  const credentials = collectProviderRequestCredentialValues(params, true);
  let redactCredentials: ReturnType<typeof createExactSecretValueRedactor> | undefined;
  return (text, context) => {
    const withoutActiveCredential = (redactCredentials ??=
      createExactSecretValueRedactor(credentials))(text, context?.truncated === true);
    return redactToolPayloadText(withoutActiveCredential).replace(
      SHORT_BEARER_TOKEN_PATTERN,
      "$1 ***",
    );
  };
}

type ProviderResponseReadOptions = ReadResponseTextPrefixOptions & {
  maxBytes?: number;
  onOverflow?: (params: { size: number; maxBytes: number; res: Response }) => Error;
  requestHeaders?: HeadersInit;
  malformedResponseError?: string;
};

function readProviderResponseBytes(
  response: Response,
  label: string,
  kind: string,
  opts?: ProviderResponseReadOptions,
): Promise<Buffer> {
  return readResponseWithLimit(response, opts?.maxBytes ?? PROVIDER_RESPONSE_MAX_BYTES, {
    ...opts,
    chunkTimeoutMs: opts?.chunkTimeoutMs ?? 30_000,
    onIdleTimeout:
      opts?.onIdleTimeout ??
      (({ chunkTimeoutMs }) =>
        new Error(`${label}: response body stalled for ${chunkTimeoutMs}ms`)),
    onOverflow:
      opts?.onOverflow ??
      (({ maxBytes: limit }) => new Error(`${label}: ${kind} response exceeds ${limit} bytes`)),
  });
}

type ProviderHttpErrorOptions = {
  includeRetryFloor?: boolean;
  retryAfterMsFromBody?: (body: string) => number | undefined;
  statusPrefix?: string;
  signal?: AbortSignal;
  maxBodyBytes?: number;
  bodyTimeoutMs?: ReadResponseTextPrefixOptions["timeoutMs"];
  onBodyTimeout?: NonNullable<ReadResponseTextPrefixOptions["onTimeout"]>;
  requestHeaders?: HeadersInit;
};

class ProviderErrorBodyTimeout extends Error {
  readonly timeoutError: unknown;

  constructor(timeoutError: unknown) {
    super(timeoutError instanceof Error ? timeoutError.message : String(timeoutError), {
      cause: timeoutError,
    });
    this.name = "ProviderErrorBodyTimeout";
    this.timeoutError = timeoutError;
  }
}

export function summarizeProviderTransportError(error: unknown): string {
  const record = asOptionalObjectRecord(error);
  if (!record) {
    return `type=${typeof error}`;
  }
  const cause = asOptionalObjectRecord(record.cause);
  const code = (candidate: Record<string, unknown> | undefined) =>
    candidate && !Object.hasOwn(candidate, PRIVATE_ERROR_CODE)
      ? readTransportDiagnosticLabel(candidate.code)
      : undefined;
  return Object.entries({
    name: readTransportDiagnosticLabel(record.name),
    code: code(record),
    causeName: readTransportDiagnosticLabel(cause?.name),
    causeCode: code(cause),
  })
    .flatMap(([key, value]) => (value === undefined ? [] : [`${key}=${value}`]))
    .join(" ");
}

export function truncateErrorDetail(detail: string, limit = 220): string {
  return detail.length <= limit ? detail : `${truncateUtf16Safe(detail, limit - 1)}…`;
}

function redactProviderErrorBody(body: string): string {
  return truncateErrorDetail(redactSensitiveText(body), ERROR_BODY_METADATA_LIMIT);
}

function redactProviderErrorField(text: string, headers?: HeadersInit): string {
  return redactSensitiveText(headers ? redactProviderResponseErrorText(text, headers) : text);
}

export async function readResponseTextLimited(
  response: Response,
  limitBytes = 16 * 1024,
  options?: ReadResponseTextPrefixOptions,
): Promise<string> {
  if (limitBytes <= 0) {
    return "";
  }
  return (
    await readResponseTextPrefix(response, limitBytes, {
      signal: options?.signal,
      chunkTimeoutMs: options?.chunkTimeoutMs ?? 10_000,
      onIdleTimeout:
        options?.onIdleTimeout ??
        (({ chunkTimeoutMs }) => new Error(`error body read stalled for ${chunkTimeoutMs}ms`)),
      timeoutMs: options?.timeoutMs,
      onTimeout: options?.onTimeout,
    })
  ).text;
}

export async function readProviderTextResponse(
  response: Response,
  label: string,
  opts?: ProviderResponseReadOptions,
): Promise<string> {
  const bytes = await readProviderResponseBytes(response, label, "text", opts);
  return new TextDecoder().decode(bytes);
}

type ProviderErrorPayloadMetadata = {
  detail?: string;
  code?: string;
  type?: string;
};

function resolveProviderErrorPayloadMetadata(
  payload: unknown,
  redact?: (text: string) => string,
): ProviderErrorPayloadMetadata {
  const root = asOptionalRecord(payload);
  const detailObject = asOptionalRecord(root?.detail);
  const subject = asOptionalRecord(root?.error) ?? detailObject ?? root;
  if (!subject) {
    return { detail: undefined };
  }
  const errorDescription =
    trimToUndefined(subject.error_description) ?? trimToUndefined(root?.error_description);
  const oauthCode = errorDescription ? trimToUndefined(root?.error) : undefined;
  let message =
    trimToUndefined(subject.message) ??
    trimToUndefined(subject.detail) ??
    errorDescription ??
    trimToUndefined(root?.message) ??
    trimToUndefined(root?.error) ??
    trimToUndefined(root?.detail);
  const type = trimToUndefined(subject.type);
  const code = trimToUndefined(subject.code) ?? trimToUndefined(subject.status) ?? oauthCode;
  if (redact) {
    message = message && redact(message);
  }
  const metadata = [
    type ? `type=${redact?.(type) ?? type}` : undefined,
    code ? `code=${redact?.(code) ?? code}` : undefined,
  ]
    .filter((value): value is string => Boolean(value))
    .join(", ");
  const detail = message
    ? `${truncateErrorDetail(message)}${metadata ? ` [${metadata}]` : ""}`
    : metadata
      ? `[${metadata}]`
      : undefined;
  return { detail, code, type };
}

export function formatProviderErrorPayload(payload: unknown): string | undefined {
  return resolveProviderErrorPayloadMetadata(payload).detail;
}

type ProviderHttpErrorInfo = ProviderErrorPayloadMetadata & {
  body?: string;
  requestId?: string;
  retryAfterMs?: number;
};

async function extractProviderErrorInfo(
  response: Response,
  options?: ProviderHttpErrorOptions,
): Promise<ProviderHttpErrorInfo> {
  const bodyTimeoutMs = options?.bodyTimeoutMs;
  const prefix = await readResponseTextPrefix(response, options?.maxBodyBytes ?? 16 * 1024, {
    signal: options?.signal,
    chunkTimeoutMs: 10_000,
    onIdleTimeout: ({ chunkTimeoutMs }) =>
      new Error(`error body read stalled for ${chunkTimeoutMs}ms`),
    timeoutMs:
      typeof bodyTimeoutMs === "function"
        ? () => {
            try {
              return bodyTimeoutMs();
            } catch (error) {
              throw new ProviderErrorBodyTimeout(error);
            }
          }
        : bodyTimeoutMs,
    onTimeout: (params) =>
      new ProviderErrorBodyTimeout(
        options?.onBodyTimeout?.(params) ??
          new Error(`Provider error body timed out after ${params.timeoutMs}ms`),
      ),
  }).catch((error: unknown) => {
    options?.signal?.throwIfAborted();
    if (error instanceof ProviderErrorBodyTimeout) {
      throw error.timeoutError;
    }
    if (error instanceof Error && error.name === "TimeoutError") {
      throw error;
    }
    return undefined;
  });
  options?.signal?.throwIfAborted();
  const rawRequestId = extractProviderRequestId(response);
  const requestId =
    rawRequestId && options?.requestHeaders
      ? redactProviderResponseErrorText(rawRequestId, options.requestHeaders)
      : rawRequestId;
  const rawBody = trimToUndefined(prefix?.text);
  const retryAfterSeconds = options?.includeRetryFloor
    ? resolveHttpResponseRetryFloorSeconds({
        headers: response.headers,
        status: response.status,
        bodyText: rawBody,
      })
    : parseRetryAfterHeaderSeconds(response.headers.get("Retry-After"));
  let retryAfterMs =
    retryAfterSeconds === undefined ? undefined : Math.ceil(retryAfterSeconds * 1000);
  if (!rawBody) {
    return { requestId, retryAfterMs };
  }
  if (options?.retryAfterMsFromBody) {
    try {
      const bodyRetryAfterMs = options.retryAfterMsFromBody(rawBody);
      if (
        typeof bodyRetryAfterMs === "number" &&
        Number.isSafeInteger(bodyRetryAfterMs) &&
        bodyRetryAfterMs >= 0
      ) {
        retryAfterMs = Math.max(bodyRetryAfterMs, retryAfterMs ?? 0);
      }
    } catch {
      options.signal?.throwIfAborted();
    }
  }
  const safeBody = options?.requestHeaders
    ? redactProviderResponseErrorText(rawBody, options.requestHeaders, {
        sourceTruncated: prefix?.truncated,
      })
    : rawBody;
  const body = redactProviderErrorBody(safeBody);
  try {
    const metadata = resolveProviderErrorPayloadMetadata(JSON.parse(rawBody), (text) =>
      redactProviderErrorField(text, options?.requestHeaders),
    );
    return {
      detail: (metadata.detail && redactSensitiveText(metadata.detail)) || body,
      code: metadata.code,
      type: metadata.type,
      retryAfterMs,
      body,
      requestId,
    };
  } catch {
    return {
      detail: body,
      body,
      requestId,
      retryAfterMs,
    };
  }
}

export async function extractProviderErrorDetail(response: Response): Promise<string | undefined> {
  return (await extractProviderErrorInfo(response)).detail;
}

export function extractProviderRequestId(response: Response): string | undefined {
  return (
    trimToUndefined(response.headers.get("x-request-id")) ??
    trimToUndefined(response.headers.get("request-id"))
  );
}

export class ProviderHttpError extends Error {
  readonly status: number;
  readonly statusCode: number;
  retryAfterMs?: number;
  readonly code?: string;
  readonly errorCode?: string;
  readonly errorType?: string;
  readonly errorBody?: string;
  readonly requestId?: string;

  constructor(message: string, params: Omit<ProviderHttpErrorInfo, "detail"> & { status: number }) {
    super(message);
    this.name = "ProviderHttpError";
    this.status = params.status;
    this.statusCode = params.status;
    this.code = params.code;
    this.errorCode = params.code;
    this.errorType = params.type;
    this.errorBody = params.body;
    this.requestId = params.requestId;
    this.retryAfterMs = params.retryAfterMs;
  }
}

export function formatProviderHttpErrorMessage(params: {
  label: string;
  status: number;
  detail?: string;
  requestId?: string;
  statusPrefix?: string;
}): string {
  const { label, status, detail, requestId, statusPrefix = "" } = params;
  return (
    `${label} (${statusPrefix}${status})` +
    (detail ? `: ${detail}` : "") +
    (requestId ? ` [request_id=${requestId}]` : "")
  );
}

export async function createProviderHttpError(
  response: Response,
  label: string,
  options?: ProviderHttpErrorOptions,
): Promise<ProviderHttpError> {
  const { detail, ...info } = await extractProviderErrorInfo(response, options);
  const error = new ProviderHttpError(
    formatProviderHttpErrorMessage({
      label,
      status: response.status,
      detail,
      requestId: info.requestId,
      statusPrefix: options?.statusPrefix,
    }),
    {
      status: response.status,
      ...info,
    },
  );
  for (const field of ["code", "errorCode", "errorType"] as const) {
    const value = error[field];
    if (value && redactProviderErrorField(value, options?.requestHeaders) !== value) {
      Object.defineProperty(error, field, { enumerable: false });
      if (field === "code") {
        Object.defineProperty(error, PRIVATE_ERROR_CODE, { value: true });
      }
    }
  }
  return error;
}

export async function assertOkOrThrowProviderError(
  response: Response,
  label: string,
  options?: Omit<ProviderHttpErrorOptions, "statusPrefix">,
): Promise<void> {
  if (response.ok) {
    return;
  }
  throw await createProviderHttpError(response, label, options);
}

export async function assertOkOrThrowHttpError(
  response: Response,
  label: string,
  options?: Omit<ProviderHttpErrorOptions, "statusPrefix">,
): Promise<void> {
  if (response.ok) {
    return;
  }
  throw await createProviderHttpError(response, label, { ...options, statusPrefix: "HTTP " });
}

export async function readProviderJsonResponse<T>(
  response: Response,
  label: string,
  opts?: ProviderResponseReadOptions,
): Promise<T> {
  const bytes = await readProviderResponseBytes(response, label, "JSON", opts);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as T;
  } catch (cause) {
    const error = new Error(
      `${label}: malformed JSON response`,
      opts?.requestHeaders ? undefined : { cause },
    );
    throw opts?.malformedResponseError === undefined
      ? error
      : new Error(opts.malformedResponseError, { cause: error });
  }
}

export async function readProviderJsonObjectResponse(
  response: Response,
  label: string,
  opts?: ProviderResponseReadOptions,
): Promise<Record<string, unknown>> {
  const payload = await readProviderJsonResponse<unknown>(response, label, opts);
  const object = asOptionalRecord(payload);
  if (!object) {
    throw new Error(opts?.malformedResponseError ?? `${label}: malformed JSON response`);
  }
  return object;
}

export async function readProviderJsonArrayFieldResponse(
  response: Response,
  label: string,
  field: string,
  opts?: ProviderResponseReadOptions,
): Promise<unknown[]> {
  const payload = await readProviderJsonObjectResponse(response, label, opts);
  const value = payload[field];
  if (!Array.isArray(value)) {
    throw new Error(`${label}: malformed JSON response`);
  }
  return value;
}

const providerMediaContentTypePattern =
  /^[!#$%&'*+.^_`|~\da-z-]+\/[!#$%&'*+.^_`|~\da-z-]+(?:[ \t]*;(?:[ \t]*[!#$%&'*+.^_`|~\da-z-]+[ \t]*=[ \t]*(?:[!#$%&'*+.^_`|~\da-z-]+|"(?:[\t !#-[\]-~\x80-\xff]|\\[\t !-~\x80-\xff])*"))?)*[ \t]*$/iu;

export function assertProviderBinaryResponseContent(
  response: Response,
  label: string,
  kind = "binary",
): void {
  const rawContentType = response.headers.get("content-type");
  if (rawContentType === null) {
    return;
  }
  const contentType = rawContentType.split(";")[0]?.trim().toLowerCase();
  const requiresMediaFamily = kind === "audio" || kind === "video";
  const unspecifiedMedia =
    contentType === "application/octet-stream" ||
    contentType === "binary/octet-stream" ||
    (kind === "audio" && contentType === "application/ogg");
  if (!contentType && !requiresMediaFamily) {
    return;
  }
  if (
    !contentType ||
    contentType === "application/json" ||
    contentType.endsWith("+json") ||
    contentType.startsWith("text/") ||
    (requiresMediaFamily &&
      (!providerMediaContentTypePattern.test(rawContentType.trim()) ||
        (!unspecifiedMedia && mediaKindFromMime(contentType) !== kind)))
  ) {
    throw new Error(`${label}: malformed ${kind} response`);
  }
}

export async function readProviderBinaryResponse(
  response: Response,
  label: string,
  kind = "binary",
  opts?: ProviderResponseReadOptions,
): Promise<Buffer> {
  try {
    assertProviderBinaryResponseContent(response, label, kind);
  } catch (error) {
    void response.body?.cancel().catch(() => undefined);
    throw error;
  }
  const bytes = await readProviderResponseBytes(response, label, kind, opts);
  if (bytes.byteLength === 0) {
    throw new Error(`${label}: malformed ${kind} response`);
  }
  return bytes;
}
