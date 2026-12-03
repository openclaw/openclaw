import {
  AgentHarnessPreflightError,
  embeddedAgentLog,
  type EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { isCodexAppServerStartupError } from "./attempt-timeouts.js";
import { unsubscribeCodexAppServerLiveThread } from "./client-runtime.js";
import {
  CodexAppServerRpcError,
  isCodexAppServerBrokenPipeError,
  isCodexAppServerOverloadError,
  isCodexAppServerRequestTimeoutError,
  type CodexAppServerClient,
} from "./client.js";
import { codexPrewriteRejectionCause } from "./rpc-error.js";
import { retireSharedCodexAppServerClientIfCurrent } from "./shared-client.js";
import { getCodexAppServerTurnRouter } from "./turn-router.js";

export const CODEX_APP_SERVER_INTERRUPT_TIMEOUT_MS = 5_000;
export const CODEX_APP_SERVER_UNSUBSCRIBE_TIMEOUT_MS = 5_000;
export const CODEX_ONE_SHOT_CLIENT_CLOSE_OPTIONS = {
  exitTimeoutMs: 6_000,
  // A clean Codex shutdown can spend several seconds flushing its state database
  // after stdin closes under release-path load. Preserve a bounded grace period
  // so that work is not converted into a forced, uncertain cleanup receipt.
  forceKillDelayMs: 5_000,
} as const;

export async function closeCodexIsolatedAttemptClient(
  client: CodexAppServerClient | undefined,
  releaseLease: () => void,
  oneShotCliRun: boolean | undefined,
): Promise<void> {
  // Releasing an isolated lease calls close(). Start shutdown with the
  // one-shot policy while this run still owns the first close.
  const oneShotClose = oneShotCliRun
    ? client?.closeAndWait(CODEX_ONE_SHOT_CLIENT_CLOSE_OPTIONS)
    : undefined;
  releaseLease();
  if (client) {
    const result = await (oneShotClose ?? client.closeAndWait(CODEX_ONE_SHOT_CLIENT_CLOSE_OPTIONS));
    if (oneShotCliRun && result.cleanup === "uncertain") {
      throw new Error("Codex isolated client cleanup could not be confirmed");
    }
  }
}

const CODEX_NO_ACTIVE_TURN_ERROR_CODE = -32_600;
const CODEX_NO_ACTIVE_TURN_ERROR_MESSAGE = "no active turn to interrupt";

/** Codex also reports this before an accepted turn publishes its start event. */
export function isCodexNoActiveTurnInterruptError(error: unknown): error is CodexAppServerRpcError {
  return (
    error instanceof CodexAppServerRpcError &&
    error.code === CODEX_NO_ACTIVE_TURN_ERROR_CODE &&
    error.message === CODEX_NO_ACTIVE_TURN_ERROR_MESSAGE
  );
}

/** Raised when a thread subscription may be live on a client OpenClaw no longer controls. */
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
  // Detached entries retain every ordinary and native lease; only isolated or
  // already-closed shared clients may be joined without aborting sibling turns.
  if (!retiredSharedClient || retiredSharedClient.closed) {
    await client.closeAndWait();
  }
}

/** Retires an unsafe turn client without replacing an already-authoritative failure. */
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

/** Sends a bounded turn interrupt and waits for Codex to confirm terminal abort handling. */
export async function interruptCodexTurnAndWaitBestEffort(
  client: CodexAppServerClient,
  params: {
    threadId: string;
    turnId: string;
    timeoutMs?: number;
    assertCurrent?: () => void;
  },
): Promise<boolean> {
  const timeoutMs =
    params.timeoutMs && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
      ? params.timeoutMs
      : CODEX_APP_SERVER_INTERRUPT_TIMEOUT_MS;
  const requestParams = { threadId: params.threadId, turnId: params.turnId };
  let cancelWatch: (() => void) | undefined;
  try {
    params.assertCurrent?.();
    if (!params.turnId) {
      await client.request("turn/interrupt", requestParams, {
        timeoutMs,
        assertCurrent: params.assertCurrent,
      });
      return true;
    }
    const deadline = performance.now() + timeoutMs;
    const started = createDeferred<boolean>();
    // Codex acknowledges interruption before publishing turn/completed. Register
    // first so an immediate exact-turn terminal cannot race past its owner.
    // Local yield can release its subscription before native cleanup finishes;
    // this watch belongs to the accepted turn, not that subscription route.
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
        params.assertCurrent?.();
        await client.request("turn/interrupt", requestParams, {
          assertCurrent: params.assertCurrent,
          timeoutMs: Math.max(1, deadline - performance.now()),
          // The client floors RPC timeouts at 100ms. The lifecycle signal owns
          // the exact remaining deadline and cancels RPCs when terminal wins.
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
      // turn/start may acknowledge before native activation. Only that exact
      // start receipt permits another interrupt; absent-active is not terminal proof.
      const activated = await Promise.race([
        completion.completion.then(() => false),
        started.promise,
      ]);
      if (activated && completion.state === "pending" && performance.now() < deadline) {
        await requestInterrupt();
      }
    }
    return await completion.completion;
  } catch (error) {
    embeddedAgentLog.debug("codex app-server turn interrupt failed during abort", { error });
    return false;
  } finally {
    cancelWatch?.();
  }
}

/** Stops native terminals on the cancelled thread without retiring peer threads. */
export async function terminateCodexBackgroundTerminals(
  client: CodexAppServerClient,
  threadId: string,
  oneShotCliRun = false,
  waitForNativeItems?: (signal: AbortSignal) => Promise<void>,
  assertCurrent?: () => void,
): Promise<void> {
  const options = {
    timeoutMs: CODEX_APP_SERVER_INTERRUPT_TIMEOUT_MS,
    signal: AbortSignal.timeout(CODEX_APP_SERVER_INTERRUPT_TIMEOUT_MS),
    assertCurrent,
  };
  try {
    // Codex returns the complete inventory when limit is omitted. Its process
    // IDs are thread-owned handles, not host PIDs or process-group authority.
    const { data } = await client.request("thread/backgroundTerminals/list", { threadId }, options);
    for (const { processId } of data) {
      // False also means it exited between listing and termination. The final
      // inventory distinguishes that benign race from a failed termination.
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
      // Codex drops terminal entries before OS exit and supplies no process
      // identity. A later ancestry snapshot can miss a reparented survivor.
      if (oneShotCliRun) {
        throw new Error("native terminal termination did not confirm process cleanup");
      }
    }
    // Native process termination does not join its asynchronous final item event.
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

export function shouldRetireCodexStartupClient(
  error: unknown,
  spawnedBy: EmbeddedRunAttemptParams["spawnedBy"],
  signal: AbortSignal,
): boolean {
  const cause = codexPrewriteRejectionCause(error);
  if (
    signal.aborted ||
    isCodexAppServerStartupError(cause) ||
    isCodexAppServerRequestTimeoutError(cause)
  ) {
    return true;
  }
  // Model-independent preflights preserve healthy conversations. A handoff with
  // an uncertain native write owns its retirement at the resume boundary.
  return (
    !isCodexAppServerOverloadError(cause) &&
    !(cause instanceof AgentHarnessPreflightError && cause.scope === undefined) &&
    (isCodexAppServerBrokenPipeError(cause) || !spawnedBy)
  );
}
