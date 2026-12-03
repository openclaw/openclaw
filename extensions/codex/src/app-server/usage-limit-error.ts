import {
  embeddedAgentLog,
  formatErrorMessage,
  type EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { markAuthProfileBlockedUntil } from "openclaw/plugin-sdk/agent-runtime";
import { readStringField as readString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { CODEX_CONTROL_METHODS } from "./capabilities.js";
import type { CodexAppServerClient } from "./client.js";
import { isJsonObject, type CodexServerNotification, type JsonValue } from "./protocol.js";
import {
  readCodexRateLimitsRevision,
  readRecentCodexRateLimits,
  rememberCodexRateLimitsRead,
} from "./rate-limit-cache.js";
import {
  formatCodexUsageLimitErrorMessage,
  readCodexWorkspaceCreditDepletion,
  resolveCodexUsageLimitResetAtMs,
  shouldRefreshCodexRateLimitsForUsageLimitMessage,
} from "./rate-limits.js";

const CODEX_USAGE_LIMIT_RATE_LIMIT_REFRESH_TIMEOUT_MS = 5_000;

type CodexUsageLimitErrorSource = {
  message?: string | null;
  codexErrorInfo?: JsonValue | null;
  rateLimits?: JsonValue;
  rateLimitsTrustedForProfile?: boolean;
};

type CodexUsageLimitErrorResult = {
  message: string;
  promptError: CodexUsageLimitPromptError;
  rateLimitsForProfile?: JsonValue;
};

// HTTP 429 alone is not subscription exhaustion and must not inherit its reset cooldown.
export class CodexUsageLimitPromptError extends Error {
  readonly status = 429;

  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export function resolveCodexPromptError(
  source: Pick<CodexUsageLimitErrorSource, "message" | "codexErrorInfo" | "rateLimits">,
): string | Error | undefined {
  const usageLimitMessage = formatCodexUsageLimitErrorMessage(source);
  if (usageLimitMessage) {
    return new CodexUsageLimitPromptError(
      usageLimitMessage,
      readCodexWorkspaceCreditDepletion(source.rateLimits),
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
  return status === undefined
    ? (source.message ?? undefined)
    : Object.assign(new Error(source.message ?? "codex app-server error"), {
        status,
        ...(info === "serverOverloaded" ? { code: "OVERLOADED" } : {}),
      });
}

export async function markCodexAuthProfileBlockedFromRateLimits(params: {
  params: EmbeddedRunAttemptParams;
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
  error: unknown;
  errorNotification?: CodexServerNotification;
  rateLimitsRevisionBeforeTurnStart?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<
  (Omit<CodexUsageLimitErrorResult, "promptError"> & { promptError: Error }) | undefined
> {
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
  const promptError = resolveCodexPromptError(source);
  return promptError instanceof Error ? { message: promptError.message, promptError } : undefined;
}

export async function refreshCodexUsageLimitPromptError(params: {
  client: CodexAppServerClient;
  message: string | undefined;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<CodexUsageLimitErrorResult | undefined> {
  if (!shouldRefreshCodexRateLimitsForUsageLimitMessage(params.message)) {
    return undefined;
  }
  return refreshCodexUsageLimitError({
    ...params,
    source: {
      message: params.message,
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
          readCodexWorkspaceCreditDepletion(params.source.rateLimits) ??
            readCodexWorkspaceCreditDepletion(rateLimits),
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
  // The cached snapshot may predate this attempt or belong to another turn on
  // the same process. Trust it for the auth profile only when this client saw
  // a primary update after this turn's startup began.
  const cacheUpdatedDuringTurnStart =
    rateLimitsRevisionBeforeTurnStart !== undefined &&
    readCodexRateLimitsRevision(client) > rateLimitsRevisionBeforeTurnStart;
  return {
    message: notificationError?.message ?? errorPayload.message ?? formatErrorMessage(error),
    codexErrorInfo: notificationError?.codexErrorInfo ?? errorPayload.codexErrorInfo,
    rateLimits,
    rateLimitsTrustedForProfile:
      errorPayload.rateLimits !== undefined || cacheUpdatedDuringTurnStart,
  };
}

function readCodexErrorNotification(
  notification: CodexServerNotification | undefined,
): { message?: string; codexErrorInfo?: JsonValue | null } | undefined {
  if (notification?.method !== "error" || !isJsonObject(notification.params)) {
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
