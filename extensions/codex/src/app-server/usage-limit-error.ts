import {
  AgentHarnessModelRequestPolicyError,
  AgentHarnessRuntimeUpdateRequiredError,
  embeddedAgentLog,
  formatErrorMessage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { markAuthProfileBlockedUntil } from "openclaw/plugin-sdk/agent-runtime";
import { readStringField as readString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import { CODEX_CONTROL_METHODS } from "./capabilities.js";
import type { CodexAppServerClient } from "./client.js";
import { resolveMacOSDesktopCodexAppPathCandidates } from "./desktop-app-paths.js";
import {
  CODEX_INFERENCE_MODEL_AUTHORIZATION_MESSAGE,
  CODEX_INFERENCE_OWNER_AUTHORIZATION_MESSAGE,
} from "./inference-dispatch.js";
import { hasCodexLocalAuthorizationRefusal } from "./local-authorization-refusals.js";
import { isJsonObject, type CodexServerNotification, type JsonValue } from "./protocol.js";
import {
  readCodexRateLimitsRevision,
  readRecentCodexRateLimits,
  rememberCodexRateLimitsRead,
} from "./rate-limit-cache.js";
import {
  formatCodexUsageLimitErrorMessage,
  readCodexRateLimitReachedType,
  resolveCodexUsageLimitResetAtMs,
  shouldRefreshCodexRateLimitsForUsageLimitMessage,
} from "./rate-limits.js";
import { CodexAppServerRpcError } from "./rpc-error.js";
import { getSharedCodexAppServerClientState } from "./shared-client-lifecycle.js";

/** The running Codex and who owns updating it, captured from the client that ran the turn. */
export type CodexRuntimeUpdateFacts = {
  serverVersion?: string;
  source?: "global" | "desktop" | "config" | "env" | "remote";
  /** Configured command path, or the desktop app that supplied Codex. */
  command?: string;
};

const runtimeUpdateFactsClients = new WeakMap<CodexRuntimeUpdateFacts, CodexAppServerClient>();

function attachRuntimeClient(
  facts: CodexRuntimeUpdateFacts,
  client: CodexAppServerClient,
): CodexRuntimeUpdateFacts {
  runtimeUpdateFactsClients.set(facts, client);
  return facts;
}

export function readCodexRuntimeUpdateFacts(client: CodexAppServerClient): CodexRuntimeUpdateFacts {
  const start = getSharedCodexAppServerClientState().startMetadata.get(client)?.startOptions;
  const serverVersion = client.getServerVersion();
  if (start && start.transport !== "stdio") {
    return attachRuntimeClient({ serverVersion, source: "remote" }, client);
  }
  // Configured commands win over PATH Codex, so updating global Codex would not help.
  if (start?.commandSource === "config" || start?.commandSource === "env") {
    return attachRuntimeClient(
      { serverVersion, source: start.commandSource, command: start.command },
      client,
    );
  }
  // Desktop-first selection never consults PATH Codex while the desktop app is present.
  const desktopApp =
    start?.commandSource === "resolved-managed"
      ? resolveMacOSDesktopCodexAppPathCandidates().find(
          (candidate) => candidate.appServerCommandPath === start.command,
        )
      : undefined;
  if (desktopApp) {
    return attachRuntimeClient(
      { serverVersion, source: "desktop", command: desktopApp.appName.replace(/\.app$/, "") },
      client,
    );
  }
  return attachRuntimeClient({ serverVersion, source: "global" }, client);
}

function formatCodexUpdateInstruction(facts: CodexRuntimeUpdateFacts): string {
  switch (facts.source) {
    case "remote":
      return "Update the Codex app-server this Gateway connects to, then restart it.";
    case "desktop":
      return `Update the ${facts.command} desktop app, which provides this Codex, then restart the Gateway.`;
    case "config":
      return `Update the Codex at ${facts.command} (set by plugins.entries.codex.config.appServer.command), then restart the Gateway.`;
    case "env":
      return `Update the Codex at ${facts.command} (set by OPENCLAW_CODEX_APP_SERVER_BIN), then restart the Gateway.`;
    default:
      return 'Update your global Codex with "npm i -g @openai/codex", then restart the Gateway.';
  }
}

const CODEX_USAGE_LIMIT_RATE_LIMIT_REFRESH_TIMEOUT_MS = 5_000;

type CodexUsageLimitErrorSource = {
  message?: string | null;
  codexErrorInfo?: JsonValue | null;
  rateLimits?: JsonValue;
  rateLimitsTrustedForProfile?: boolean;
};

type CodexUsageLimitErrorResult = {
  message: string;
  promptError: Error;
  rateLimitsForProfile?: JsonValue;
};

// HTTP 429 alone is not subscription exhaustion and must not inherit its reset cooldown.
// `code` is Codex's typed rateLimitReachedType; the OpenAI provider classifies it.
export class CodexUsageLimitPromptError extends Error {
  readonly status = 429;

  constructor(
    message: string,
    readonly nativeMessage?: string | null,
    readonly code?: string,
  ) {
    super(message);
  }
}

export function buildCodexPromptErrorRuntime(
  client: CodexAppServerClient,
  params: { model: string; threadId?: string; turnId?: string },
) {
  const codexRuntime = readCodexRuntimeUpdateFacts(client);
  return {
    model: params.model,
    ...codexRuntime,
    codexRuntime,
    ...(params.threadId ? { threadId: params.threadId } : {}),
    ...(params.turnId ? { turnId: params.turnId } : {}),
    hasLocalAuthorizationRefusal: (message: string) =>
      hasCodexLocalAuthorizationRefusal(client, {
        message,
        ...(params.threadId ? { threadId: params.threadId } : {}),
        ...(params.turnId ? { turnId: params.turnId } : {}),
      }),
  };
}

export function resolveCodexPromptError(
  source: Pick<CodexUsageLimitErrorSource, "message" | "codexErrorInfo" | "rateLimits">,
  runtime: {
    model: string;
    codexRuntime?: CodexRuntimeUpdateFacts;
    threadId?: string;
    turnId?: string;
    hasLocalAuthorizationRefusal?: (expectedMessage: string) => boolean;
  } & CodexRuntimeUpdateFacts,
): string | Error | undefined {
  const usageLimitMessage = formatCodexUsageLimitErrorMessage(source);
  if (usageLimitMessage) {
    return new CodexUsageLimitPromptError(
      usageLimitMessage,
      source.message,
      readCodexRateLimitReachedType(source.rateLimits),
    );
  }
  // Native retry exhaustion is not a permanent model/configuration failure.
  // Preserve the provider facts before terminal projection drops the native envelope.
  const info = source.codexErrorInfo;
  let status =
    info === "rateLimitExceeded"
      ? 429
      : info === "serverOverloaded"
        ? 503
        : info === "internalServerError"
          ? 500
          : undefined;
  if (isJsonObject(info)) {
    for (const variant of [
      "httpConnectionFailed",
      "responseStreamConnectionFailed",
      "responseStreamDisconnected",
      "responseTooManyFailedAttempts",
    ]) {
      const detail = info[variant];
      if (isJsonObject(detail) && typeof detail.httpStatusCode === "number") {
        status = detail.httpStatusCode;
        break;
      }
    }
  }
  const singleHttp403Variant =
    isJsonObject(info) && Object.keys(info).length === 1 && status === 403;
  if (
    singleHttp403Variant &&
    ((isJsonObject(info.httpConnectionFailed) && isRequestPolicyDenial(source.message)) ||
      isLocalCodexAuthorizationDenial(
        source.message,
        runtime.hasLocalAuthorizationRefusal ??
          (() => {
            const client =
              runtimeUpdateFactsClients.get(runtime) ??
              (runtime.codexRuntime
                ? runtimeUpdateFactsClients.get(runtime.codexRuntime)
                : undefined);
            return client
              ? (expectedMessage: string) =>
                  hasCodexLocalAuthorizationRefusal(client, {
                    message: expectedMessage,
                    threadId: runtime.threadId,
                    turnId: runtime.turnId,
                  })
              : undefined;
          })(),
      ))
  ) {
    return new AgentHarnessModelRequestPolicyError();
  }
  if (isChatGptModelVersionError(source.message, info)) {
    const version = runtime.serverVersion ? ` than ${runtime.serverVersion}` : "";
    embeddedAgentLog.warn("codex app-server model requires a newer Codex", {
      ...runtime,
      nativeMessage: source.message,
    });
    return Object.assign(
      new AgentHarnessRuntimeUpdateRequiredError(
        `${runtime.model} needs a newer Codex${version}. ${formatCodexUpdateInstruction(runtime)} Or choose another model.`,
      ),
      { nativeMessage: source.message, ...(status === undefined ? {} : { status }) },
    );
  }
  return status === undefined
    ? (source.message ?? undefined)
    : Object.assign(new Error(source.message ?? "codex app-server error"), {
        status,
        ...(info === "serverOverloaded" ? { code: "OVERLOADED" } : {}),
      });
}

function isChatGptModelVersionError(
  message: string | null | undefined,
  codexErrorInfo: JsonValue | null | undefined,
): boolean {
  const phrase = "not supported when using Codex with a ChatGPT account";
  if (!message?.includes(phrase)) {
    return false;
  }
  // Newer Codex versions preserve the provider code as this protocol variant.
  if (codexErrorInfo === "modelNotFound") {
    return true;
  }
  // Older binaries retain the HTTP response body in their native error text.
  const start = message.indexOf("{");
  const end = message.lastIndexOf("}");
  if (start === -1 || end < start) {
    return false;
  }
  try {
    const body: unknown = JSON.parse(message.slice(start, end + 1));
    return (
      isJsonObject(body) &&
      isJsonObject(body.error) &&
      body.error.code === "model_not_found" &&
      typeof body.error.message === "string" &&
      body.error.message.includes(phrase)
    );
  } catch {
    return false;
  }
}

function isRequestPolicyDenial(message: string | null | undefined): boolean {
  const prefix = "unexpected status 403 Forbidden: ";
  if (!message || message.length > 8_192 || !message.startsWith(prefix)) {
    return false;
  }
  const body = message.slice(prefix.length);
  // Parse one complete object before independently optional native transport metadata.
  for (let end = body.indexOf("}"); end !== -1; end = body.indexOf("}", end + 1)) {
    const suffix = body.slice(end + 1);
    if (
      suffix &&
      !/^, (?:url|cf-ray|request id|auth error|auth error code): [^\r\n]*$/.test(suffix)
    ) {
      continue;
    }
    try {
      const error: unknown = JSON.parse(body.slice(0, end + 1));
      return (
        isJsonObject(error) &&
        error.error === "middleware_denied" &&
        error.reason_code === "request_credential_denied" &&
        error.layer === "l7"
      );
    } catch {
      // A closing brace in a string or nested object is not the end of the envelope.
    }
  }
  return false;
}

const LOCAL_CODEX_AUTHORIZATION_MESSAGES = new Set([
  CODEX_INFERENCE_MODEL_AUTHORIZATION_MESSAGE,
  CODEX_INFERENCE_OWNER_AUTHORIZATION_MESSAGE,
]);

function isLoopbackProxyMetadata(suffix: string): boolean {
  if (!suffix.startsWith(", ") || /[\r\n]/.test(suffix)) {
    return false;
  }
  const fields = suffix.slice(2).split(", ");
  let sawLoopbackUrl = false;
  for (const field of fields) {
    if (field.startsWith("url: ")) {
      if (sawLoopbackUrl) {
        return false;
      }
      try {
        const parsed = new URL(field.slice("url: ".length));
        if (
          (parsed.protocol !== "http:" && parsed.protocol !== "ws:") ||
          (parsed.hostname !== "127.0.0.1" &&
            parsed.hostname !== "[::1]" &&
            parsed.hostname !== "::1") ||
          !parsed.port ||
          parsed.username !== "" ||
          parsed.password !== ""
        ) {
          return false;
        }
        sawLoopbackUrl = true;
      } catch {
        return false;
      }
      continue;
    }
    if (field.startsWith("request id: ") && field.length > "request id: ".length) {
      continue;
    }
    return false;
  }
  return sawLoopbackUrl;
}

function isUrlFreeLocalProxyMetadata(suffix: string): boolean {
  if (!suffix) {
    return true;
  }
  if (!suffix.startsWith(", ") || /[\r\n]/.test(suffix)) {
    return false;
  }
  for (const field of suffix.slice(2).split(", ")) {
    if (field.startsWith("request id: ") && field.length > "request id: ".length) {
      continue;
    }
    return false;
  }
  return true;
}

function isConfirmedLocalAuthorizationSuffix(
  suffix: string,
  expectedMessage: string,
  hasLocalAuthorizationRefusal?: (expectedMessage: string) => boolean,
): boolean {
  const loopback = isLoopbackProxyMetadata(suffix);
  if (!loopback && !isUrlFreeLocalProxyMetadata(suffix)) {
    return false;
  }
  // When the caller supplies host-owned refusal state, require it even for loopback URLs
  // so proxied upstream 403s without edge headers cannot spoof a local refusal, while
  // established WebSocket error frames (which native Codex formats with url: None) still match.
  if (hasLocalAuthorizationRefusal) {
    return hasLocalAuthorizationRefusal(expectedMessage) === true;
  }
  return loopback;
}

function isLocalCodexAuthorizationDenial(
  message: string | null | undefined,
  hasLocalAuthorizationRefusal?: (expectedMessage: string) => boolean,
): boolean {
  const prefix = "unexpected status 403 Forbidden: ";
  if (!message || message.length > 8_192 || !message.startsWith(prefix)) {
    return false;
  }
  const body = message.slice(prefix.length);
  for (const expected of LOCAL_CODEX_AUTHORIZATION_MESSAGES) {
    if (
      body.startsWith(expected) &&
      isConfirmedLocalAuthorizationSuffix(
        body.slice(expected.length),
        expected,
        hasLocalAuthorizationRefusal,
      )
    ) {
      return true;
    }
  }
  for (let end = body.indexOf("}"); end !== -1; end = body.indexOf("}", end + 1)) {
    const suffix = body.slice(end + 1);
    if (!isLoopbackProxyMetadata(suffix) && !isUrlFreeLocalProxyMetadata(suffix)) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(body.slice(0, end + 1));
      if (
        isJsonObject(parsed) &&
        parsed.type === "error" &&
        parsed.status === 403 &&
        isJsonObject(parsed.error) &&
        parsed.error.type === "invalid_request_error" &&
        parsed.error.code === "model_permission_denied" &&
        typeof parsed.error.message === "string" &&
        LOCAL_CODEX_AUTHORIZATION_MESSAGES.has(parsed.error.message) &&
        isConfirmedLocalAuthorizationSuffix(
          suffix,
          parsed.error.message,
          hasLocalAuthorizationRefusal,
        )
      ) {
        return true;
      }
    } catch {
      // A closing brace in a string or nested object is not the end of the envelope.
    }
  }
  return false;
}

export async function markCodexAuthProfileBlockedFromRateLimits(params: {
  params: CodexRunAttemptParams;
  authProfileId?: string;
  rateLimits?: JsonValue;
}): Promise<void> {
  const authProfileId = params.authProfileId?.trim();
  if (!authProfileId || !params.params.authProfileStore) {
    return;
  }
  const blockedUntil = resolveCodexUsageLimitResetAtMs(params.rateLimits);
  if (!blockedUntil) {
    return;
  }
  try {
    await markAuthProfileBlockedUntil({
      store: params.params.authProfileStore,
      profileId: authProfileId,
      blockedUntil,
      source: "codex_rate_limits",
      agentDir: params.params.agentDir,
      runId: params.params.runId,
      modelId: params.params.modelId,
    });
  } catch (error) {
    embeddedAgentLog.debug("failed to mark Codex auth profile blocked from app-server limits", {
      authProfileId,
      error: formatErrorMessage(error),
    });
  }
}

export async function resolveCodexTurnStartError(params: {
  client: CodexAppServerClient;
  model: string;
  error: unknown;
  errorNotification?: CodexServerNotification;
  rateLimitsRevisionBeforeTurnStart?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<CodexUsageLimitErrorResult | undefined> {
  const source = readCodexTurnStartUsageLimitErrorSource(
    params.client,
    params.error,
    params.errorNotification,
    params.rateLimitsRevisionBeforeTurnStart,
  );
  const usageLimit = await refreshCodexUsageLimitError({ ...params, source });
  if (usageLimit) {
    return usageLimit;
  }
  // Startup RPC errors carry the same provider facts as terminal notifications.
  // Normalize them before the generic runner loses the native error envelope.
  const promptError = resolveCodexPromptError(
    source,
    buildCodexPromptErrorRuntime(params.client, { model: params.model }),
  );
  return promptError instanceof Error ? { message: promptError.message, promptError } : undefined;
}

export async function refreshCodexUsageLimitPromptError(params: {
  client: CodexAppServerClient;
  promptError: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<CodexUsageLimitErrorResult | undefined> {
  if (
    !(params.promptError instanceof CodexUsageLimitPromptError) ||
    !shouldRefreshCodexRateLimitsForUsageLimitMessage(params.promptError.message)
  ) {
    return undefined;
  }
  return refreshCodexUsageLimitError({
    ...params,
    source: {
      // Refresh from the native cause, never from our already formatted guidance.
      message: params.promptError.nativeMessage,
      codexErrorInfo: "usageLimitExceeded",
      rateLimits: readRecentCodexRateLimits(params.client),
    },
  });
}

async function refreshCodexUsageLimitError(params: {
  client: CodexAppServerClient;
  source: CodexUsageLimitErrorSource;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<CodexUsageLimitErrorResult | undefined> {
  const initialMessage = formatCodexUsageLimitErrorMessage(params.source);
  const rateLimits = shouldRefreshCodexRateLimitsForUsageLimitMessage(initialMessage)
    ? await readCodexRateLimitsFromAppServerForUsageLimitError(params)
    : undefined;
  const message = rateLimits
    ? (formatCodexUsageLimitErrorMessage({
        ...params.source,
        rateLimits,
        rateLimitsAuthoritative: true,
      }) ?? initialMessage)
    : initialMessage;
  return message
    ? {
        message,
        promptError: new CodexUsageLimitPromptError(
          message,
          params.source.message,
          readCodexRateLimitReachedType(params.source.rateLimits) ??
            readCodexRateLimitReachedType(rateLimits),
        ),
        ...(rateLimits || params.source.rateLimitsTrustedForProfile
          ? { rateLimitsForProfile: rateLimits || params.source.rateLimits }
          : {}),
      }
    : undefined;
}

async function readCodexRateLimitsFromAppServerForUsageLimitError(params: {
  client: CodexAppServerClient;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<JsonValue | undefined> {
  if (params.signal?.aborted) {
    return undefined;
  }
  try {
    const rateLimits = await params.client.request(CODEX_CONTROL_METHODS.rateLimits, undefined, {
      timeoutMs: resolveCodexUsageLimitRateLimitRefreshTimeoutMs(params.timeoutMs),
      signal: params.signal,
    });
    rememberCodexRateLimitsRead(params.client, rateLimits);
    return rateLimits;
  } catch (error) {
    embeddedAgentLog.debug("codex app-server rate-limit refresh failed after usage-limit error", {
      error: formatErrorMessage(error),
    });
    return undefined;
  }
}

function resolveCodexUsageLimitRateLimitRefreshTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return CODEX_USAGE_LIMIT_RATE_LIMIT_REFRESH_TIMEOUT_MS;
  }
  return Math.max(100, Math.min(timeoutMs, CODEX_USAGE_LIMIT_RATE_LIMIT_REFRESH_TIMEOUT_MS));
}

function readCodexTurnStartUsageLimitErrorSource(
  client: CodexAppServerClient,
  error: unknown,
  errorNotification: CodexServerNotification | undefined,
  rateLimitsRevisionBeforeTurnStart: number | undefined,
): CodexUsageLimitErrorSource {
  const notificationError = readCodexErrorNotification(errorNotification);
  const errorPayload = readCodexErrorPayload(error);
  const rateLimits = errorPayload.rateLimits ?? readRecentCodexRateLimits(client);
  // Explicit RPC failures own their facts; unbound notices only enrich a matching local error.
  const source =
    !(error instanceof CodexAppServerRpcError) &&
    notificationError?.codexErrorInfo != null &&
    errorPayload.codexErrorInfo == null &&
    notificationError.message === errorPayload.message
      ? notificationError
      : errorPayload;
  // The cached snapshot may predate this attempt or belong to another turn on
  // the same process. Trust it for the auth profile only when this client saw
  // a primary update after this turn's startup began.
  const cacheUpdatedDuringTurnStart =
    rateLimitsRevisionBeforeTurnStart !== undefined &&
    readCodexRateLimitsRevision(client) > rateLimitsRevisionBeforeTurnStart;
  return {
    message: source.message,
    codexErrorInfo: source.codexErrorInfo,
    rateLimits,
    rateLimitsTrustedForProfile:
      errorPayload.rateLimits !== undefined || cacheUpdatedDuringTurnStart,
  };
}

function readCodexErrorNotification(
  notification: CodexServerNotification | undefined,
): { message?: string; codexErrorInfo?: JsonValue | null } | undefined {
  if (
    notification?.method !== "error" ||
    !isJsonObject(notification.params) ||
    notification.params.willRetry === true
  ) {
    return undefined;
  }
  const error = notification.params.error;
  return isJsonObject(error)
    ? {
        message: readString(error, "message"),
        codexErrorInfo: error.codexErrorInfo,
      }
    : undefined;
}

function readCodexErrorPayload(error: unknown): {
  message?: string;
  codexErrorInfo?: JsonValue | null;
  rateLimits?: JsonValue;
} {
  const message = error instanceof Error ? error.message : undefined;
  if (!error || typeof error !== "object" || !("data" in error)) {
    return { message };
  }
  const data = error.data;
  if (!isJsonObject(data)) {
    return { message };
  }
  const nestedError = isJsonObject(data.error) ? data.error : data;
  const rateLimits = nestedError.rateLimits ?? data.rateLimits;
  return {
    message: readString(nestedError, "message") ?? message,
    codexErrorInfo: nestedError.codexErrorInfo,
    rateLimits,
  };
}
