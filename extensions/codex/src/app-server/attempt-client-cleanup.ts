import {
  AgentHarnessPreflightError,
  embeddedAgentLog,
  type EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { isCodexAppServerStartupError } from "./attempt-timeouts.js";
import { unsubscribeCodexAppServerLiveThread } from "./client-runtime.js";
import {
  CodexAppServerRpcError,
  isCodexAppServerBrokenPipeError,
  isCodexAppServerOverloadError,
  isCodexAppServerPrewriteRequestCancellationError,
  isCodexAppServerRequestTimeoutError,
  type CodexAppServerClient,
} from "./client.js";
import { CodexNativeSkillDiscoveryError } from "./native-skill-isolation.js";
import {
  CodexAppServerScopedRequestRejectedError,
  codexPrewriteRejectionCause,
} from "./rpc-error.js";
import { retireSharedCodexAppServerClientIfCurrent } from "./shared-client.js";
import { CodexThreadStartRequestError } from "./thread-lifecycle-errors.js";
import { getCodexAppServerTurnRouter } from "./turn-router.js";

export const CODEX_APP_SERVER_INTERRUPT_TIMEOUT_MS = 5_000;
export const CODEX_APP_SERVER_UNSUBSCRIBE_TIMEOUT_MS = 5_000;
export function resolveCodexInterruptTimeoutMs(
  config?: EmbeddedRunAttemptParams["config"],
): number {
  return resolveTimeoutMs(
    "plugin.codex.turn.interrupt",
    CODEX_APP_SERVER_INTERRUPT_TIMEOUT_MS,
    config,
  );
}

export function resolveCodexUnsubscribeTimeoutMs(
  config?: EmbeddedRunAttemptParams["config"],
): number {
  return resolveTimeoutMs(
    "plugin.codex.thread.unsubscribe",
    CODEX_APP_SERVER_UNSUBSCRIBE_TIMEOUT_MS,
    config,
  );
}
const CODEX_NO_ACTIVE_TURN_ERROR_CODE = -32_600;
const CODEX_NO_ACTIVE_TURN_ERROR_MESSAGE = "no active turn to interrupt";

export function isCodexNoActiveTurnInterruptError(error: unknown): error is CodexAppServerRpcError {
  return (
    error instanceof CodexAppServerRpcError &&
    error.code === CODEX_NO_ACTIVE_TURN_ERROR_CODE &&
    error.message === CODEX_NO_ACTIVE_TURN_ERROR_MESSAGE
  );
}

export class CodexAppServerUnsafeSubscriptionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CodexAppServerUnsafeSubscriptionError";
  }
}

export function assertCodexThreadResumeSubscription(
  requestedThreadId: string,
  returnedThreadId: string,
): void {
  if (returnedThreadId !== requestedThreadId) {
    throw new CodexAppServerUnsafeSubscriptionError(
      `Codex thread/resume returned ${returnedThreadId} for ${requestedThreadId}`,
    );
  }
}

export async function closeCodexStartupClientBestEffort(
  client: CodexAppServerClient | undefined,
): Promise<void> {
  if (!client) {
    return;
  }
  const retiredSharedClient = retireSharedCodexAppServerClientIfCurrent(client);
  if (!retiredSharedClient || retiredSharedClient.closed) {
    await client.closeAndWait();
  }
}

export async function retireUnsafeCodexTurnClientBestEffort(
  client: CodexAppServerClient,
  operation: string,
): Promise<void> {
  try {
    await closeCodexStartupClientBestEffort(client);
  } catch (error) {
    embeddedAgentLog.debug("codex app-server unsafe turn client retirement failed", {
      operation,
      error,
    });
    try {
      client.close();
    } catch (closeError) {
      embeddedAgentLog.debug("codex app-server unsafe turn client close failed", {
        operation,
        error: closeError,
      });
    }
  }
}

export async function interruptCodexTurnAndWaitBestEffort(
  client: CodexAppServerClient,
  params: {
    threadId: string;
    turnId: string;
    timeoutMs?: number;
    config?: EmbeddedRunAttemptParams["config"];
    assertCurrent?: () => void;
  },
): Promise<boolean> {
  const timeoutMs =
    params.timeoutMs && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
      ? params.timeoutMs
      : resolveCodexInterruptTimeoutMs(params.config ?? client.timeoutConfig);
  const requestParams = { threadId: params.threadId, turnId: params.turnId };
  let request: "not-sent" | "unconfirmed" | "acknowledged" | "rejected" = "not-sent";
  const unconfirmed = (stage: "interrupt-request" | "terminal-notification") => {
    try {
      const reason = client.getCloseError()
        ? "client-closed"
        : stage === "interrupt-request"
          ? "request-failed"
          : "not-observed";
      embeddedAgentLog.debug("codex app-server turn interruption unconfirmed", {
        stage,
        reason,
        request,
      });
    } catch {}
    return false;
  };
  const sendInterrupt = async (options: { timeoutMs: number; signal?: AbortSignal }) => {
    request = "not-sent";
    params.assertCurrent?.();
    request = client.getCloseError() ? "not-sent" : "unconfirmed";
    try {
      await client.request("turn/interrupt", requestParams, {
        ...options,
        assertCurrent: params.assertCurrent,
      });
      request = "acknowledged";
    } catch (error) {
      if (
        isCodexAppServerPrewriteRequestCancellationError(error) ||
        error instanceof CodexAppServerScopedRequestRejectedError
      ) {
        request = "not-sent";
      } else if (error instanceof CodexAppServerRpcError) {
        request = "rejected";
      }
      throw error;
    }
  };
  let cancelWatch: (() => void) | undefined;
  try {
    if (!params.turnId) {
      await sendInterrupt({ timeoutMs });
      return true;
    }
    params.assertCurrent?.();
    const deadline = performance.now() + timeoutMs;
    const started = createDeferred<boolean>();
    const completion = getCodexAppServerTurnRouter(client).watchNativeTurnCompletion({
      threadId: params.threadId,
      turnId: params.turnId,
      timeoutMs,
      onStarted: () => started.resolve(true),
    });
    cancelWatch = completion.cancel;
    if (completion.state !== "pending") {
      return await completion.completion;
    }
    const requestInterrupt = async () => {
      try {
        await sendInterrupt({
          timeoutMs: Math.max(1, deadline - performance.now()),
          signal: completion.settledSignal,
        });
        return true;
      } catch (error) {
        if (completion.state === "confirmed") {
          return true;
        }
        if (isCodexNoActiveTurnInterruptError(error)) {
          return false;
        }
        throw error;
      }
    };
    if (!(await requestInterrupt())) {
      const activated = await Promise.race([
        completion.completion.then(() => false),
        started.promise,
      ]);
      if (activated && completion.state === "pending" && performance.now() < deadline) {
        await requestInterrupt();
      }
    }
    return (await completion.completion) || unconfirmed("terminal-notification");
  } catch {
    return unconfirmed("interrupt-request");
  } finally {
    cancelWatch?.();
  }
}

export async function terminateCodexBackgroundTerminals(
  client: CodexAppServerClient,
  threadId: string,
  oneShotCliRun = false,
  waitForNativeItems?: (signal: AbortSignal) => Promise<void>,
  assertCurrent?: () => void,
  config?: EmbeddedRunAttemptParams["config"],
): Promise<void> {
  const timeoutMs = resolveCodexInterruptTimeoutMs(config ?? client.timeoutConfig);
  const options = {
    timeoutMs,
    signal: AbortSignal.timeout(timeoutMs),
    assertCurrent,
  };
  try {
    const { data } = await client.request("thread/backgroundTerminals/list", { threadId }, options);
    for (const { processId } of data) {
      await client.request(
        "thread/backgroundTerminals/terminate",
        { threadId, processId },
        options,
      );
    }
    if (data.length > 0) {
      const remaining = await client.request(
        "thread/backgroundTerminals/list",
        { threadId, limit: 1 },
        options,
      );
      if (remaining.data.length > 0) {
        throw new Error("native background terminals remain running");
      }
      if (oneShotCliRun) {
        throw new Error("native terminal termination did not confirm process cleanup");
      }
    }
    await waitForNativeItems?.(options.signal);
  } catch (cause) {
    throw new Error(
      "Codex background-terminal cleanup failed; inspect the thread's running terminals before starting more work.",
      { cause },
    );
  }
}

export async function unsubscribeCodexThreadBestEffort(
  client: CodexAppServerClient,
  params: {
    threadId: string;
    timeoutMs: number;
    assertCurrent?: () => void;
    withCurrent?: (write: () => void) => Promise<void>;
  },
): Promise<boolean> {
  try {
    await unsubscribeCodexAppServerLiveThread(
      client,
      params.threadId,
      params.timeoutMs,
      params.assertCurrent,
      params.withCurrent,
    );
    return true;
  } catch (error) {
    params.assertCurrent?.();
    embeddedAgentLog.debug("codex app-server thread unsubscribe cleanup failed", {
      threadId: params.threadId,
      error,
    });
    return false;
  }
}

async function canCodexClientServeOtherThreads(
  client: CodexAppServerClient,
  signal: AbortSignal,
  config?: EmbeddedRunAttemptParams["config"],
): Promise<boolean> {
  try {
    await client.request(
      "config/read",
      { includeLayers: false },
      {
        timeoutMs: resolveTimeoutMs(
          "plugin.codex.startup.refusal-check",
          5_000,
          config ?? client.timeoutConfig,
        ),
        signal,
      },
    );
    return true;
  } catch (error) {
    return isCodexAppServerOverloadError(error);
  }
}

export async function shouldRetireCodexStartupClient(
  client: CodexAppServerClient | undefined,
  error: unknown,
  spawnedBy: EmbeddedRunAttemptParams["spawnedBy"],
  signal: AbortSignal,
  config?: EmbeddedRunAttemptParams["config"],
): Promise<boolean> {
  const cause = codexPrewriteRejectionCause(error);
  if (
    signal.aborted ||
    isCodexAppServerStartupError(cause) ||
    isCodexAppServerRequestTimeoutError(cause)
  ) {
    return true;
  }
  const refusal = cause instanceof CodexThreadStartRequestError ? cause.cause : cause;
  if (isCodexAppServerOverloadError(refusal)) {
    return false;
  }
  if (
    (refusal instanceof CodexAppServerRpcError && refusal.method !== "environment/add") ||
    refusal instanceof CodexNativeSkillDiscoveryError
  ) {
    return (
      !spawnedBy &&
      client !== undefined &&
      !(await canCodexClientServeOtherThreads(client, signal, config))
    );
  }
  return (
    !(cause instanceof AgentHarnessPreflightError && cause.scope === undefined) &&
    (isCodexAppServerBrokenPipeError(cause) || !spawnedBy)
  );
}
