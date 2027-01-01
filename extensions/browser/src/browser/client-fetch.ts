import { parseBrowserHttpUrl } from "openclaw/plugin-sdk/browser-cdp";
import { extractErrorCode, formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import { readRuntimeConfig as getRuntimeConfig } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { formatCliCommand } from "openclaw/plugin-sdk/setup-tools";
import { fetchWithSsrFGuard, isLoopbackHost } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  normalizeOptionalString,
  normalizeLowercaseStringOrEmpty,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { withTimeout } from "../sdk-node-runtime.js";
import { getBridgeAuthForPort } from "./bridge-auth-registry.js";
import { resolveBrowserConfig, resolveProfile } from "./config.js";
import { resolveBrowserControlAuth } from "./control-auth.js";
import {
  BROWSER_ACT_ERROR_CODES,
  BrowserControlUnavailableError,
  parseBrowserErrorPayload,
  type BrowserActErrorCode,
  type BrowserErrorPayload,
  type BrowserErrorMetadata,
  type BrowserNoDisplayErrorDetails,
} from "./errors.js";
import { resolveBrowserRateLimitMessage } from "./rate-limit-message.js";
import { getBrowserRequestScope } from "./request-scope.js";

export class BrowserServiceError extends Error {
  readonly status?: number;
  readonly code?: BrowserActErrorCode;
  readonly reason?: BrowserErrorMetadata["reason"];
  readonly details?: BrowserNoDisplayErrorDetails;

  constructor(message: string, metadata?: BrowserErrorPayload, status?: number) {
    super(message);
    this.name = "BrowserServiceError";
    this.status = status;
    this.code = metadata?.code;
    this.reason = metadata && "reason" in metadata ? metadata.reason : undefined;
    this.details = metadata && "details" in metadata ? metadata.details : undefined;
  }
}

function browserServiceErrorFromPayload(
  value: unknown,
  fallback: string,
  status?: number,
): BrowserServiceError {
  const parsed = parseBrowserErrorPayload(value);
  const message = parsed?.error ?? fallback;
  const modelHint =
    parsed?.code === BROWSER_ACT_ERROR_CODES.operationFailed && status !== 401
      ? undefined
      : resolveBrowserServiceModelHint(message, status);
  return new BrowserServiceError(
    modelHint ? appendBrowserToolModelHint(message, modelHint) : message,
    parsed ?? undefined,
    status,
  );
}

function isAbsoluteHttp(url: string): boolean {
  return /^https?:\/\//i.test(url.trim());
}

function withLoopbackBrowserAuth(
  url: string,
  init: (RequestInit & { timeoutMs?: number }) | undefined,
): RequestInit & { timeoutMs?: number } {
  const headers = new Headers(init?.headers ?? {});
  if (
    headers.has("authorization") ||
    headers.has("x-openclaw-password") ||
    !isLoopbackHost(URL.parse(url)?.hostname ?? "")
  ) {
    return { ...init, headers };
  }

  for (const resolveAuth of [
    () => getBridgeAuthForPort(parseBrowserHttpUrl(url, "browser control URL").port),
    () => resolveBrowserControlAuth(getRuntimeConfig()),
  ]) {
    try {
      const auth = resolveAuth();
      if (auth?.token) {
        headers.set("Authorization", `Bearer ${auth.token}`);
      } else if (auth?.password) {
        headers.set("x-openclaw-password", auth.password);
      } else {
        continue;
      }
      return { ...init, headers };
    } catch {}
  }

  return { ...init, headers };
}

const BROWSER_TOOL_PERSISTENT_MODEL_HINT =
  "Do NOT retry the browser tool — it will keep failing. " +
  "Use an alternative approach or inform the user that the browser is currently unavailable.";
const BROWSER_TOOL_TRANSIENT_MODEL_HINT =
  "This may be a transient browser error. Retry the browser tool once. " +
  "If the same error persists, use an alternative approach or inform the user that the browser is currently unavailable.";

const BROWSER_TOOL_TIMEOUT_MODEL_HINT =
  "The operation may still be running or may have finished. Check the page state before repeating it. If the action accepts timeoutMs, increase it to allow a longer wait.";

const BROWSER_TRANSIENT_NETWORK_ERROR_RE =
  /\b(?:ECONNRESET|ECONNABORTED|ENETRESET|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|UND_ERR_(?:CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET))\b|fetch failed|network error|other side closed|socket (?:hang up|terminated)|connection (?:reset|aborted|timed out)/i;
const BROWSER_CONNECTION_REFUSED_RE = /\bECONNREFUSED\b|connection refused/i;
const BROWSER_PERSISTENT_FAILURE_RE =
  /browser control (?:is )?(?:disabled|not enabled)|invalid (?:auth|authentication|credentials|password|token)|authentication (?:failed|required)|unauthorized/i;

const BROWSER_ERROR_BODY_LIMIT_BYTES = 16 * 1024;
const BROWSER_SUCCESS_BODY_LIMIT_BYTES = 32 * 1024 * 1024;

function decodeBrowserControlResponseUtf8(body: Uint8Array, status: number): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    throw browserServiceErrorFromPayload(
      undefined,
      `Browser control response was not valid UTF-8 (HTTP ${status})`,
      status,
    );
  }
}

function resolveBrowserFetchOperatorHint(url: string): string {
  if (isAbsoluteHttp(url)) {
    return "If this is a sandboxed session, check that the sandbox browser is running.";
  }
  try {
    const cfg = getRuntimeConfig();
    const resolved = resolveBrowserConfig(cfg?.browser, cfg);
    const parsed = new URL(url, "http://localhost");
    const requestedProfile = parsed.searchParams.get("profile")?.trim();
    const profile = resolveProfile(resolved, requestedProfile || resolved.defaultProfile);
    if (
      profile &&
      (profile.driver !== "openclaw" || !profile.cdpIsLoopback || profile.attachOnly)
    ) {
      return (
        "The browser profile is external to OpenClaw; make sure its browser/CDP endpoint " +
        "is running and reachable. Restarting the OpenClaw gateway will not launch it."
      );
    }
  } catch {}
  return `Run \`${formatCliCommand("openclaw browser doctor")}\` and check the Gateway logs.`;
}

function resolveBrowserTimeoutHint(url: string): string {
  return `${BROWSER_TOOL_TIMEOUT_MODEL_HINT} If every browser request times out: ${resolveBrowserFetchOperatorHint(url)}`;
}

function normalizeErrorMessage(err: unknown): string {
  const message = err instanceof Error ? normalizeOptionalString(err.message) : undefined;
  if (message) {
    return message;
  }
  return String(err);
}

function appendBrowserToolModelHint(message: string, hint: string): string {
  const messageWithoutHints = message
    .replaceAll(BROWSER_TOOL_TIMEOUT_MODEL_HINT, "")
    .replaceAll(BROWSER_TOOL_PERSISTENT_MODEL_HINT, "")
    .replaceAll(BROWSER_TOOL_TRANSIENT_MODEL_HINT, "")
    .trim();
  return `${messageWithoutHints} ${hint}`;
}

type BrowserFetchFailureKind =
  | "timeout"
  | "aborted"
  | "transient-network"
  | "connection-refused"
  | "persistent";

function classifyBrowserFetchFailure(err: unknown): BrowserFetchFailureKind {
  const directCode = extractErrorCode(err);
  const formatted = formatErrorMessage(err);
  const detail = directCode ? `${formatted} | ${directCode}` : formatted;
  const detailLower = normalizeLowercaseStringOrEmpty(detail);
  const nameLower = err instanceof Error ? normalizeLowercaseStringOrEmpty(err.name) : "";
  if (nameLower === "aborterror") {
    return "aborted";
  }
  if (BROWSER_CONNECTION_REFUSED_RE.test(detail)) {
    return "connection-refused";
  }
  if (BROWSER_PERSISTENT_FAILURE_RE.test(detail)) {
    return "persistent";
  }
  const looksLikeTimeout =
    nameLower.includes("timeout") ||
    detailLower.includes("timed out") ||
    detailLower.includes("timeout");
  if (looksLikeTimeout) {
    return "timeout";
  }
  if (BROWSER_TRANSIENT_NETWORK_ERROR_RE.test(detail)) {
    return "transient-network";
  }
  const looksLikeAbort =
    detailLower.includes("abort") ||
    detailLower.includes("cancelled") ||
    detailLower.includes("canceled");
  return looksLikeAbort ? "aborted" : "persistent";
}

function resolveBrowserServiceModelHint(
  message: string,
  status: number | undefined,
): string | undefined {
  if (message.includes(BROWSER_TOOL_TIMEOUT_MODEL_HINT)) {
    return undefined;
  }
  if (message.includes(BROWSER_TOOL_PERSISTENT_MODEL_HINT)) {
    return BROWSER_TOOL_PERSISTENT_MODEL_HINT;
  }
  if (message.includes(BROWSER_TOOL_TRANSIENT_MODEL_HINT)) {
    return BROWSER_TOOL_TRANSIENT_MODEL_HINT;
  }
  if (
    status === 401 ||
    BROWSER_CONNECTION_REFUSED_RE.test(message) ||
    BROWSER_PERSISTENT_FAILURE_RE.test(message)
  ) {
    return BROWSER_TOOL_PERSISTENT_MODEL_HINT;
  }
  if (status === 408 || status === 504) {
    return BROWSER_TOOL_TIMEOUT_MODEL_HINT;
  }
  if (status === undefined || status < 500 || status > 599) {
    return undefined;
  }
  const kind = classifyBrowserFetchFailure(new Error(message));
  return kind === "persistent" ? undefined : resolveBrowserToolModelHint(kind);
}

function resolveBrowserToolModelHint(kind: BrowserFetchFailureKind): string | undefined {
  if (kind === "timeout") {
    return BROWSER_TOOL_TIMEOUT_MODEL_HINT;
  }
  if (kind === "transient-network") {
    return BROWSER_TOOL_TRANSIENT_MODEL_HINT;
  }
  return kind === "aborted" ? undefined : BROWSER_TOOL_PERSISTENT_MODEL_HINT;
}

function discardResponseBody(res: Response): void {
  void res.body?.cancel().catch(() => undefined);
}

function enhanceDispatcherPathError(url: string, err: unknown): Error {
  const msg = normalizeErrorMessage(err);
  const kind = classifyBrowserFetchFailure(err);
  const operatorHint = resolveBrowserFetchOperatorHint(url);
  const modelHint = resolveBrowserToolModelHint(kind);
  if (msg.includes(BROWSER_TOOL_TIMEOUT_MODEL_HINT)) {
    return new Error(msg, err instanceof Error ? { cause: err } : undefined);
  }
  const suffix =
    kind === "timeout"
      ? resolveBrowserTimeoutHint(url)
      : modelHint
        ? `${operatorHint} ${modelHint}`
        : operatorHint;
  const normalized = msg.endsWith(".") ? msg : `${msg}.`;
  return new Error(`${normalized} ${suffix}`, err instanceof Error ? { cause: err } : undefined);
}

function enhanceBrowserFetchError(
  url: string,
  err: unknown,
  timeoutMs: number,
  unavailableKind?: "timeout" | "transient-network" | "connection-refused",
): Error {
  const operatorHint = resolveBrowserFetchOperatorHint(url);
  const msg = normalizeErrorMessage(err);
  const kind = unavailableKind ?? classifyBrowserFetchFailure(err);
  let message: string;
  if (kind === "timeout") {
    message = `Browser control request timed out after ${timeoutMs}ms. ${resolveBrowserTimeoutHint(url)}`;
  } else if (kind === "aborted") {
    message = `Browser control request was cancelled. ${operatorHint}`;
  } else if (kind === "transient-network") {
    message = `Can't reach the OpenClaw browser control service. ${operatorHint} (${msg}) ${BROWSER_TOOL_TRANSIENT_MODEL_HINT}`;
  } else {
    message = appendBrowserToolModelHint(
      `Can't reach the OpenClaw browser control service. ${operatorHint} (${msg})`,
      BROWSER_TOOL_PERSISTENT_MODEL_HINT,
    );
  }
  const ErrorType = unavailableKind ? BrowserControlUnavailableError : Error;
  return new ErrorType(message, err instanceof Error ? { cause: err } : undefined);
}

async function fetchHttpJson<T>(
  url: string,
  init: RequestInit & { timeoutMs: number },
): Promise<T> {
  const { timeoutMs } = init;
  let release: (() => Promise<void>) | undefined;
  try {
    const guarded = await fetchWithSsrFGuard({
      url,
      init,
      timeoutMs,
      policy: { allowPrivateNetwork: true },
      auditContext: "browser-control-client",
    }).catch((err: unknown) => {
      const kind = classifyBrowserFetchFailure(err);
      if (
        !init.signal?.aborted &&
        (kind === "timeout" || kind === "transient-network" || kind === "connection-refused")
      ) {
        throw enhanceBrowserFetchError(url, err, timeoutMs, kind);
      }
      throw err;
    });
    release = guarded.release;
    const res = guarded.response;
    if (!res.ok) {
      if (res.status === 429) {
        discardResponseBody(res);
        throw new BrowserServiceError(
          resolveBrowserRateLimitMessage(url, res.headers.get("retry-after")),
          undefined,
          res.status,
        );
      }
      const body = await readResponseWithLimit(res, BROWSER_ERROR_BODY_LIMIT_BYTES).catch(
        () => undefined,
      );
      const text = body ? decodeBrowserControlResponseUtf8(body, res.status) : "";
      let parsed: unknown;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {}
      }
      throw browserServiceErrorFromPayload(parsed, text || `HTTP ${res.status}`, res.status);
    }
    const body = await readResponseWithLimit(res, BROWSER_SUCCESS_BODY_LIMIT_BYTES, {
      onOverflow: ({ maxBytes }) =>
        new BrowserServiceError(`Browser control response exceeded ${maxBytes} bytes`),
    });
    return JSON.parse(decodeBrowserControlResponseUtf8(body, res.status)) as T;
  } finally {
    await release?.();
  }
}

export async function fetchBrowserJson<T>(
  url: string,
  init?: RequestInit & { timeoutMs?: number; timeoutSource?: "inferred" },
): Promise<T> {
  const timeoutMs = resolveTimerTimeoutMs(
    init?.timeoutMs,
    resolveTimeoutMs("plugin.browser.client.fetch", 5000),
  );
  const scope = getBrowserRequestScope();
  let isDispatcherPath = false;
  try {
    if (isAbsoluteHttp(url)) {
      if (scope?.managedOnly) {
        throw new Error("Dashboard browser requests must stay on the local managed browser");
      }
      const httpInit = withLoopbackBrowserAuth(url, init);
      return await fetchHttpJson<T>(url, { ...httpInit, timeoutMs });
    }
    isDispatcherPath = true;
    const { dispatchBrowserControlRequest } = await import("./local-dispatch.runtime.js");
    const parsed = new URL(url, "http://localhost");
    const query: Record<string, unknown> = {};
    for (const [key, value] of parsed.searchParams.entries()) {
      query[key] = value;
    }
    if (init?.timeoutSource === "inferred") {
      query.timeoutSource = init.timeoutSource;
    }
    if (scope?.managedOnly) {
      query.managedOnly = true;
    }
    let body = init?.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {}
    }

    const result = await withTimeout(
      (signal) =>
        dispatchBrowserControlRequest({
          method:
            init?.method?.toUpperCase() === "DELETE"
              ? "DELETE"
              : init?.method?.toUpperCase() === "POST"
                ? "POST"
                : "GET",
          path: parsed.pathname,
          query,
          body,
          signal,
          ...(scope ? { assertCurrent: scope.assertCurrent } : {}),
        }),
      timeoutMs,
      "Browser request",
      scope?.toolTab
        ? AbortSignal.any(
            init?.signal ? [scope.toolTab.signal, init.signal] : [scope.toolTab.signal],
          )
        : init?.signal,
    );
    scope?.toolTab?.signal.throwIfAborted();

    if (result.status >= 400) {
      if (result.status === 429) {
        throw new BrowserServiceError(
          resolveBrowserRateLimitMessage(url),
          undefined,
          result.status,
        );
      }
      throw browserServiceErrorFromPayload(result.body, `HTTP ${result.status}`, result.status);
    }
    return result.body as T;
  } catch (err) {
    if (err instanceof BrowserServiceError || err instanceof BrowserControlUnavailableError) {
      throw err;
    }
    if (isDispatcherPath) {
      throw enhanceDispatcherPathError(url, err);
    }
    throw enhanceBrowserFetchError(url, err, timeoutMs);
  }
}
