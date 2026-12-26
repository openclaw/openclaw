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
import { isJsonObject, type CodexServerNotification, type JsonValue } from "./protocol.js";
import {
  hasPositiveCodexResetCredits,
  readCodexRateLimitsRevision,
  readRecentCodexRateLimits,
  rememberCodexRateLimitsRead,
} from "./rate-limit-cache.js";
import {
  describeCodexUsageLimitError,
  formatCodexUsageLimitErrorMessage,
  isCodexOrdinaryUsageConfirmedAvailable,
  readCodexRateLimitReachedType,
  readCodexSpendControlLimitIds,
  resolveCodexRateLimitsReadParams,
  resolveCodexUsageLimitResetAtMs,
} from "./rate-limits.js";
import { CodexAppServerRpcError } from "./rpc-error.js";
import { getSharedCodexAppServerClientState } from "./shared-client-lifecycle.js";

export type CodexRuntimeUpdateFacts = {
  serverVersion?: string;
  source?: "global" | "desktop" | "config" | "env" | "remote";
  command?: string;
};

export function readCodexRuntimeUpdateFacts(client: CodexAppServerClient): CodexRuntimeUpdateFacts {
  const start = getSharedCodexAppServerClientState().startMetadata.get(client)?.startOptions;
  const serverVersion = client.getServerVersion();
  if (start && start.transport !== "stdio") {
    return { serverVersion, source: "remote" };
  }
  if (start?.commandSource === "config" || start?.commandSource === "env") {
    return { serverVersion, source: start.commandSource, command: start.command };
  }
  const desktopApp =
    start?.commandSource === "resolved-managed"
      ? resolveMacOSDesktopCodexAppPathCandidates().find(
          (candidate) => candidate.appServerCommandPath === start.command,
        )
      : undefined;
  if (desktopApp) {
    return { serverVersion, source: "desktop", command: desktopApp.appName.replace(/\.app$/, "") };
  }
  return { serverVersion, source: "global" };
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
const CODEX_USAGE_LIMIT_DETAIL_ENRICHMENT_TIMEOUT_MS = 1_500;

type CodexUsageLimitErrorSource = {
  message?: string | null;
  codexErrorInfo?: JsonValue | null;
  rateLimits?: JsonValue;
  rateLimitsTrustedForProfile?: boolean;
  priorRateLimitReachedType?: string;
  priorSpendControlLimitIds?: readonly string[];
};

type CodexUsageLimitErrorResult = {
  message: string;
  promptError: Error;
  rateLimitsForProfile?: JsonValue;
};

export class CodexUsageLimitPromptError extends Error {
  readonly status = 429;

  constructor(
    message: string,
    readonly nativeMessage?: string | null,
    readonly code?: string,
    readonly needsRateLimitRefresh = false,
    readonly spendControlLimitIds: readonly string[] = [],
  ) {
    super(message);
  }
}

export function resolveCodexPromptError(
  source: Pick<CodexUsageLimitErrorSource, "message" | "codexErrorInfo" | "rateLimits">,
  runtime: { model: string } & CodexRuntimeUpdateFacts,
): string | Error | undefined {
  const usageLimit = describeCodexUsageLimitError(source);
  if (usageLimit) {
    return new CodexUsageLimitPromptError(
      usageLimit.message,
      source.message,
      readCodexRateLimitReachedType(source.rateLimits),
      usageLimit.needsRateLimitRefresh,
      readCodexSpendControlLimitIds(source.rateLimits),
    );
  }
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
  if (
    isJsonObject(info) &&
    Object.keys(info).length === 1 &&
    isJsonObject(info.httpConnectionFailed) &&
    info.httpConnectionFailed.httpStatusCode === 403 &&
    isRequestPolicyDenial(source.message)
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
  if (codexErrorInfo === "modelNotFound") {
    return true;
  }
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
    } catch {}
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
  const promptError = resolveCodexPromptError(source, {
    model: params.model,
    ...readCodexRuntimeUpdateFacts(params.client),
  });
  return promptError instanceof Error ? { message: promptError.message, promptError } : undefined;
}

export async function refreshCodexUsageLimitPromptError(params: {
  client: CodexAppServerClient;
  promptError: unknown;
  rateLimitsTrustedForProfile?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<CodexUsageLimitErrorResult | undefined> {
  if (
    !(params.promptError instanceof CodexUsageLimitPromptError) ||
    !params.promptError.needsRateLimitRefresh
  ) {
    return undefined;
  }
  return refreshCodexUsageLimitError({
    ...params,
    source: {
      message: params.promptError.nativeMessage,
      codexErrorInfo: "usageLimitExceeded",
      rateLimits: readRecentCodexRateLimits(params.client),
      rateLimitsTrustedForProfile: params.rateLimitsTrustedForProfile,
      priorRateLimitReachedType: params.promptError.code,
      priorSpendControlLimitIds: params.promptError.spendControlLimitIds,
    },
  });
}

async function refreshCodexUsageLimitError(params: {
  client: CodexAppServerClient;
  source: CodexUsageLimitErrorSource;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<CodexUsageLimitErrorResult | undefined> {
  const initial = describeCodexUsageLimitError(params.source);
  if (!initial) {
    return undefined;
  }
  const rateLimits = initial.needsRateLimitRefresh
    ? await readCodexRateLimitsFromAppServerForUsageLimitError(params)
    : undefined;
  const trustedRateLimits = params.source.rateLimitsTrustedForProfile
    ? params.source.rateLimits
    : undefined;
  const preserveBlockingLimits =
    rateLimits !== undefined &&
    resolveCodexUsageLimitResetAtMs(trustedRateLimits) !== undefined &&
    resolveCodexUsageLimitResetAtMs(rateLimits) === undefined &&
    !isCodexOrdinaryUsageConfirmedAvailable(rateLimits);
  const priorRateLimitReachedType =
    params.source.priorRateLimitReachedType ??
    readCodexRateLimitReachedType(params.source.rateLimits);
  const priorSpendControlLimitIds = [
    ...new Set([
      ...(params.source.priorSpendControlLimitIds ?? []),
      ...readCodexSpendControlLimitIds(params.source.rateLimits),
    ]),
  ];
  const message =
    rateLimits !== undefined
      ? (formatCodexUsageLimitErrorMessage({
          ...params.source,
          rateLimits,
          rateLimitsAuthoritative: true,
          priorBlockingRateLimits: preserveBlockingLimits ? trustedRateLimits : undefined,
          priorRateLimitReachedType,
          priorSpendControlLimitIds,
        }) ?? initial.message)
      : initial.message;
  return {
    message,
    promptError: new CodexUsageLimitPromptError(
      message,
      params.source.message,
      priorRateLimitReachedType ?? readCodexRateLimitReachedType(rateLimits),
      false,
      [...new Set([...priorSpendControlLimitIds, ...readCodexSpendControlLimitIds(rateLimits)])],
    ),
    rateLimitsForProfile:
      preserveBlockingLimits || rateLimits === undefined ? trustedRateLimits : rateLimits,
  };
}

async function readCodexRateLimitsFromAppServerForUsageLimitError(params: {
  client: CodexAppServerClient;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<JsonValue | undefined> {
  if (params.signal?.aborted) {
    return undefined;
  }
  const totalTimeoutMs = resolveCodexUsageLimitRateLimitRefreshTimeoutMs(params.timeoutMs);
  const deadline = performance.now() + totalTimeoutMs;
  const compactParams = resolveCodexRateLimitsReadParams(params.client.getServerVersion?.());
  try {
    let rateLimits = await params.client.request(CODEX_CONTROL_METHODS.rateLimits, compactParams, {
      timeoutMs: totalTimeoutMs,
      signal: params.signal,
    });
    if (
      compactParams &&
      hasPositiveCodexResetCredits(rateLimits) &&
      !isCodexOrdinaryUsageConfirmedAvailable(rateLimits)
    ) {
      const remainingMs = Math.min(
        Math.floor(deadline - performance.now()),
        CODEX_USAGE_LIMIT_DETAIL_ENRICHMENT_TIMEOUT_MS,
      );
      if (!params.signal?.aborted && remainingMs >= 100) {
        const detailed = await params.client
          .request(CODEX_CONTROL_METHODS.rateLimits, undefined, {
            timeoutMs: remainingMs,
            signal: params.signal,
          })
          .catch(() => undefined);
        if (detailed !== undefined) {
          rateLimits = detailed;
        }
      }
    }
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
  const source =
    !(error instanceof CodexAppServerRpcError) &&
    notificationError?.codexErrorInfo != null &&
    errorPayload.codexErrorInfo == null &&
    notificationError.message === errorPayload.message
      ? notificationError
      : errorPayload;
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
