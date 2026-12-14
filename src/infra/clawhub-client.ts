// Shared ClawHub URL, authentication, and bounded HTTP client.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  parseStrictNonNegativeInteger,
  resolveTimerTimeoutMs,
} from "@openclaw/normalization-core/number-coercion";
import { isStringArray } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { sleepWithAbort } from "./backoff.js";
import { retryClawHubRead } from "./clawhub-retry.js";
import { isTruthyEnvValue } from "./env.js";
import { isErrno } from "./errno.js";
import {
  cancelUnreadResponseBody,
  readResponseTextSnippet,
  readResponseWithLimit,
} from "./http-body.js";
import { fetchWithSsrFGuard, withTrustedEnvProxyGuardedFetchMode } from "./net/fetch-guard.js";
import { ssrfPolicyFromHttpBaseUrlAllowedOrigin } from "./net/ssrf.js";

const DEFAULT_CLAWHUB_URL = "https://clawhub.ai";
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const CLAWHUB_ARCHIVE_MAX_BYTES = 256 * 1024 * 1024;
const CLAWHUB_JSON_MAX_BYTES = 16 * 1024 * 1024;
const CLAWHUB_ERROR_BODY_MAX_BYTES = 8 * 1024;
const CLAWHUB_ERROR_BODY_MAX_CHARS = 400;

export type ClawHubFetchOptions = {
  baseUrl?: string;
  token?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type ClawHubRequestParams = ClawHubFetchOptions & {
  path?: string;
  url?: string;
  method?: "GET" | "POST";
  json?: unknown;
  form?: FormData;
  search?: Record<string, string | undefined>;
  skipAuth?: boolean;
  retryTransientReads?: boolean;
  headers?: Record<string, string>;
};

type ClawHubConfigLike = {
  token?: unknown;
  accessToken?: unknown;
  authToken?: unknown;
  apiToken?: unknown;
  auth?: ClawHubConfigLike | null;
  session?: ClawHubConfigLike | null;
  credentials?: ClawHubConfigLike | null;
  user?: ClawHubConfigLike | null;
};

function resolveClawHubRequestTimeoutMs(timeoutMs: unknown): number {
  return resolveTimerTimeoutMs(timeoutMs, DEFAULT_FETCH_TIMEOUT_MS);
}

export class ClawHubRequestError extends Error {
  readonly status: number;
  readonly requestPath: string;
  readonly responseBody: string;

  constructor(params: { path: string; status: number; body: string }) {
    super(`ClawHub ${params.path} failed (${params.status}): ${params.body}`);
    this.name = "ClawHubRequestError";
    this.status = params.status;
    this.requestPath = params.path;
    this.responseBody = params.body;
  }
}

/** Resolves the configured ClawHub base URL, falling back to the default public host. */
export function resolveClawHubBaseUrl(
  baseUrl?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const envValue =
    normalizeOptionalString(env.OPENCLAW_CLAWHUB_URL) ||
    normalizeOptionalString(env.CLAWHUB_URL) ||
    DEFAULT_CLAWHUB_URL;
  const value = (normalizeOptionalString(baseUrl) || envValue).replace(/\/+$/, "");
  return value || DEFAULT_CLAWHUB_URL;
}

export function resolveClawHubImageUrl(value: string | null | undefined, baseUrl?: string) {
  const normalized = normalizeOptionalString(value);
  if (!normalized) {
    return undefined;
  }
  try {
    const registryUrl = new URL(`${resolveClawHubBaseUrl(baseUrl)}/`);
    const url = new URL(normalized, registryUrl);
    if (
      url.origin !== registryUrl.origin ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !/^\/api\/v1\/skill-icons\/[a-f\d]{64}$/u.test(url.pathname)
    ) {
      return undefined;
    }
    return url.toString();
  } catch {
    return undefined;
  }
}

function extractTokenFromClawHubConfig(value: unknown): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as ClawHubConfigLike;
  return (
    normalizeOptionalString(record.accessToken) ??
    normalizeOptionalString(record.authToken) ??
    normalizeOptionalString(record.apiToken) ??
    normalizeOptionalString(record.token) ??
    extractTokenFromClawHubConfig(record.auth) ??
    extractTokenFromClawHubConfig(record.session) ??
    extractTokenFromClawHubConfig(record.credentials) ??
    extractTokenFromClawHubConfig(record.user)
  );
}

function resolveClawHubConfigPathsIn(configHome: string): string[] {
  return ["clawhub", "clawdhub"].map((directory) =>
    path.join(configHome, directory, "config.json"),
  );
}

function resolveClawHubConfigPaths(): string[] {
  const explicit =
    normalizeOptionalString(process.env.CLAWHUB_CONFIG_PATH) ||
    normalizeOptionalString(process.env.CLAWDHUB_CONFIG_PATH); // legacy misspelling from older clawhub CLI builds; keep for back-compat
  if (explicit) {
    return [explicit];
  }

  const xdgConfigHome = normalizeOptionalString(process.env.XDG_CONFIG_HOME);
  const configHome = xdgConfigHome ?? path.join(os.homedir(), ".config");
  const configPaths = resolveClawHubConfigPathsIn(configHome);

  if (process.platform === "darwin") {
    return [
      ...resolveClawHubConfigPathsIn(path.join(os.homedir(), "Library", "Application Support")),
      ...configPaths,
    ];
  }

  const appData = normalizeOptionalString(process.env.APPDATA);
  if (process.platform === "win32" && !xdgConfigHome && appData) {
    return [...resolveClawHubConfigPathsIn(appData), ...configPaths];
  }

  return configPaths;
}

export async function resolveClawHubAuthToken(
  destination: URL | string,
): Promise<string | undefined> {
  const target = URL.parse(destination.toString());
  const configured = URL.parse(resolveClawHubBaseUrl());
  if (!target || !configured || target.origin !== configured.origin) {
    return undefined;
  }
  const envToken =
    normalizeOptionalString(process.env.CLAWHUB_TOKEN) ||
    normalizeOptionalString(process.env.CLAWHUB_AUTH_TOKEN);
  if (envToken) {
    return envToken;
  }

  for (const configPath of resolveClawHubConfigPaths()) {
    try {
      const raw = await fs.readFile(configPath, "utf8");
      return extractTokenFromClawHubConfig(JSON.parse(raw));
    } catch (error) {
      if (!isErrno(error) || error.code !== "ENOENT") {
        // Parser errors can include token bytes; keep this warning content-free.
        console.warn(
          "ClawHub sign-in configuration could not be loaded; repair it or sign in again. Continuing without a saved token.",
        );
        return undefined;
      }
    }
  }
  return undefined;
}

type ClawHubResponse = Awaited<ReturnType<typeof requestClawHub>>;

async function requestClawHub(params: ClawHubRequestParams) {
  // Reads without their own lifetime stop with their caller; accepted writes keep theirs.
  const signal = params.signal ?? (params.method === "POST" ? undefined : getAsyncWorkSignal());
  signal?.throwIfAborted();
  if (params.json !== undefined && params.form !== undefined) {
    throw new Error("ClawHub requests cannot contain both JSON and multipart bodies");
  }
  const baseUrl = resolveClawHubBaseUrl(params.baseUrl);
  let url: URL;
  if (params.url) {
    url = new URL(params.url, `${baseUrl}/`);
  } else {
    if (!params.path) {
      throw new Error("ClawHub request path is required");
    }
    url = new URL(`${baseUrl}/`);
    const basePath = url.pathname.replace(/\/+$/, "");
    const requestPath = params.path.startsWith("/") ? params.path : `/${params.path}`;
    url.pathname = `${basePath}${requestPath}`;
  }
  for (const [key, value] of Object.entries(params.search ?? {})) {
    if (!value) {
      continue;
    }
    url.searchParams.set(key, value);
  }
  const token = params.skipAuth
    ? undefined
    : normalizeOptionalString(params.token) || (await resolveClawHubAuthToken(url));
  if (token) {
    registerSecretValueForRedaction(token);
  }
  const timeoutMs = resolveClawHubRequestTimeoutMs(params.timeoutMs);
  const headers = {
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(params.json === undefined ? {} : { "Content-Type": "application/json" }),
    ...params.headers,
  };
  const init: RequestInit = {};
  if (params.method) {
    init.method = params.method;
  }
  if (Object.keys(headers).length > 0) {
    init.headers = headers;
  }
  if (params.json !== undefined) {
    init.body = JSON.stringify(params.json);
  } else if (params.form !== undefined) {
    init.body = params.form;
  }
  const request = async () => {
    signal?.throwIfAborted();
    const controller = new AbortController();
    // Fetch rejects with the abort reason; preserve timeout classification for read retries.
    const timeoutError = Object.assign(
      new Error(`ClawHub request timed out after ${timeoutMs}ms`),
      { code: "ETIMEDOUT" },
    );
    let timeout: ReturnType<typeof setTimeout> | undefined = setTimeout(
      () => controller.abort(timeoutError),
      timeoutMs,
    );
    // Successful archives keep only their chunk-idle timeout while streaming.
    const releaseDeadline = () => {
      clearTimeout(timeout);
      timeout = undefined;
    };
    try {
      // Only the operator-configured base origin may be private (self-hosted registries).
      // Resolver URLs and every redirect hop elsewhere must reach public addresses.
      const { response, release } = await fetchWithSsrFGuard(
        withTrustedEnvProxyGuardedFetchMode({
          url: url.toString(),
          init,
          signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
          policy: ssrfPolicyFromHttpBaseUrlAllowedOrigin(baseUrl),
          auditContext: "clawhub",
        }),
      );
      return { response, url, hasToken: Boolean(token), releaseDeadline, release };
    } catch (error) {
      releaseDeadline();
      throw error;
    }
  };

  // A write may have committed before its response failed, so only replay
  // idempotent reads across transient ClawHub transport failures.
  if ((params.method ?? "GET") !== "GET" || params.retryTransientReads === false) {
    return await request();
  }
  return await retryClawHubRead(request, {
    sleep: signal ? (ms) => sleepWithAbort(ms, signal) : undefined,
    disposeRetry: async ({ response, releaseDeadline, release }) => {
      releaseDeadline();
      await cancelUnreadResponseBody(response);
      await release();
    },
  });
}

export async function withClawHubResponse<T>(
  params: ClawHubRequestParams,
  consume: (result: ClawHubResponse) => Promise<T>,
): Promise<T> {
  const result = await requestClawHub(params);
  try {
    // Body failures must not replay a request that already returned headers.
    return await consume(result);
  } finally {
    result.releaseDeadline();
    // Cancel before release: the guard's release aborts, which would error the unread body.
    await cancelUnreadResponseBody(result.response);
    await result.release();
  }
}

async function readErrorBody(response: Response, timeoutMs?: number): Promise<string> {
  try {
    const snippet = await readResponseTextSnippet(response, {
      maxBytes: CLAWHUB_ERROR_BODY_MAX_BYTES,
      maxChars: CLAWHUB_ERROR_BODY_MAX_CHARS,
      chunkTimeoutMs: resolveClawHubRequestTimeoutMs(timeoutMs),
    });
    return snippet || response.statusText || `HTTP ${response.status}`;
  } catch {
    return response.statusText || `HTTP ${response.status}`;
  }
}

export async function createClawHubError(
  response: Response,
  url: URL,
  hasToken: boolean,
  timeoutMs?: number,
): Promise<ClawHubRequestError> {
  let body = await readErrorBody(response, timeoutMs);
  if (response.status === 429) {
    const headers = response.headers;
    const resetSeconds =
      parseRateLimitDeltaSeconds(headers.get("RateLimit-Reset")) ??
      parseRateLimitDeltaSeconds(headers.get("Retry-After"));
    const segments: string[] = [];
    if (resetSeconds !== undefined) {
      segments.push(`(resets in ${resetSeconds}s)`);
    }
    if (!hasToken) {
      segments.push("Sign in for higher rate limits.");
    }
    const suffix = segments.join(" ");
    if (suffix) {
      body = `${body} ${suffix}`;
    }
  }
  return new ClawHubRequestError({
    path: url.pathname,
    status: response.status,
    body,
  });
}

function parseRateLimitDeltaSeconds(value: string | null): number | undefined {
  const normalized = normalizeOptionalString(value);
  if (!normalized || !/^\d+$/.test(normalized)) {
    return undefined;
  }
  return parseStrictNonNegativeInteger(normalized);
}

// Successful ClawHub payloads must reject malformed UTF-8 so replacement
// characters never pass validation or enter persistent caches.
export function decodeClawHubResponseBody(buffer: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
}

export async function fetchClawHubJson<T>(
  params: ClawHubRequestParams & { maxResponseBytes?: number },
): Promise<T> {
  return await withClawHubResponse(params, async ({ response, url, hasToken }) => {
    if (!response.ok) {
      throw await createClawHubError(response, url, hasToken, params.timeoutMs);
    }
    return parseClawHubJsonBody<T>(response, url, params.timeoutMs, params.maxResponseBytes);
  });
}

export async function parseClawHubJsonBody<T>(
  response: Response,
  url: URL,
  timeoutMs?: number,
  maxResponseBytes = CLAWHUB_JSON_MAX_BYTES,
): Promise<T> {
  const buffer = await readResponseWithLimit(response, maxResponseBytes, {
    chunkTimeoutMs: resolveClawHubRequestTimeoutMs(timeoutMs),
    onOverflow: ({ size, maxBytes }) =>
      new Error(
        `ClawHub ${url.pathname} response exceeded ${maxBytes} bytes (${size} bytes received)`,
      ),
    onIdleTimeout: ({ chunkTimeoutMs }) =>
      new Error(`ClawHub ${url.pathname} response stalled after ${chunkTimeoutMs}ms`),
  });
  try {
    return JSON.parse(decodeClawHubResponseBody(buffer)) as T;
  } catch (cause) {
    throw new Error(`ClawHub ${url.pathname} returned malformed JSON`, { cause });
  }
}

export async function readClawHubBytes(params: {
  response: Response;
  maxBytes?: number;
  timeoutMs?: number;
  resourceLabel: string;
}): Promise<Uint8Array> {
  const timeoutMs = resolveClawHubRequestTimeoutMs(params.timeoutMs);
  const maxBytes = params.maxBytes ?? CLAWHUB_ARCHIVE_MAX_BYTES;
  const contentEncoding = normalizeOptionalString(params.response.headers.get("content-encoding"));
  const declaredSize =
    !contentEncoding || contentEncoding.toLowerCase() === "identity"
      ? parseStrictNonNegativeInteger(params.response.headers.get("content-length"))
      : undefined;
  if (declaredSize !== undefined && declaredSize > maxBytes) {
    // Fetch may decode encoded bodies while retaining their wire length, so
    // only identity lengths can safely short-circuit the decoded stream cap.
    await params.response.body?.cancel().catch(() => undefined);
    throw createClawHubBodyLimitError(params.resourceLabel, declaredSize, maxBytes, "declared");
  }
  return await readResponseWithLimit(params.response, maxBytes, {
    chunkTimeoutMs: timeoutMs,
    onOverflow: ({ size, maxBytes: limitBytes }) =>
      createClawHubBodyLimitError(params.resourceLabel, size, limitBytes),
    onIdleTimeout: ({ chunkTimeoutMs }) =>
      new Error(`ClawHub ${params.resourceLabel} body stalled after ${chunkTimeoutMs}ms`),
  });
}

function createClawHubBodyLimitError(
  resourceLabel: string,
  size: number,
  maxBytes: number,
  measurement: "declared" | "received" = "received",
): Error {
  return new Error(
    `ClawHub ${resourceLabel} exceeded ${maxBytes} bytes (${size} bytes ${measurement})`,
  );
}

export function readClawHubStringField(
  source: Record<string, unknown>,
  field: string,
  context: string,
): string | null | undefined {
  const value = source[field];
  if (value === undefined || value === null || typeof value === "string") {
    return value;
  }
  throw new Error(`Malformed ClawHub ${context}: expected ${field} to be a string or null.`);
}

/** Validate optional strings, omitting absent, null, and empty values. */
export function readClawHubNonEmptyStringFields<T extends string>(
  source: Record<string, unknown>,
  fields: readonly T[],
  context: string,
): Partial<Record<T, string>> {
  const result: Partial<Record<T, string>> = {};
  for (const field of fields) {
    const value = readClawHubStringField(source, field, context);
    if (value) {
      result[field] = value;
    }
  }
  return result;
}

export function readRequiredClawHubBooleanField(
  source: Record<string, unknown>,
  field: string,
  context: string,
): boolean {
  const value = source[field];
  if (typeof value === "boolean") {
    return value;
  }
  throw new Error(`Malformed ClawHub ${context}: expected ${field} to be a boolean.`);
}

export function readRequiredClawHubStringArrayField(
  source: Record<string, unknown>,
  field: string,
  context: string,
): string[] {
  const value = source[field];
  if (isStringArray(value)) {
    return value;
  }
  throw new Error(`Malformed ClawHub ${context}: expected ${field} to be a string array.`);
}

export function readRequiredClawHubStringField(
  source: Record<string, unknown>,
  field: string,
  context: string,
): string {
  const value = source[field];
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  throw new Error(`Malformed ClawHub ${context}: expected ${field} to be a non-empty string.`);
}

export function readRequiredClawHubNumberField(
  source: Record<string, unknown>,
  field: string,
  context: string,
): number {
  const value = source[field];
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  throw new Error(`Malformed ClawHub ${context}: expected ${field} to be a number.`);
}

export function readClawHubBooleanField(
  source: Record<string, unknown>,
  field: string,
  context: string,
): boolean | undefined {
  return source[field] === undefined
    ? undefined
    : readRequiredClawHubBooleanField(source, field, context);
}

export function readClawHubStringArrayField(
  source: Record<string, unknown>,
  field: string,
  context: string,
): string[] | undefined {
  return source[field] === undefined
    ? undefined
    : readRequiredClawHubStringArrayField(source, field, context);
}

export function isDefaultClawHubBaseUrl(baseUrl?: string): boolean {
  return resolveClawHubBaseUrl(baseUrl) === resolveClawHubBaseUrl(DEFAULT_CLAWHUB_URL);
}

export function isClawHubTelemetryDisabled(): boolean {
  const raw =
    normalizeOptionalString(process.env.CLAWHUB_DISABLE_TELEMETRY) ??
    normalizeOptionalString(process.env.CLAWDHUB_DISABLE_TELEMETRY);
  if (!raw) {
    return false;
  }
  return isTruthyEnvValue(raw);
}
