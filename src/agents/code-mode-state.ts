import { randomUUID } from "node:crypto";
import {
  isFutureDateTimestampMs,
  resolveExpiresAtMsFromDurationSeconds,
} from "@openclaw/normalization-core/number-coercion";
import {
  createDiagnosticToolExecutionLiveness,
  captureDiagnosticToolExecutionAwaiting,
  recordDiagnosticToolExecutionDeadline,
  type DiagnosticToolExecutionLiveness,
} from "../infra/diagnostic-tool-execution-liveness.js";
import { throwSettledAggregate } from "../infra/error-graph-internal.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { PluginRuntimeCloseRetainedError } from "../plugins/runtime-close-error.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { createPendingPromiseTracker } from "../shared/pending-promises.js";
import { observeAgentRunApprovalWait } from "./agent-run-approval-wait.js";
import {
  raceWithAbortSignal,
  readToolTurnHandoff,
  type ToolTurnHandoffRow,
} from "./agent-tools.abort.js";
import { trackInFlightExecWork } from "./bash-process-control.js";
import type { CodeModeCatalogProjection } from "./code-mode-catalog.js";
import { CODE_MODE_EXEC_TOOL_NAME, CODE_MODE_WAIT_TOOL_NAME } from "./code-mode-control-tools.js";
import type {
  CodeModeExecutorContinuation,
  CodeModeWorkerResult,
} from "./code-mode-executor-types.js";
import type { CodeModeOutputState } from "./code-mode-json.js";
import type { CodeModeNamespaceRuntime } from "./code-mode-namespaces.js";
import { CodeModeProgramDataInbox, type CodeModeReplyLease } from "./code-mode-program-data.js";
import { createCodeModeResultsAccess } from "./code-mode-results.js";
import type {
  CodeModeConfig,
  CodeModeSettlementMode,
  PendingBridgeRequest,
  SettledBridgeRequest,
} from "./code-mode-runtime.js";
import { createCodeModeSessionStoreAccess } from "./code-mode-session-store.js";
import { captureAgentPluginRuntimeRefresh } from "./plugin-runtime-refresh.js";
import type { ToolSearchRuntime } from "./tool-search-runtime.js";
import type { ToolSearchToolContext } from "./tool-search-types.js";
import { ToolInputError } from "./tools/common.js";

const loadCodeModeBridge = createLazyRuntimeModule(() => import("./code-mode-bridge.js"));
type RunBridgeRequest = typeof import("./code-mode-bridge.js").runBridgeRequest;

export type CodeModeBridgeDispatchState = {
  started: boolean;
  catalogCalls?: number;
  workerId?: string;
};

export type PendingBridgeState = PendingBridgeRequest & {
  startedAtMs: number;
  liveness: DiagnosticToolExecutionLiveness;
  reply: CodeModeReplyLease;
  onSettlement?: () => void;
  onDelivery?: (reply: SettledBridgeRequest) => void;
  settled?: boolean;
  settledSequence?: number;
  cancel?: () => void;
};

type CodeModeRunState = {
  runId: string;
  replayId: string;
  parentToolCallId: string;
  ctx: ToolSearchToolContext;
  config: CodeModeConfig;
  continuation: CodeModeExecutorContinuation;
  pending: PendingBridgeState[];
  settlementMode: CodeModeSettlementMode;
  output: CodeModeOutputState;
  expiresAt: number;
  remainingRequiredBudgetMs?: number;
  agentWaitRetainUntil?: number;
  runtime: ToolSearchRuntime;
  catalogProjection: CodeModeCatalogProjection;
  namespaceRuntime: CodeModeNamespaceRuntime;
  bridgeDispatch: CodeModeBridgeDispatchState;
  owner: CodeModeRunOwner;
};

export type CodeModeRunOwner = ReturnType<typeof createCodeModeRunOwner>;

const MAX_ACTIVE_CODE_MODE_RUNS = 64;
const MAX_AGENT_WAIT_SNAPSHOT_TTL_WINDOWS = 4;
const BRIDGE_CLOSED_MESSAGE = "Code Mode tool canceled, expired, or owner lost; start a new run.";
const log = createSubsystemLogger("agents/code-mode");

export const activeRuns = new Map<string, CodeModeRunState>();
export const resumingRunIds = new Set<string>();
const liveRunOwners = new Set<CodeModeRunOwner>();
let activeRunReservations = 0;
let nextPendingBridgeSettlementSequence = 0;
let activeRunExpiryTimer: ReturnType<typeof setTimeout> | undefined;

/** Catalog ownership spans worker legs and continuations; parking never closes the cell. */
export function createCodeModeRunOwner(
  ctx: ToolSearchToolContext,
  config: CodeModeConfig,
  initialRequired = false,
  enableSessionStore = false,
) {
  let required = initialRequired;
  const inbox = new CodeModeProgramDataInbox(config);
  // A parked cell still owns pending calls and their output. Re-admission waits
  // for its final exec/wait result rather than stranding or replaying that work.
  const releaseRuntimeRefresh = captureAgentPluginRuntimeRefresh().hold();
  const runId = `cm_${randomUUID()}`;
  const handoffRow: ToolTurnHandoffRow = {};
  const closed = new AbortController();
  // Observe approvals for the entire cell, including parked gaps.
  const approvalWait = observeAgentRunApprovalWait(ctx);
  const signal = ctx.abortSignal
    ? AbortSignal.any([closed.signal, ctx.abortSignal])
    : closed.signal;
  const sessionStore = enableSessionStore
    ? createCodeModeSessionStoreAccess(ctx, signal)
    : undefined;
  const disposers = ctx.catalogRef
    ? (ctx.catalogRef.onDispose ??= new Set<() => void>())
    : undefined;
  let releaseCall = () => {};
  let registerAwaiting = captureDiagnosticToolExecutionAwaiting();
  let continuation: CodeModeExecutorContinuation | undefined;
  let closing: Promise<void> | undefined;
  const executions = new Set<Promise<CodeModeWorkerResult>>();
  const trackExecution = createPendingPromiseTracker(executions);
  const disposals = new Map<CodeModeExecutorContinuation, Promise<void>>();
  const cleanupFailures = new Map<CodeModeExecutorContinuation, unknown>();
  const disposeContinuation = (value: CodeModeExecutorContinuation): Promise<void> => {
    const current = disposals.get(value);
    if (current) {
      return current;
    }
    const disposal = Promise.resolve().then(() => value.dispose());
    disposals.set(value, disposal);
    void disposal.then(
      () => {
        disposals.delete(value);
        cleanupFailures.delete(value);
      },
      (error: unknown) => {
        cleanupFailures.set(value, error);
        disposals.delete(value);
      },
    );
    return disposal;
  };
  const retainContinuation = async (next?: CodeModeExecutorContinuation): Promise<void> => {
    const previous = continuation;
    continuation = signal.aborted ? undefined : next;
    const retired: Promise<void>[] = [];
    if (previous && previous !== continuation) {
      retired.push(disposeContinuation(previous));
    }
    if (signal.aborted && next && next !== previous) {
      retired.push(disposeContinuation(next));
    }
    const results = await Promise.allSettled(retired);
    throwSettledAggregate(results, "Code Mode continuation cleanup failed");
  };
  const close = (reason?: unknown): Promise<void> => {
    if (closing) {
      return closing;
    }
    const completion = createDeferredCore();
    closing = completion.promise;
    // Event callbacks cannot await close; keep failures visible and owned for shutdown.
    void closing.catch((error: unknown) => {
      log.error("Code Mode cleanup failed", {
        runId,
        error: formatErrorMessage(error),
        failures: [...cleanupFailures.values()].map(formatErrorMessage),
      });
    });
    if (!closed.signal.aborted) {
      releaseCall();
      approvalWait.dispose();
      signal.removeEventListener("abort", onLifetimeAbort);
      disposers?.delete(onCatalogDispose);
      closed.abort(reason);
      inbox.close();
      sessionStore?.close();
      const parked = activeRuns.get(runId);
      if (parked?.owner === owner) {
        // A handoff accepted between observers closes its worker and tools now,
        // but its authenticated receipt still belongs to the next wait.
        if (readToolTurnHandoff(reason)?.row !== handoffRow || resumingRunIds.has(runId)) {
          activeRuns.delete(runId);
        }
        cancelPendingBridgeStates(parked.pending);
      }
      scheduleActiveRunExpiry();
    }
    // Retry only already failed resources; a failure in this attempt stays owned for the next close.
    for (const failed of cleanupFailures.keys()) {
      void disposeContinuation(failed);
    }
    const retained = continuation;
    continuation = undefined;
    if (retained) {
      void disposeContinuation(retained);
    }
    void Promise.resolve()
      .then(async () => {
        // Abort revokes dispatch immediately, but a worker can return its parked handle later.
        await Promise.allSettled(executions);
        while (disposals.size) {
          await Promise.allSettled(disposals.values());
        }
        if (cleanupFailures.size) {
          throw new PluginRuntimeCloseRetainedError(
            new AggregateError(cleanupFailures.values(), "Code Mode continuation cleanup failed"),
          );
        }
        releaseRuntimeRefresh();
        liveRunOwners.delete(owner);
      })
      .then(completion.resolve, (error: unknown) => {
        closing = undefined;
        completion.reject(error);
      });
    return closing;
  };
  const onLifetimeAbort = () => {
    void close(signal.reason);
  };
  const onCatalogDispose = () => {
    void close();
  };
  const owner = {
    get completionRequired() {
      return required;
    },
    requireCompletion() {
      signal.throwIfAborted();
      required = true;
    },
    runId,
    handoffRow,
    signal,
    inbox,
    results: createCodeModeResultsAccess(ctx, config),
    sessionStore,
    close,
    takeHandoff(toolCallId: string) {
      const handoff = readToolTurnHandoff(signal.reason);
      if (handoff?.row !== handoffRow) {
        return undefined;
      }
      handoff.toolCallId = toolCallId;
      activeRuns.delete(runId);
      scheduleActiveRunExpiry();
      return handoff;
    },
    retainContinuation,
    runExecution(operation: () => Promise<CodeModeWorkerResult>): Promise<CodeModeWorkerResult> {
      const execution = Promise.resolve()
        .then(() => {
          signal.throwIfAborted();
          return operation();
        })
        .then(async (result) => {
          await retainContinuation(result.status === "waiting" ? result.continuation : undefined);
          return result;
        });
      return trackExecution(execution);
    },
    approvalWait,
    get registerAwaiting() {
      return registerAwaiting;
    },
    releaseCall() {
      releaseCall();
    },
    bindCall(callSignal?: AbortSignal): AbortSignal {
      releaseCall();
      registerAwaiting = captureDiagnosticToolExecutionAwaiting();
      if (signal.aborted) {
        return signal;
      }
      const combined = callSignal ? AbortSignal.any([signal, callSignal]) : signal;
      const release = () => combined.removeEventListener("abort", onAbort);
      const onAbort = () => {
        // A completed observer cannot cancel a later wait on this same cell.
        if (releaseCall === release) {
          void close(combined.reason);
        }
      };
      releaseCall = release;
      combined.addEventListener("abort", onAbort, { once: true });
      if (combined.aborted) {
        onAbort();
      }
      // Pending work follows the cell, not an observer replaced by a later wait.
      return signal;
    },
  };
  liveRunOwners.add(owner);
  disposers?.add(onCatalogDispose);
  signal.addEventListener("abort", onLifetimeAbort, { once: true });
  if (!ctx.catalogRef?.current || signal.aborted) {
    void close(signal.reason);
  }
  return owner;
}

// One unreferenced timer owns parked continuations even when no later exec or wait
// arrives; otherwise expired runs keep their VM bytes and live tool calls.
function scheduleActiveRunExpiry(): void {
  if (activeRunExpiryTimer) {
    clearTimeout(activeRunExpiryTimer);
    activeRunExpiryTimer = undefined;
  }
  let nextExpiresAt = Number.POSITIVE_INFINITY;
  for (const state of activeRuns.values()) {
    nextExpiresAt = Math.min(nextExpiresAt, state.expiresAt);
  }
  if (!Number.isFinite(nextExpiresAt)) {
    return;
  }
  activeRunExpiryTimer = runInDetachedAsyncContext(() =>
    setTimeout(
      () => {
        activeRunExpiryTimer = undefined;
        removeExpiredRuns();
        scheduleActiveRunExpiry();
      },
      Math.max(1, nextExpiresAt - performance.now()),
    ),
  );
  activeRunExpiryTimer.unref();
}

export function removeExpiredRuns(now = Math.floor(performance.now())): void {
  for (const [runId, state] of activeRuns) {
    if (!isFutureDateTimestampMs(state.expiresAt, { nowMs: now })) {
      // Parked collectors extend idle TTL, bounded so a lost terminal event cannot pin all slots.
      if (
        state.pending?.some((entry) => entry.method === "agentWait" && !entry.settled) &&
        state.agentWaitRetainUntil !== undefined &&
        isFutureDateTimestampMs(state.agentWaitRetainUntil, { nowMs: now })
      ) {
        const renewed = resolveExpiresAtMsFromDurationSeconds(state.config.snapshotTtlSeconds, {
          nowMs: now,
        });
        if (renewed !== undefined) {
          state.expiresAt = Math.min(renewed, state.agentWaitRetainUntil);
          continue;
        }
      }
      disposeCodeModeRun(runId);
    }
  }
}

function disposeCodeModeRun(runId: string): void {
  const state = activeRuns.get(runId);
  activeRuns.delete(runId);
  void state?.owner.close();
  cancelPendingBridgeStates(state?.pending ?? []);
  resumingRunIds.delete(runId);
  scheduleActiveRunExpiry();
}

/** Cancel every cell before its Gateway-owned runtimes disappear. */
export async function disposeAllCodeModeRuns(): Promise<void> {
  const closing = [...liveRunOwners].map((owner) => owner.close());
  activeRuns.clear();
  resumingRunIds.clear();
  scheduleActiveRunExpiry();
  const results = await Promise.allSettled(closing);
  throwSettledAggregate(results, "Code Mode runs failed to close");
}

/** Abort each bridge call whose result has not already reached its guest. */
export function cancelPendingBridgeStates(pending: readonly PendingBridgeState[]): void {
  for (const entry of pending) {
    if (entry.settled) {
      entry.reply.release();
    } else {
      entry.cancel?.();
    }
  }
}

/** Apply restored-guest cancellation to the parent-owned host operations. */
export function cancelPendingBridgeStatesById(
  pending: PendingBridgeState[],
  canceledRequestIds: readonly string[],
): void {
  if (canceledRequestIds.length === 0) {
    return;
  }
  const canceled = new Set(canceledRequestIds);
  const discarded = pending.filter((entry) => canceled.has(entry.id));
  cancelPendingBridgeStates(discarded);
  // The guest removed these requests; no cancellation reply will be delivered.
  // Keep ordinary cancellation catchable, but release guest-discarded leases now.
  for (const entry of discarded) {
    entry.reply.release();
  }
  pending.splice(0, pending.length, ...pending.filter((entry) => !canceled.has(entry.id)));
}

/** Deliver bridge responses in actual settlement order, not request order. */
export function takeSettledBridgeRequests(pending: readonly PendingBridgeState[]) {
  const settled = pending
    .filter((entry) => entry.settled)
    .toSorted((left, right) => (left.settledSequence ?? 0) - (right.settledSequence ?? 0));
  const leases = settled.map((entry) => entry.reply);
  const requests: SettledBridgeRequest[] = [];
  const release = () => {
    for (const lease of leases) {
      lease.release();
    }
    leases.length = 0;
    requests.length = 0;
  };
  try {
    for (const entry of settled) {
      const reply = entry.reply.take();
      requests.push(reply);
      entry.onDelivery?.(reply);
      entry.onDelivery = undefined;
    }
    return { requests, release };
  } catch (error) {
    release();
    throw error;
  }
}

/** Keep every dispatched bridge call required until its guest has received the result. */
export function pendingBridgeStatesForSettlement(
  pending: readonly PendingBridgeState[],
  settlementMode: CodeModeSettlementMode,
): readonly PendingBridgeState[] {
  if (settlementMode.kind === "awaiting") {
    return pending;
  }
  const requiredRequestIds = new Set(settlementMode.requiredRequestIds);
  return pending.filter((entry) => requiredRequestIds.has(entry.id));
}

/** Await the shared guest frontier without guessing native Promise ownership. */
export function waitForPendingBridgeSettlement(
  pending: readonly PendingBridgeState[],
  settlementMode: CodeModeSettlementMode,
  signal?: AbortSignal,
  registerAwaiting?: ReturnType<typeof captureDiagnosticToolExecutionAwaiting>,
): Promise<void> {
  const required = pendingBridgeStatesForSettlement(pending, settlementMode);
  const outstanding = required.filter((entry) => !entry.settled);
  // Workers reject hostless pending guests; headless execution also validates
  // the frontier before reaching this shared settlement helper.
  if (
    signal?.aborted ||
    outstanding.length === 0 ||
    (settlementMode.kind === "awaiting" && outstanding.length !== required.length)
  ) {
    return Promise.resolve();
  }
  // A cell serializes guest frontiers and rejects concurrent waits. Retain only
  // its current observer: Promise.race retains a reaction per losing frontier.
  return new Promise<void>((resolve) => {
    const releaseAwaiting = registerAwaiting?.(() => {
      const now = Date.now();
      return outstanding
        .filter((entry) => !entry.settled)
        .slice(0, 3)
        .map((entry) => ({
          kind: "bridge" as const,
          method: entry.method,
          deadlineAtMs: entry.liveness.deadlineAtMs ?? null,
          elapsedMs: Math.max(0, now - entry.startedAtMs),
        }));
    });
    const finish = () => {
      releaseAwaiting?.();
      for (const entry of outstanding) {
        entry.onSettlement = undefined;
      }
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const onSettlement = () => {
      if (settlementMode.kind === "awaiting" || outstanding.every((entry) => entry.settled)) {
        finish();
      }
    };
    for (const entry of outstanding) {
      entry.onSettlement = onSettlement;
    }
    signal?.addEventListener("abort", finish, { once: true });
  });
}

export function hasAvailableCodeModeRunSlot(): boolean {
  removeExpiredRuns();
  return activeRuns.size + activeRunReservations < MAX_ACTIVE_CODE_MODE_RUNS;
}

export function reserveActiveRunSlot(ownedRunId?: string): () => void {
  if (ownedRunId === undefined) {
    if (!hasAvailableCodeModeRunSlot()) {
      throw new ToolInputError(
        "too many suspended code mode runs. Resume an existing run with wait, or use exec with awaitResults:true to collect an existing tool result without suspending. Do not repeat already-dispatched work.",
      );
    }
  } else {
    const state = activeRuns.get(ownedRunId);
    if (!state) {
      throw new ToolInputError("code mode run is unavailable or expired.");
    }
    activeRuns.delete(ownedRunId);
    scheduleActiveRunExpiry();
  }
  // Resume transfers an existing slot without exposing a free capacity window
  // to concurrent exec calls or rejecting its own run at the global limit.
  activeRunReservations += 1;
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    activeRunReservations = Math.max(0, activeRunReservations - 1);
  };
}

export function createPendingBridgeStates(
  pendingRequests: PendingBridgeRequest[],
  params: Omit<Parameters<RunBridgeRequest>[0], "request" | "reply" | "signal"> & {
    inbox: CodeModeProgramDataInbox;
    activeRunId?: string;
    signal: AbortSignal;
    bridgeDispatch: CodeModeBridgeDispatchState;
  },
): PendingBridgeState[] {
  const deadline = performance.now() + params.remainingMs;
  const recordSearchDiscovery = params.ctx.catalogRef?.recordSearchDiscovery;
  // Pending siblings retain dispatch context, never the original request batch.
  return pendingRequests.map((request) => {
    // Bridge calls start while the guest is parked. The wait tool delivers
    // settled values to the same continuation without replaying host actions.
    const reply = params.inbox.createReply(request.id);
    const abortController = new AbortController();
    const signal = abortController.signal;
    // Relay only while pending: closing a finished cell must not cancel an
    // external operation whose result was already delivered to its guest.
    const onAbort = () => {
      reply.cancel();
      abortController.abort(params.signal.reason);
    };
    params.signal.addEventListener("abort", onAbort, { once: true });
    if (params.signal.aborted) {
      onAbort();
    }
    if (params.bridgeDispatch.catalogCalls !== undefined) {
      // Each of these dispatches is owned by exactly one nested tool lifecycle.
      if (["callValue", "skillsRead", "skillsSearch"].includes(request.method)) {
        params.bridgeDispatch.catalogCalls++;
      } else {
        params.bridgeDispatch.catalogCalls = undefined;
      }
    }
    if (request.method !== "sleep") {
      params.bridgeDispatch.started = true;
    }
    const bridgeParams = {
      activeRunId: params.activeRunId,
      workerId: params.bridgeDispatch.workerId,
      runtime: params.runtime,
      results: params.results,
      sessionStore: params.sessionStore,
      catalogProjection: params.catalogProjection,
      namespaceRuntime: params.namespaceRuntime,
      parentToolCallId: params.parentToolCallId,
      codeModeRunId: params.codeModeRunId,
      reply,
      completionRequired: params.completionRequired,
      ctx: params.ctx,
      request,
      signal,
      onUpdate: params.onUpdate,
      onDeadline: (deadlineAtMs: number) =>
        liveness.run(() => recordDiagnosticToolExecutionDeadline(deadlineAtMs)),
    };
    // Observe nested execution deadlines without publishing a new watchdog allowance.
    const liveness = createDiagnosticToolExecutionLiveness(signal, undefined, (view) => {
      state.liveness = view;
    });
    const invokeBridge = () =>
      liveness.run(() =>
        loadCodeModeBridge().then(({ runBridgeRequest }) => {
          // Cold loading consumes the existing call budget rather than extending it.
          const remainingMs = deadline - performance.now();
          if (remainingMs <= 0) {
            throw new Error("interrupted");
          }
          return runBridgeRequest({ ...bridgeParams, remainingMs });
        }),
      );
    const isExec =
      request.method === "callValue" &&
      typeof request.args[0] === "string" &&
      params.catalogProjection.byCallableName.get(request.args[0])?.id === "openclaw:core:exec";
    const bridgeCall = isExec ? trackInFlightExecWork(invokeBridge) : invokeBridge();
    const completion = raceWithAbortSignal(bridgeCall, signal).catch(() => {
      // Canceled leases are fenced; this cannot retain an arbitrary abort reason.
      reply.settle(false, BRIDGE_CLOSED_MESSAGE);
    });
    const state: PendingBridgeState = {
      ...request,
      startedAtMs: Date.now(),
      liveness: liveness.view,
      reply,
      onDelivery:
        request.method === "search" && recordSearchDiscovery
          ? (delivered) => {
              if (!delivered.ok) {
                return;
              }
              try {
                const result: unknown = JSON.parse(delivered.json);
                if (!Array.isArray(result)) {
                  return;
                }
                recordSearchDiscovery({
                  parentToolCallId: params.parentToolCallId,
                  toolIds: result.flatMap((name) => {
                    const binding =
                      typeof name === "string"
                        ? params.catalogProjection.byCallableName.get(name)
                        : undefined;
                    return binding ? [binding.id] : [];
                  }),
                });
              } catch {
                log.debug("Code Mode search evidence could not be recorded.");
              }
            }
          : undefined,
      cancel: () => {
        reply.cancel();
        abortController.abort(new Error(BRIDGE_CLOSED_MESSAGE));
      },
    };
    void completion.then(() => {
      liveness.close();
      params.signal.removeEventListener("abort", onAbort);
      state.settledSequence = ++nextPendingBridgeSettlementSequence;
      state.settled = true;
      state.cancel = undefined;
      // Only the response is needed until guest replay; live calls keep their own request.
      state.args = [];
      if (state.method === "agentWait" && params.activeRunId) {
        const active = activeRuns.get(params.activeRunId);
        if (active?.pending.includes(state)) {
          const renewed = resolveExpiresAtMsFromDurationSeconds(active.config.snapshotTtlSeconds, {
            nowMs: Math.floor(performance.now()),
          });
          if (renewed !== undefined) {
            active.expiresAt = renewed;
            scheduleActiveRunExpiry();
          }
        }
      }
      state.onSettlement?.();
      state.onSettlement = undefined;
    });
    return state;
  });
}

export function storeSuspendedRun(
  params: Omit<CodeModeRunState, "runId" | "expiresAt" | "agentWaitRetainUntil">,
  remainingRequiredBudgetMs?: number,
) {
  const runId = params.owner.runId;
  if (params.owner.completionRequired && remainingRequiredBudgetMs === undefined) {
    throw new ToolInputError("Required Code Mode work cannot publish an unfinished continuation.");
  }
  if (params.owner.signal.aborted) {
    cancelPendingBridgeStates(params.pending);
    return codeModeAbortedResult(params);
  }
  const now = Math.floor(performance.now());
  const expiresAt = resolveExpiresAtMsFromDurationSeconds(params.config.snapshotTtlSeconds, {
    nowMs: now,
  });
  if (expiresAt === undefined) {
    throw new ToolInputError("code mode run expiry is unavailable.");
  }
  const hasPendingAgentWait = params.pending.some(
    (entry) => entry.method === "agentWait" && !entry.settled,
  );
  const agentWaitRetainUntil = hasPendingAgentWait
    ? resolveExpiresAtMsFromDurationSeconds(
        params.config.snapshotTtlSeconds * MAX_AGENT_WAIT_SNAPSHOT_TTL_WINDOWS,
        { nowMs: now },
      )
    : undefined;
  const state: CodeModeRunState = {
    ...params,
    runId,
    expiresAt,
    agentWaitRetainUntil,
    remainingRequiredBudgetMs,
  };
  const result = params.output.takeResult(
    {
      status: "waiting" as const,
      runId,
      reason:
        remainingRequiredBudgetMs === undefined
          ? codeModeWaitingReason(params.pending)
          : "steering",
      pendingToolCalls: pendingToolCalls(params.pending),
    },
    {},
    params.runtime.hasNetworkContent(),
  );
  // A result that cannot expose its continuation must not leave an unreachable parked cell.
  activeRuns.set(runId, state);
  scheduleActiveRunExpiry();
  // Successful observers can close before the next wait. Parked work remains
  // owned by the parent run, catalog and expiry, not that completed call.
  params.owner.releaseCall();
  return result;
}

export function codeModeAbortedResult(params: {
  bridgeDispatch: CodeModeBridgeDispatchState;
  output: CodeModeOutputState;
  runtime: ToolSearchRuntime;
}) {
  return params.output.takeResult(
    {
      status: "failed" as const,
      code: "aborted" as const,
      failurePhase: params.bridgeDispatch.started ? ("bridge" as const) : ("host" as const),
      bridgeDispatchStarted: params.bridgeDispatch.started,
    },
    { error: "code mode execution aborted" },
    params.runtime.hasNetworkContent(),
  );
}

function codeModeWaitingReason(pending: readonly PendingBridgeState[]): "pending_tools" | "yield" {
  return pending.length > 0 && pending.every((entry) => entry.method === "yield")
    ? "yield"
    : "pending_tools";
}

function pendingToolCalls(pending: readonly PendingBridgeState[]) {
  // Settled calls remain in continuations until the guest consumes their response,
  // but they must not be advertised as outstanding work to exec or wait.
  return pending
    .filter((entry) => !entry.settled)
    .map((entry) => ({ id: entry.id, method: entry.method }));
}

export function telemetry(runtime: ToolSearchRuntime) {
  return {
    ...runtime.telemetry(),
    visibleTools: [CODE_MODE_EXEC_TOOL_NAME, CODE_MODE_WAIT_TOOL_NAME],
  };
}
