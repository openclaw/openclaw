import { isNativeError } from "node:util/types";
import {
  AgentHarnessPreflightError,
  embeddedAgentLog,
} from "openclaw/plugin-sdk/agent-harness-registration";
import { areDiagnosticsEnabledForProcess } from "openclaw/plugin-sdk/diagnostic-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import type { CodexCatalogPreviewCache } from "../session-catalog-native-projection.js";
import { isCodexAppServerStartupError, resolveCodexStartupTimeoutMs } from "./attempt-timeouts.js";
import type { resolveCodexAppServerAuthProfileIdForAgent } from "./auth-profile.js";
import type { CodexAppServerClient } from "./client.js";
import { resolveCodexAppServerRequestTimeoutMs } from "./config-options.js";
import type {
  CodexAppServerRequestMethod,
  CodexAppServerRequestParams,
  CodexAppServerRequestResult,
  CodexGetAccountResponse,
  JsonValue,
} from "./protocol.js";
import type {
  CodexControlRequestFailureCategory,
  CodexControlRequestObservation,
  CodexControlRequestPhase,
} from "./request-observation.js";
import { CodexAppServerRpcError, CodexAppServerScopedRequestRejectedError } from "./rpc-error.js";
import type { CodexAppServerClientOptions } from "./shared-client.js";
import { withAbortableTimeout, withTimeout } from "./timeout.js";

export { CodexAppServerScopedRequestRejectedError } from "./rpc-error.js";

const loadSandboxGuard = createLazyRuntimeModule(() => import("./sandbox-guard.js"));
const loadSharedClient = createLazyRuntimeModule(() => import("./shared-client.js"));
const loadSharedClientUsage = createLazyRuntimeModule(() => import("./shared-client-usage.js"));

type CodexAppServerClientRequestParams = {
  client: CodexAppServerClient;
  method: string;
  requestParams?: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  assertCurrentAsync?: () => Promise<void>;
  withCurrent?: (write: () => void) => Promise<void>;
  config?: Parameters<typeof resolveCodexAppServerAuthProfileIdForAgent>[0]["config"];
  sessionKey?: string;
  sessionId?: string;
  agentId?: string;
  storePath?: string;
  controlObservation?: CodexControlRequestObservation;
};

function observeControl(
  observation: CodexControlRequestObservation | undefined,
  phase: CodexControlRequestPhase,
  failure?: { error: unknown; deadlineObserved?: boolean },
): void {
  if (!observation) {
    return;
  }
  try {
    if (!failure) {
      observation.phase(phase);
      return;
    }
    const { error, deadlineObserved } = failure;
    const category: CodexControlRequestFailureCategory = deadlineObserved
      ? "deadline-observed"
      : error instanceof CodexAppServerScopedRequestRejectedError
        ? "scoped-rejection"
        : error instanceof CodexAppServerRpcError
          ? error.code === -32601
            ? "rpc-method-unavailable"
            : "rpc-error"
          : "other";
    observation.failed({ phase, category });
  } catch {
    // Diagnostics must not replace the request's result or error.
  }
}

/** Sends one guarded request over a client lease owned by the caller. */
export async function requestCodexAppServerClientJson<T = JsonValue | undefined>(
  params: CodexAppServerClientRequestParams,
): Promise<T> {
  let phase: CodexControlRequestPhase = "prepare";
  observeControl(params.controlObservation, phase);
  try {
    const { prepareCodexAppServerDirectSandboxBypassBlock } = await loadSandboxGuard();
    const sandboxGuard = await prepareCodexAppServerDirectSandboxBypassBlock(params);
    try {
      if (sandboxGuard.block) {
        throw new Error(sandboxGuard.block);
      }
      const timeoutMs = params.timeoutMs ?? 60_000;
      const method = params.method;
      const requestParams = params.requestParams;
      const attemptWaiterFinished =
        method === "thread/list" ? params.controlObservation?.attemptWaiterFinished : undefined;
      const options = {
        timeoutMs,
        signal: params.signal,
        withCurrent: async (write: () => void) => {
          await params.assertCurrentAsync?.();
          await sandboxGuard.assertCurrent();
          if (params.withCurrent) {
            await params.withCurrent(write);
          } else {
            write();
          }
        },
        assertCurrent: () => {
          params.assertCurrent?.();
        },
        ...(attemptWaiterFinished ? { attemptWaiterFinished } : {}),
      };
      phase = "client-request";
      observeControl(params.controlObservation, phase);
      return await withTimeout(
        params.client.request<T>(method, requestParams, options),
        timeoutMs,
        `codex app-server ${params.method} timed out`,
      );
    } finally {
      sandboxGuard.release();
    }
  } catch (error) {
    observeControl(params.controlObservation, phase, { error });
    throw error;
  }
}

type CodexAppServerJsonClientOptions = Pick<
  CodexAppServerClientOptions,
  | "timeoutMs"
  | "pluginConfig"
  | "startOptions"
  | "authProfileId"
  | "authProfileStore"
  | "authBindingFingerprint"
  | "preparedAuth"
  | "authRequirement"
  | "agentDir"
  | "config"
> & {
  sessionKey?: string;
  sessionId?: string;
  agentId?: string;
  storePath?: string;
  isolated?: boolean;
  /** Set only after the Models handler admits a deliberate, account-bound redemption. */
  confirmedAccountReset?: true;
  signal?: AbortSignal;
  assertCurrent?: () => void;
  assertCurrentAsync?: () => Promise<void>;
  /** Fresh effect check at each physical request, after client acquisition. */
  assertDispatchCurrentAsync?: () => Promise<void>;
  catalogPreview?: true;
  catalogPreviewCache?: CodexCatalogPreviewCache;
  catalogRows?: number;
  controlObservation?: CodexControlRequestObservation;
};

type RequestWriteEvidence = { onRequestWrite?: () => void; onIngressRejected?: () => void };
type SingleRequestOptions = CodexAppServerJsonClientOptions & RequestWriteEvidence;

export async function requestCodexAppServerJson<M extends CodexAppServerRequestMethod>(
  params: SingleRequestOptions & { method: M; requestParams: CodexAppServerRequestParams<M> },
): Promise<CodexAppServerRequestResult<M>>;
export async function requestCodexAppServerJson<T = JsonValue | undefined>(
  params: SingleRequestOptions & { method: string; requestParams?: unknown },
): Promise<T>;
export async function requestCodexAppServerJson<T = JsonValue | undefined>(
  params: SingleRequestOptions & { method: string; requestParams?: unknown },
): Promise<T> {
  // Fail closed before spawning or leasing a client for a guard-blocked method.
  observeControl(params.controlObservation, "prepare");
  const { prepareCodexAppServerDirectSandboxBypassBlock } = await loadSandboxGuard();
  const sandboxGuard = await prepareCodexAppServerDirectSandboxBypassBlock(params);
  try {
    if (sandboxGuard.block) {
      throw new Error(sandboxGuard.block);
    }
    // Journal a confirmed redemption as soon as the native reply arrives. The
    // scope still owns closeAndWait; its shutdown deadline is not a spend outcome.
    const receipt =
      params.confirmedAccountReset && params.method === "account/rateLimitResetCredit/consume"
        ? createDeferred<T>()
        : undefined;
    const scope = withCodexAppServerJsonClient(
      {
        ...params,
        timeoutMessage: `codex app-server ${params.method} timed out`,
      },
      async (request) => {
        const result = await request<T>({
          method: params.method,
          requestParams: params.requestParams,
          onRequestWrite: params.onRequestWrite,
          onIngressRejected: params.onIngressRejected,
        });
        receipt?.resolve(result);
        return result;
      },
    );
    return await (receipt ? Promise.race([receipt.promise, scope]) : scope);
  } finally {
    sandboxGuard.release();
  }
}

export type CodexAppServerScopedRequest = <T = JsonValue | undefined>(
  request: RequestWriteEvidence & {
    method: string;
    requestParams?: unknown;
    /** Rechecks caller-owned authority immediately before each physical write. */
    assertCurrent?: () => void;
    assertCurrentAsync?: () => Promise<void>;
  },
) => Promise<T>;

function createScopeCleanupError(message: string): CodexAppServerScopedRequestRejectedError {
  // Every completed scope needs a fresh abort reason, even on success. Skip its
  // unused stack, restoring capture before abort listeners can create diagnostics.
  const stackTraceLimit = Error.stackTraceLimit;
  try {
    Error.stackTraceLimit = 0;
    return new CodexAppServerScopedRequestRejectedError(message);
  } finally {
    Error.stackTraceLimit = stackTraceLimit;
  }
}

// Preserve pre-write rejection identity so callers do not retire a healthy shared client.
function assertRequestOwnerCurrent(assertCurrent?: () => void): void {
  try {
    assertCurrent?.();
  } catch (cause) {
    throw new CodexAppServerScopedRequestRejectedError(
      cause instanceof Error ? cause.message : String(cause),
      { cause },
    );
  }
}

const CODEX_USAGE_ISOLATED_SHUTDOWN = { forceKillDelayMs: 200, exitTimeoutMs: 300 } as const;
const CODEX_ACCOUNT_READ_MAX_TIMEOUT_MS = 4_000;
const CODEX_ACCOUNT_READ_DEADLINE_MARGIN_MS = 250;
const CODEX_USAGE_DEADLINE_RESERVE_MS =
  CODEX_USAGE_ISOLATED_SHUTDOWN.forceKillDelayMs +
  CODEX_USAGE_ISOLATED_SHUTDOWN.exitTimeoutMs +
  CODEX_ACCOUNT_READ_DEADLINE_MARGIN_MS;

type UsageReadOptions = Pick<
  CodexAppServerJsonClientOptions,
  | "signal"
  | "agentDir"
  | "config"
  | "startOptions"
  | "preparedAuth"
  | "authRequirement"
  | "assertCurrent"
> & { timeoutMs: number; authProfileId?: string; freshOnly?: boolean };

/** Only a current, account-matched notification; this fallback never starts a native process. */
export async function readCachedCodexAppServerUsage(options: UsageReadOptions) {
  options.signal?.throwIfAborted();
  options.assertCurrent?.();
  const { readSharedCodexAppServerUsage } = await loadSharedClientUsage();
  const cached = await withAbortableTimeout({
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    timeoutMessage: "codex app-server usage read timed out",
    promise: readSharedCodexAppServerUsage(
      { ...options, abandonSignal: options.signal },
      options.config?.models?.usage?.cacheTtlMs ?? 60_000,
    ),
  });
  options.signal?.throwIfAborted();
  options.assertCurrent?.();
  return cached;
}

/** Reuses live quota notifications, falling back to an isolated read-only app-server session. */
export async function readCodexAppServerUsage(
  options: UsageReadOptions,
): Promise<{ rateLimits: JsonValue; accountEmail?: string }> {
  const deadline = performance.now() + options.timeoutMs;
  const cached = options.freshOnly ? undefined : await readCachedCodexAppServerUsage(options);
  if (cached) {
    // The Gateway report starts its own TTL on reuse: idle data can be up to
    // two TTLs old, while ongoing turns supply newer authoritative notifications.
    return cached;
  }
  const remainingMs = deadline - performance.now();
  if (remainingMs <= 0) {
    throw new Error("codex app-server usage read timed out");
  }
  return await withCodexAppServerJsonClient(
    {
      timeoutMs: remainingMs,
      signal: options.signal,
      timeoutMessage: "codex app-server usage read timed out",
      agentDir: options.agentDir,
      ...(options.authProfileId ? { authProfileId: options.authProfileId } : {}),
      config: options.config,
      startOptions: options.startOptions,
      preparedAuth: options.preparedAuth,
      authRequirement: options.authRequirement,
      assertCurrent: options.assertCurrent,
      isolated: true,
      // A throwaway read-only child: bound shutdown inside the outer usage deadline.
      isolatedShutdown: CODEX_USAGE_ISOLATED_SHUTDOWN,
    },
    async (request) => {
      const rateLimits = await request<JsonValue>({ method: "account/rateLimits/read" });
      const accountEmail = await readCodexAccountEmailBestEffort(request, deadline);
      return { rateLimits, ...(accountEmail ? { accountEmail } : {}) };
    },
  );
}

async function readCodexAccountEmailBestEffort(
  request: CodexAppServerScopedRequest,
  deadline: number,
): Promise<string | undefined> {
  const boundMs = Math.min(
    CODEX_ACCOUNT_READ_MAX_TIMEOUT_MS,
    deadline - performance.now() - CODEX_USAGE_DEADLINE_RESERVE_MS,
  );
  if (boundMs <= 0) {
    return undefined;
  }
  const read = request<CodexGetAccountResponse>({ method: "account/read", requestParams: {} }).then(
    ({ account }) => (account?.type === "chatgpt" ? account.email?.trim() || undefined : undefined),
    () => undefined,
  );
  return await raceWithTimeout(read, boundMs, () => undefined, { ref: false });
}

/**
 * Runs several guarded requests over one acquired client (shared lease or
 * isolated child) so related reads see the same app-server session. Shared
 * startup has its own budget; the callback shares the caller's request budget.
 */
export async function withCodexAppServerJsonClient<T>(
  params: CodexAppServerJsonClientOptions & {
    timeoutMessage?: string;
    // Bounds the isolated-client shutdown. Callers on a tight result deadline
    // pass a small budget so cleanup cannot breach the outer timeout; defaults
    // to the conservative graceful/force-kill window used elsewhere.
    isolatedShutdown?: { exitTimeoutMs?: number; forceKillDelayMs?: number };
  },
  run: (
    request: CodexAppServerScopedRequest,
    client: CodexAppServerClient,
    scope: { assertCurrent: () => void; abort: (reason: Error) => void },
  ) => Promise<T>,
): Promise<T> {
  const timeoutMs = params.timeoutMs ?? 60_000;
  const acquireTimeoutMs = params.isolated
    ? timeoutMs
    : resolveCodexStartupTimeoutMs({
        requestTimeoutMs: resolveCodexAppServerRequestTimeoutMs(params.pluginConfig),
      });
  const timeoutMessage = params.timeoutMessage ?? "codex app-server request timed out";
  const startedAt = performance.now();
  const scopePhase: { current: CodexControlRequestPhase } = { current: "prepare" };
  let errorPhase: CodexControlRequestPhase | undefined;
  let deadlinePhase: CodexControlRequestPhase | undefined;
  const setPhase = (phase: CodexControlRequestPhase) => {
    scopePhase.current = phase;
    observeControl(params.controlObservation, phase);
  };
  setPhase("prepare");
  const timeoutController = new AbortController();
  const abort = () => timeoutController.abort(params.signal?.reason);
  params.signal?.addEventListener("abort", abort, { once: true });
  if (params.signal?.aborted) {
    abort();
  }
  let deadline =
    Number.isFinite(acquireTimeoutMs) && acquireTimeoutMs > 0
      ? performance.now() + acquireTimeoutMs
      : undefined;
  const isPastDeadline = () => deadline !== undefined && performance.now() >= deadline;
  const throwIfAbandoned = () => {
    if (timeoutController.signal.aborted && timeoutController.signal.reason instanceof Error) {
      throw timeoutController.signal.reason;
    }
    if (timeoutController.signal.aborted || isPastDeadline()) {
      throw new CodexAppServerScopedRequestRejectedError(timeoutMessage);
    }
  };
  const remainingTimeoutMs = () => {
    throwIfAbandoned();
    return deadline === undefined ? timeoutMs : Math.max(1, deadline - performance.now());
  };

  try {
    throwIfAbandoned();
    return await withAbortableTimeout({
      signal: timeoutController.signal,
      timeoutMs: params.isolated ? timeoutMs : acquireTimeoutMs + timeoutMs,
      timeoutMessage,
      promise: (async () => {
        const { prepareCodexAppServerDirectSandboxBypassBlock } = await loadSandboxGuard();
        const {
          createIsolatedCodexAppServerClient,
          getLeasedSharedCodexAppServerClient,
          releaseLeasedSharedCodexAppServerClient,
        } = await loadSharedClient();
        errorPhase = undefined;
        setPhase("prepare");
        throwIfAbandoned();
        const acquireClient = params.isolated
          ? createIsolatedCodexAppServerClient
          : getLeasedSharedCodexAppServerClient;
        const acquireOptions = {
          startOptions: params.startOptions,
          pluginConfig: params.pluginConfig,
          timeoutMs: remainingTimeoutMs(),
          authProfileId: params.authProfileId,
          authProfileStore: params.authProfileStore,
          authBindingFingerprint: params.authBindingFingerprint,
          preparedAuth: params.preparedAuth,
          authRequirement: params.authRequirement,
          agentDir: params.agentDir,
          config: params.config,
          abandonSignal: timeoutController.signal,
          assertCurrent: params.assertCurrent,
          assertCurrentAsync: params.assertCurrentAsync,
        };
        setPhase("acquire-client");
        const client = await acquireClient(acquireOptions);
        let scopeActive = true;
        const assertCurrent = () => {
          throwIfAbandoned();
          if (!scopeActive) {
            throw new CodexAppServerScopedRequestRejectedError(
              "Codex app-server request scope is closed",
            );
          }
          assertRequestOwnerCurrent(params.assertCurrent);
        };
        try {
          throwIfAbandoned();
          if (!params.isolated) {
            deadline =
              Number.isFinite(timeoutMs) && timeoutMs > 0
                ? performance.now() + timeoutMs
                : undefined;
          }
          setPhase("prepare");
          const scopedRequest: CodexAppServerScopedRequest = async <R>(
            request: Parameters<CodexAppServerScopedRequest>[0],
          ) => {
            setPhase("prepare");
            const sandboxGuard = await prepareCodexAppServerDirectSandboxBypassBlock({
              method: request.method,
              requestParams: request.requestParams,
              config: params.config,
              isolated: params.isolated,
              confirmedAccountReset: params.confirmedAccountReset,
              sessionKey: params.sessionKey,
              sessionId: params.sessionId,
              agentId: params.agentId,
              storePath: params.storePath,
            });
            try {
              if (sandboxGuard.block) {
                throw new CodexAppServerScopedRequestRejectedError(sandboxGuard.block);
              }
              const method = request.method;
              const requestParams = request.requestParams;
              const attemptWaiterFinished =
                method === "thread/list"
                  ? params.controlObservation?.attemptWaiterFinished
                  : undefined;
              const requestOptions = {
                timeoutMs: remainingTimeoutMs(),
                signal: timeoutController.signal,
                onRequestWrite: request.onRequestWrite,
                onIngressRejected: request.onIngressRejected,
                ...(attemptWaiterFinished ? { attemptWaiterFinished } : {}),
                ...(params.catalogPreview
                  ? {
                      catalogPreview: true as const,
                      catalogPreviewCache: params.catalogPreviewCache,
                      catalogRows: params.catalogRows,
                    }
                  : {}),
                assertCurrent: () => {
                  assertCurrent();
                  request.assertCurrent?.();
                },
                withCurrent: async (write: () => void) => {
                  await params.assertCurrentAsync?.();
                  await request.assertCurrentAsync?.();
                  await sandboxGuard.assertCurrent();
                  await params.assertDispatchCurrentAsync?.();
                  write();
                },
              };
              setPhase("client-request");
              return await client.request<R>(method, requestParams, requestOptions);
            } finally {
              sandboxGuard.release();
            }
          };
          return await withAbortableTimeout({
            timeoutMs: remainingTimeoutMs(),
            timeoutMessage,
            signal: timeoutController.signal,
            promise: run(scopedRequest, client, {
              assertCurrent,
              abort: (reason) => {
                if (scopeActive) {
                  timeoutController.abort(reason);
                }
              },
            }),
          });
        } catch (error) {
          errorPhase = scopePhase.current;
          if (isPastDeadline()) {
            deadlinePhase = errorPhase;
          }
          throw error;
        } finally {
          scopeActive = false;
          setPhase("release-client");
          const requestErrorPhase = errorPhase;
          const requestDeadlinePhase = deadlinePhase;
          errorPhase = scopePhase.current;
          deadlinePhase = undefined;
          if (params.isolated) {
            // Wait for the child to actually exit (with a SIGKILL fallback) so
            // the parent process doesn't hang on an orphaned codex app-server.
            // The stdio bin shim does not always propagate stdin EOF to the
            // underlying codex binary, so the unref'd close() path can leave
            // the child running and keep the parent's event loop alive.
            await client.closeAndWait({
              exitTimeoutMs: params.isolatedShutdown?.exitTimeoutMs ?? 2_000,
              forceKillDelayMs: params.isolatedShutdown?.forceKillDelayMs ?? 250,
            });
          } else {
            releaseLeasedSharedCodexAppServerClient(client);
          }
          // A thrown cleanup error owns its phase; only successful cleanup restores it.
          errorPhase = requestErrorPhase;
          deadlinePhase = requestDeadlinePhase;
        }
      })(),
    });
  } catch (error) {
    const deadlineObserved = isPastDeadline();
    observeControl(
      params.controlObservation,
      deadlinePhase ?? (deadlineObserved ? scopePhase.current : (errorPhase ?? scopePhase.current)),
      { error, deadlineObserved },
    );
    if (deadlineObserved) {
      try {
        if (areDiagnosticsEnabledForProcess() && embeddedAgentLog.isEnabled("warn")) {
          const phase = deadlinePhase ?? errorPhase ?? scopePhase.current;
          embeddedAgentLog.warn("codex app-server scope timed out", {
            phase,
            timeoutMs: phase === "acquire-client" ? acquireTimeoutMs : timeoutMs,
            elapsedMs: Math.round(performance.now() - startedAt),
          });
        }
      } catch {
        // Diagnostic sinks must not replace the timeout or prevent scope cleanup.
      }
    }
    if (
      (errorPhase ?? scopePhase.current) === "acquire-client" &&
      (deadlineObserved ||
        (isNativeError(error) && isCodexAppServerStartupError(error, "timed_out")))
    ) {
      const message =
        "Codex app-server startup exceeded its wait budget. Retry this request; if it persists, check the Gateway logs.";
      throw new AgentHarnessPreflightError(message, {
        cause: error,
        userMessage: message,
        scope: "harness",
      });
    }
    if (deadlineObserved) {
      throw new Error(timeoutMessage, { cause: error });
    }
    throw error;
  } finally {
    params.signal?.removeEventListener("abort", abort);
    // `withTimeout` only stops awaiting. Abort the shared operation before its
    // timeout becomes observable so no delayed acquire can issue a request or retry.
    timeoutController.abort(createScopeCleanupError(timeoutMessage));
  }
}
