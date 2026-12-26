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
  readCodexRateLimitsAccountGeneration,
  readCodexRateLimitsRevision,
  readCodexRateLimitsWriteVersion,
  readRecentCodexRateLimits,
  rememberCodexRateLimitsRead,
  rememberCodexResetCreditsRead,
} from "./rate-limit-cache.js";
import {
  describeCodexUsageLimitError,
  hasCodexSpendControlReached,
  readCodexRateLimitReachedType,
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

type CodexUsageLimitErrorSource = {
  message?: string | null;
  codexErrorInfo?: JsonValue | null;
  rateLimits?: JsonValue;
  refreshMode?: "full" | "count-only";
  rateLimitsTrustedForProfile?: boolean;
  priorRateLimitReachedType?: string;
};

type CodexUsageLimitErrorResult = {
  message: string;
  promptError: Error;
  rateLimitsForProfile?: JsonValue;
};

export class CodexUsageLimitPromptError extends Error {
  readonly status = 429;
  readonly #refreshSource?: CodexUsageLimitErrorSource;

  get refreshSource() {
    return this.#refreshSource;
  }

  constructor(
    message: string,
    readonly nativeMessage?: string | null,
    readonly code?: string,
    refreshSource?: CodexUsageLimitErrorSource,
  ) {
    super(message);
    this.#refreshSource = refreshSource;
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
      usageLimit.refreshMode
        ? { ...source, refreshMode: usageLimit.refreshMode }
        : usageLimit.offersResetCredits
          ? { ...source }
          : undefined,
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
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<CodexUsageLimitErrorResult | undefined> {
  if (
    !(params.promptError instanceof CodexUsageLimitPromptError) ||
    !params.promptError.refreshSource
  ) {
    return undefined;
  }
  const { refreshSource } = params.promptError;
  if (!refreshSource.refreshMode) {
    const latestRateLimits = readRecentCodexRateLimits(params.client);
    const rechecked = describeCodexUsageLimitError({
      ...refreshSource,
      resetCreditsRateLimits: latestRateLimits,
      spendControlReached: hasCodexSpendControlReached(latestRateLimits),
      rateLimitsAuthoritative: true,
      priorRateLimitReachedType: params.promptError.code,
    });
    if (!rechecked || rechecked.canOfferResetCredits) {
      return undefined;
    }
    return {
      message: rechecked.message,
      promptError: new CodexUsageLimitPromptError(
        rechecked.message,
        refreshSource.message,
        params.promptError.code,
      ),
    };
  }
  return refreshCodexUsageLimitError({
    ...params,
    source: {
      ...refreshSource,
      rateLimits:
        refreshSource.refreshMode === "count-only"
          ? refreshSource.rateLimits
          : (readRecentCodexRateLimits(params.client) ?? refreshSource.rateLimits),
      priorRateLimitReachedType: params.promptError.code,
    },
  });
}

function selectCodexRateLimitReachedType(
  primary: string | undefined,
  fallback: string | undefined,
): string | undefined {
  if (primary && primary !== "rate_limit_reached") {
    return primary;
  }
  if (fallback && fallback !== "rate_limit_reached") {
    return fallback;
  }
  return primary ?? fallback;
}

async function refreshCodexUsageLimitError(params: {
  client: CodexAppServerClient;
  source: CodexUsageLimitErrorSource;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<CodexUsageLimitErrorResult | undefined> {
  const initialSpendControlReached = hasCodexSpendControlReached(
    readRecentCodexRateLimits(params.client),
  );
  const initial = describeCodexUsageLimitError({
    ...params.source,
    spendControlReached: initialSpendControlReached,
  });
  if (!initial) {
    return undefined;
  }
  const isCountOnlyRefresh =
    params.source.refreshMode === "count-only" || initial.refreshMode === "count-only";
  const shouldRefresh = isCountOnlyRefresh
    ? !initialSpendControlReached
    : initial.refreshMode !== undefined;
  const sourceReachedType = readCodexRateLimitReachedType(params.source.rateLimits);
  const priorRateLimitReachedType = isCountOnlyRefresh
    ? (params.source.priorRateLimitReachedType ?? sourceReachedType)
    : selectCodexRateLimitReachedType(sourceReachedType, params.source.priorRateLimitReachedType);
  const fetched = shouldRefresh
    ? await readCodexRateLimitsFromAppServerForUsageLimitError(params)
    : undefined;
  let rateLimits: JsonValue | undefined;
  let refreshedDescription: ReturnType<typeof describeCodexUsageLimitError>;
  if (fetched) {
    if (isCountOnlyRefresh) {
      refreshedDescription = describeCodexUsageLimitError({
        ...params.source,
        resetCreditsRateLimits: fetched.rateLimits,
        spendControlReached: hasCodexSpendControlReached(readRecentCodexRateLimits(params.client)),
        rateLimitsAuthoritative: true,
        priorRateLimitReachedType,
      });
      if (
        rememberCodexResetCreditsRead(
          params.client,
          fetched.rateLimits,
          fetched.accountGeneration,
          { allowPositiveCount: refreshedDescription?.canOfferResetCredits ?? false },
        )
      ) {
        rateLimits = fetched.rateLimits;
      }
    } else {
      rateLimits = rememberCodexRateLimitsRead(
        params.client,
        fetched.rateLimits,
        params.source.rateLimits,
        fetched.accountGeneration,
        {
          sourceWriteVersion: fetched.writeVersion,
          allowPositiveCount: (mergedLimits) => {
            refreshedDescription = describeCodexUsageLimitError({
              ...params.source,
              rateLimits: mergedLimits,
              rateLimitsAuthoritative: true,
              priorRateLimitReachedType,
            });
            return refreshedDescription?.canOfferResetCredits ?? false;
          },
        },
      );
    }
  }
  const message =
    rateLimits !== undefined ? (refreshedDescription?.message ?? initial.message) : initial.message;
  const trustedRateLimits = params.source.rateLimitsTrustedForProfile
    ? params.source.rateLimits
    : undefined;
  return {
    message,
    promptError: new CodexUsageLimitPromptError(
      message,
      params.source.message,
      isCountOnlyRefresh
        ? priorRateLimitReachedType
        : selectCodexRateLimitReachedType(
            readCodexRateLimitReachedType(rateLimits),
            priorRateLimitReachedType,
          ),
    ),
    rateLimitsForProfile: isCountOnlyRefresh
      ? trustedRateLimits
      : (rateLimits ?? trustedRateLimits),
  };
}

async function readCodexRateLimitsFromAppServerForUsageLimitError(params: {
  client: CodexAppServerClient;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<
  { rateLimits: JsonValue; accountGeneration: number; writeVersion: number } | undefined
> {
  if (params.signal?.aborted) {
    return undefined;
  }
  const accountGeneration = readCodexRateLimitsAccountGeneration(params.client);
  const writeVersion = readCodexRateLimitsWriteVersion(params.client);
  try {
    const rateLimits = await params.client.request(
      CODEX_CONTROL_METHODS.rateLimits,
      resolveCodexRateLimitsReadParams(params.client.getServerVersion?.()),
      {
        timeoutMs: resolveCodexUsageLimitRateLimitRefreshTimeoutMs(params.timeoutMs),
        signal: params.signal,
      },
    );
    if (
      rateLimits === undefined ||
      readCodexRateLimitsAccountGeneration(params.client) !== accountGeneration
    ) {
      return undefined;
    }
    return { rateLimits, accountGeneration, writeVersion };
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
