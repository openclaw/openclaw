import { setImmediate as yieldToScheduler } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { codeModeGcAttribution, logCodeModeFailure } from "../logging/code-mode-diagnostic.js";
import type { AgentRunApprovalWait } from "./agent-run-approval-wait.js";
import { readToolTurnHandoff, runWithToolTurnHandoffContext } from "./agent-tools.abort.js";
import {
  codeModeReplayIdForToolCall,
  isCodeModeSwarmAvailable,
  requiresCodeModeCompletion,
} from "./code-mode-bridge.js";
import type { CodeModeCatalogProjection } from "./code-mode-catalog.js";
import {
  usableResumeBudgetMs,
  waitForCodeModePending,
  waitForRequiredCodeModePending,
  isCodeModePendingReady,
  type CodeModeCallBudget,
} from "./code-mode-execution-budget.js";
import type {
  CodeModeExecutorContinuation,
  CodeModeExecutorInlineHost,
} from "./code-mode-executor-types.js";
import { runCodeModeExecutor } from "./code-mode-executor.js";
import {
  captureCodeModeValue,
  CodeModeOutputState,
  EMPTY_CODE_MODE_OUTPUT,
} from "./code-mode-json.js";
import type { CodeModeNamespaceRuntime } from "./code-mode-namespaces.js";
import { prepareCodeModeNodeCatalog } from "./code-mode-node-input.js";
import { getPreparedCodeModeCatalog } from "./code-mode-prepared-catalog.js";
import {
  CODE_MODE_WORKER_WATCHDOG_GRACE_MS,
  codeModeFailureCode,
  codeModeFailureMessage,
  createCodeModeApiFilesForRun,
  toToolSearchConfig,
  type CodeModeConfig,
  type CodeModeWorkerResult,
  type PendingBridgeRequest,
} from "./code-mode-runtime.js";
import { commitCodeModeSessionStore } from "./code-mode-session-store.js";
import {
  activeRuns,
  cancelPendingBridgeStates,
  cancelPendingBridgeStatesById,
  codeModeAbortedResult,
  createCodeModeRunOwner,
  createPendingBridgeStates,
  hasAvailableCodeModeRunSlot,
  pendingBridgeStatesForSettlement,
  removeExpiredRuns,
  reserveActiveRunSlot,
  resumingRunIds,
  takeSettledBridgeRequests,
  storeSuspendedRun,
  telemetry,
  type PendingBridgeState,
  type CodeModeBridgeDispatchState,
  type CodeModeRunOwner,
} from "./code-mode-state.js";
import { resolveCodeModeWaitRun } from "./code-mode-wait-errors.js";
import { isErrorFromAgentRunStop } from "./run-termination.js";
import type { AgentToolUpdateCallback } from "./runtime/index.js";
import type { ToolResultBudget } from "./tool-result-limits.js";
import { resolveCatalog } from "./tool-search-catalog.js";
import { ToolSearchRuntime } from "./tool-search-runtime.js";
import type { ToolSearchToolContext } from "./tool-search-types.js";
import { ToolInputError } from "./tools/common.js";

const handoffRows = new WeakMap<CodeModeRunOwner, { toolCallId: string }>();
const bridgeRequestNames = new WeakMap<PendingBridgeState, string>();

export async function runCodeModeExec(params: {
  toolCallId: string;
  ctx: ToolSearchToolContext;
  config: CodeModeConfig;
  resultBudget?: ToolResultBudget;
  code: string;
  assistantTurnId?: string;
  awaitResults?: boolean;
  signal?: AbortSignal;
  onUpdate?: AgentToolUpdateCallback;
  onRuntime?: (runtime: ToolSearchRuntime) => void;
  onCatalogOnlyCompletion?: (count: number) => void;
}) {
  removeExpiredRuns();
  const { config } = params;
  const codeModeReplayId = codeModeReplayIdForToolCall(
    params.ctx,
    params.toolCallId,
    params.code,
    params.assistantTurnId,
  );
  const runtime = new ToolSearchRuntime(params.ctx, toToolSearchConfig(config), {
    prepareInput: true,
    validateInput: true,
    callIdScope: codeModeReplayId.replace(/^cm_replay_/, ""),
  });
  params.onRuntime?.(runtime);
  const bridgeDispatch: CodeModeBridgeDispatchState = { started: false, catalogCalls: 0 };
  const budget: CodeModeCallBudget = { deadlineMs: performance.now() + config.timeoutMs };
  const entries = resolveCatalog(params.ctx).entries;
  const prepared = getPreparedCodeModeCatalog(entries);
  const { namespaceRuntime, catalogProjection } = prepared;
  const swarmEnabled = isCodeModeSwarmAvailable(params.ctx, entries);
  const workerCatalog = (prepared.workerCatalogs[Number(swarmEnabled)] ??=
    prepareCodeModeNodeCatalog({
      catalog: catalogProjection.guestBindings,
      namespaces: namespaceRuntime.descriptors,
      apiFiles: createCodeModeApiFilesForRun(namespaceRuntime, swarmEnabled),
      swarmEnabled,
    }));
  const owner = createCodeModeRunOwner(params.ctx, config, params.awaitResults, true);
  handoffRows.set(owner, { toolCallId: params.toolCallId });
  const { approvalWait } = owner;
  const signal = owner.bindCall(params.signal);
  const output = new CodeModeOutputState(config.maxOutputBytes, params.resultBudget);
  const pending: PendingBridgeState[] = [];
  let releaseReservation: (() => void) | undefined;
  const context = {
    owner,
    output,
    budget,
    parentToolCallId: params.toolCallId,
    onCatalogOnlyCompletion: params.onCatalogOnlyCompletion,
    toolCallId: params.toolCallId,
    codeModeReplayId,
    ctx: params.ctx,
    config,
    runtime,
    catalogProjection,
    namespaceRuntime,
    bridgeDispatch,
    approvalWait,
    signal,
    onUpdate: params.onUpdate,
  };
  const inlineHost = createInlineHost(context, pending, () => {
    // Required completion cannot publish a suspended run, so it needs no slot.
    // This also keeps existing process results collectable at suspension capacity.
    if (!owner.completionRequired) {
      releaseReservation ??= reserveActiveRunSlot();
    }
  });
  try {
    const remainingMs = budget.deadlineMs - performance.now();
    if (remainingMs <= 0) {
      throw new Error("interrupted");
    }
    const result = await owner.runExecution(() =>
      runCodeModeExecutor(
        {
          kind: "exec",
          retainFinalValue: true,
          source: params.code,
          config: { ...config, timeoutMs: remainingMs },
          ...workerCatalog,
        },
        {
          timeoutMs: remainingMs + CODE_MODE_WORKER_WATCHDOG_GRACE_MS,
          executor: config.executor,
          runtimeConfig: params.ctx.runtimeConfig ?? params.ctx.config,
          signal,
          inlineHost,
        },
      ),
    );
    output.append(result.output);
    return await settleCodeModeResult({
      ...context,
      pending,
      reservedActiveRunSlot: releaseReservation !== undefined,
      result,
    });
  } catch (error) {
    const handoff = takeToolTurnHandoffResult(context);
    if (handoff) {
      return handoff;
    }
    const code = signal.aborted ? ("aborted" as const) : codeModeFailureCode(error);
    const failurePhase = code === "invalid_input" ? "input" : "host";
    inlineHost.onFailure?.(error, failurePhase);
    return output.takeResult(
      {
        status: "failed" as const,
        code,
        failurePhase,
        bridgeDispatchStarted: bridgeDispatch.started,
        telemetry: telemetry(runtime),
      },
      { error: signal.aborted ? "code mode execution aborted" : codeModeFailureMessage(error) },
      runtime.hasNetworkContent(),
    );
  } finally {
    releaseReservation?.();
    approvalWait.onChange = undefined;
    if (!activeRuns.has(owner.runId)) {
      await owner.close();
    }
  }
}

type CodeModeSettlementContext = {
  onCatalogOnlyCompletion?: (count: number) => void;
  owner: CodeModeRunOwner;
  result: CodeModeWorkerResult;
  output: CodeModeOutputState;
  parentToolCallId: string;
  toolCallId: string;
  codeModeReplayId: string;
  ctx: ToolSearchToolContext;
  config: CodeModeConfig;
  runtime: ToolSearchRuntime;
  catalogProjection: CodeModeCatalogProjection;
  namespaceRuntime: CodeModeNamespaceRuntime;
  budget: CodeModeCallBudget;
  pending?: PendingBridgeState[];
  reservedActiveRunSlot?: boolean;
  bridgeDispatch: CodeModeBridgeDispatchState;
  approvalWait: AgentRunApprovalWait;
  signal: AbortSignal;
  onUpdate?: AgentToolUpdateCallback;
};

function takeToolTurnHandoffResult(
  params: Pick<
    CodeModeSettlementContext,
    "output" | "runtime" | "signal" | "parentToolCallId" | "toolCallId" | "config"
  >,
) {
  const handoff = readToolTurnHandoff(params.signal.reason);
  if (
    !handoff ||
    (handoff.toolCallId !== params.parentToolCallId && handoff.toolCallId !== params.toolCallId)
  ) {
    return undefined;
  }
  // An idle handoff can precede binding the wait's already-aborted call signal.
  // Bind accepted evidence when its receipt is delivered, not only when it is minted.
  handoff.toolCallId = params.toolCallId;
  return params.output.takeResult(
    { status: "completed" as const, telemetry: telemetry(params.runtime) },
    { value: captureCodeModeValue(handoff.receipt, params.config.maxOutputBytes) },
    params.runtime.hasNetworkContent(),
  );
}

function dispatchCodeModeRequests(
  params: Omit<CodeModeSettlementContext, "result">,
  pending: PendingBridgeState[],
  requests: PendingBridgeRequest[],
): void {
  if (requiresCodeModeCompletion(requests, params.catalogProjection)) {
    params.owner.requireCompletion();
  }
  const pendingIds = new Set(pending.map((entry) => entry.id));
  const newPendingRequests = requests.filter((request) => !pendingIds.has(request.id));
  // Watchdog grace permits checkpoint/cleanup, never admission of new effects.
  if (newPendingRequests.length > 0 && params.budget.deadlineMs <= performance.now()) {
    throw new Error("interrupted");
  }
  for (const request of newPendingRequests) {
    params.signal.throwIfAborted();
    const name =
      request.method === "callValue" && typeof request.args[0] === "string"
        ? request.args[0]
        : request.method === "namespace"
          ? [request.args[0], ...(Array.isArray(request.args[1]) ? request.args[1] : [])].join(".")
          : request.method;
    const acceptedCall = { id: request.id, name };
    const states = runWithToolTurnHandoffContext(
      {
        owner: params.owner,
        toolCallId: () => handoffRows.get(params.owner)?.toolCallId ?? params.toolCallId,
        calls: () => {
          const completedCalls = [acceptedCall];
          const cancelledCalls: typeof completedCalls = [];
          for (const entry of pending) {
            if (entry.id !== acceptedCall.id) {
              (entry.settled ? completedCalls : cancelledCalls).push({
                id: entry.id,
                name: bridgeRequestNames.get(entry) ?? entry.method,
              });
            }
          }
          return { completedCalls, cancelledCalls };
        },
      },
      () =>
        createPendingBridgeStates([request], {
          inbox: params.owner.inbox,
          results: params.owner.results,
          sessionStore: params.owner.sessionStore,
          runtime: params.runtime,
          catalogProjection: params.catalogProjection,
          namespaceRuntime: params.namespaceRuntime,
          parentToolCallId: params.parentToolCallId,
          codeModeRunId: params.codeModeReplayId,
          remainingMs: params.budget.deadlineMs - performance.now(),
          completionRequired: params.owner.completionRequired,
          activeRunId: params.owner.runId,
          ctx: params.ctx,
          signal: params.signal,
          onUpdate: params.onUpdate,
          bridgeDispatch: params.bridgeDispatch,
        }),
    );
    for (const state of states) {
      bridgeRequestNames.set(state, name);
      pending.push(state);
    }
  }
}

function codeModeDiagnosticError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }
  // Worker notifications serialize Errors. Only native names may select a diagnostic category.
  const name = isRecord(error) ? error.name : undefined;
  const Constructor =
    [EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError].find(
      (candidate) => candidate.name === name,
    ) ?? Error;
  return new Constructor(codeModeFailureMessage(error));
}

function createInlineHost(
  params: Omit<CodeModeSettlementContext, "result">,
  pending: PendingBridgeState[],
  reserve: () => void,
  onInputConsumed?: () => void,
): CodeModeExecutorInlineHost {
  return {
    gcAttribution: codeModeGcAttribution(params.owner.runId, params.ctx.sessionKey),
    onWorkerAssigned: (workerId) => {
      params.bridgeDispatch.workerId = workerId;
    },
    onFailure: (error, failurePhase, workerId = params.bridgeDispatch.workerId) => {
      // The bridge already recorded the original cause before guest projection.
      if (failurePhase === "bridge") {
        return;
      }
      logCodeModeFailure(codeModeDiagnosticError(error), {
        stoppedByOwner: failurePhase === "host" && isErrorFromAgentRunStop(error, params.signal),
        sessionId: params.ctx.sessionId,
        sessionKey: params.ctx.sessionKey,
        runId: params.ctx.runId,
        toolCallId: params.parentToolCallId,
        codeModeRunId: params.owner.runId,
        workerId,
        failurePhase,
        bridgeDispatchStarted: params.bridgeDispatch.started,
      });
    },
    onInputConsumed,
    onNetworkContent: () => params.runtime.observeNetworkContent(params.parentToolCallId),
    onBoundary: async (boundary, context) => {
      params.output.append(boundary.output);
      cancelPendingBridgeStatesById(pending, boundary.canceledRequestIds);
      if (boundary.pendingRequests.some((request) => request.method === "yield")) {
        return { kind: "checkpoint" };
      }
      // Own an existing run slot before any host effect, through internal parking.
      reserve();
      dispatchCodeModeRequests(params, pending, boundary.pendingRequests);
      // A ready required reply needs no checkpoint. Give immediate bridge promise
      // chains one turn to settle, charged to the original allowance. Actual waits
      // still park to pause guest time and release compute; pressure always wins.
      const signal = AbortSignal.any([params.signal, context.signal, context.yieldSignal]);
      if (params.owner.completionRequired) {
        if (signal.aborted || params.budget.deadlineMs <= performance.now()) {
          return { kind: "checkpoint" };
        }
        await yieldToScheduler();
        if (!isCodeModePendingReady(pending, boundary.settlementMode)) {
          return { kind: "checkpoint" };
        }
      }
      // Pressure parks the VM, never the cell-owned host operations.
      const ready = await waitForCodeModePending(
        pending,
        boundary.settlementMode,
        params.budget,
        params.approvalWait,
        signal,
        params.owner.registerAwaiting,
      );
      // The host timer owns exhaustion; do not open a second wait after checkpointing.
      if (!ready && !signal.aborted) {
        params.budget.deadlineMs = performance.now();
      }
      const timeoutMs = params.budget.deadlineMs - performance.now();
      if (!ready || signal.aborted || timeoutMs <= 0) {
        return { kind: "checkpoint" };
      }
      const delivery = takeSettledBridgeRequests(pending);
      const unresolved = pending.filter((entry) => !entry.settled);
      pending.splice(0, pending.length, ...unresolved);
      return {
        kind: "continue",
        timeoutMs,
        settledRequests: delivery.requests,
        pendingRequests: pending.map(({ id, method, args }) => ({ id, method, args })),
        onConsumed: delivery.release,
      };
    },
  };
}

async function resumeCodeModeExecution(
  params: Omit<CodeModeSettlementContext, "result">,
  continuation: CodeModeExecutorContinuation,
  pending: PendingBridgeState[],
  delivery: ReturnType<typeof takeSettledBridgeRequests>,
  timeoutMs: number,
): Promise<CodeModeWorkerResult> {
  // Delivery remains owned until the worker consumes it or the resume fails.
  try {
    return await params.owner.runExecution(() =>
      runCodeModeExecutor(
        {
          kind: "resume",
          retainFinalValue: true,
          continuation,
          config: { ...params.config, timeoutMs },
          settledRequests: delivery.requests,
          pendingRequests: pending.map(({ id, method, args }) => ({ id, method, args })),
        },
        {
          timeoutMs: timeoutMs + CODE_MODE_WORKER_WATCHDOG_GRACE_MS,
          executor: params.config.executor,
          signal: params.signal,
          inlineHost: createInlineHost(params, pending, () => {}, delivery.release),
        },
      ),
    );
  } finally {
    delivery.release();
  }
}

async function settleCodeModeResult(params: CodeModeSettlementContext) {
  let result = params.result;
  const pending = params.pending ?? [];
  if (result.status === "waiting") {
    cancelPendingBridgeStatesById(pending, result.canceledRequestIds);
  }
  const output = params.output;
  // One exec/wait call shares a single monotonic deadline across its initial
  // worker run and this inline settle phase, so auto-draining bridge calls
  // cannot stack a second full `timeoutMs` budget on top of the run that
  // produced them. The deadline is also the only bound on sequential drain
  // rounds; maxPendingToolCalls stays a per-batch concurrency cap enforced in
  // the worker.
  const abortedResult = () => takeToolTurnHandoffResult(params) ?? codeModeAbortedResult(params);
  const parkSnapshot = (
    waiting: Extract<CodeModeWorkerResult, { status: "waiting" }>,
    remainingRequiredBudgetMs?: number,
  ) =>
    storeSuspendedRun(
      {
        owner: params.owner,
        replayId: params.codeModeReplayId,
        pending,
        settlementMode: waiting.settlementMode,
        continuation: waiting.continuation,
        parentToolCallId: params.parentToolCallId,
        ctx: params.ctx,
        config: params.config,
        runtime: params.runtime,
        catalogProjection: params.catalogProjection,
        namespaceRuntime: params.namespaceRuntime,
        output,
        bridgeDispatch: params.bridgeDispatch,
      },
      remainingRequiredBudgetMs,
    );
  // Bridge tool calls (search/describe/call/namespace) run through the same
  // policy-checked executor whether the model awaits them one at a time or in a
  // batch, so resolve them inline within the exec deadline and resume the VM
  // instead of forcing a `wait` round-trip per await. Only explicit
  // yield_control hands control back to the model; a call that outlives the
  // deadline still falls back to a suspended snapshot below.
  while (
    result.status === "waiting" &&
    (result.pendingRequests.length > 0 ||
      (params.owner.completionRequired && pending.length > 0)) &&
    result.pendingRequests.every((request) => request.method !== "yield")
  ) {
    const remainingMs = params.budget.deadlineMs - performance.now();
    if (remainingMs <= 0) {
      if (params.owner.completionRequired) {
        throw new Error("interrupted");
      }
      break;
    }
    if (params.signal?.aborted) {
      cancelPendingBridgeStates(pending);
      return abortedResult();
    }
    let releaseReservation: (() => void) | undefined;
    try {
      if (!params.reservedActiveRunSlot && !params.owner.completionRequired) {
        releaseReservation = reserveActiveRunSlot();
      }
      dispatchCodeModeRequests(params, pending, result.pendingRequests);
      let ready: boolean;
      const hasPendingGuestTimer = pendingBridgeStatesForSettlement(
        pending,
        result.settlementMode,
      ).some((entry) => entry.method === "sleep" && !entry.settled);
      if (params.owner.completionRequired && !hasPendingGuestTimer) {
        // Preserve the unused execution allowance across the off-VM wait. Never
        // grant a fresh slice: guest work, admission, checkpoint and restore still
        // spend the original budget. Run and tool deadlines keep their own clocks.
        const remainingBudgetMs = params.budget.deadlineMs - performance.now();
        if (remainingBudgetMs <= 0) {
          throw new Error("interrupted");
        }
        const yielded = await waitForRequiredCodeModePending(
          pending,
          result.settlementMode,
          params,
          () => {
            if (!params.reservedActiveRunSlot && !releaseReservation) {
              if (!hasAvailableCodeModeRunSlot()) {
                return false;
              }
              releaseReservation = reserveActiveRunSlot();
            }
            return true;
          },
        );
        if (yielded) {
          return parkSnapshot(result, remainingBudgetMs);
        }
        params.budget.deadlineMs = performance.now() + remainingBudgetMs;
        ready = true;
      } else {
        ready = await waitForCodeModePending(
          pending,
          result.settlementMode,
          params.budget,
          params.approvalWait,
          params.signal,
          params.owner.registerAwaiting,
        );
      }
      const resumeBudgetMs = ready
        ? usableResumeBudgetMs(params.budget.deadlineMs, params.config)
        : undefined;
      if (!ready || resumeBudgetMs === undefined) {
        // Abort drops the run instead of parking it: a suspended snapshot for a
        // cancelled call could never be waited on and would pin one of the
        // process-global active-run slots until TTL expiry.
        if (params.signal?.aborted) {
          cancelPendingBridgeStates(pending);
          return abortedResult();
        }
        // Parked rather than resumed: without a usable budget the restore alone
        // would burn the remaining deadline and fail a recoverable run.
        if (params.owner.completionRequired) {
          throw new Error("interrupted");
        }
        return parkSnapshot(result);
      }
      // Deliver the settled frontier only. Unresolved sibling promises remain
      // attached to their original bridge ids across the restored snapshot.
      const delivery = takeSettledBridgeRequests(pending);
      pending.splice(0, pending.length, ...pending.filter((entry) => !entry.settled));
      // Resuming inherits the remaining guest budget; host watchdog grace adds no guest time.
      result = await resumeCodeModeExecution(
        params,
        result.continuation,
        pending,
        delivery,
        resumeBudgetMs,
      );
      output.append(result.output);
      if (result.status === "waiting") {
        cancelPendingBridgeStatesById(pending, result.canceledRequestIds);
      }
    } catch (error) {
      cancelPendingBridgeStates(pending);
      throw error;
    } finally {
      releaseReservation?.();
    }
  }
  if (params.signal?.aborted) {
    cancelPendingBridgeStates(pending);
    return abortedResult();
  }
  if (result.status === "waiting") {
    if (params.owner.completionRequired) {
      throw new ToolInputError(
        "Required Code Mode work cannot yield an unfinished program. Finish the program or cancel the run; do not replay completed actions.",
      );
    }
    let releaseReservation: (() => void) | undefined;
    try {
      // Reserve before launching fresh work; transferred snapshots must
      // obey the same process-wide active-run cap as initial suspensions.
      if (!params.reservedActiveRunSlot) {
        releaseReservation = reserveActiveRunSlot();
      }
      dispatchCodeModeRequests(params, pending, result.pendingRequests);
      return parkSnapshot(result);
    } catch (error) {
      cancelPendingBridgeStates(pending);
      throw error;
    } finally {
      releaseReservation?.();
    }
  }
  // Defensive cleanup covers aborts or terminal failures; successful runs have
  // already drained every dispatched call before releasing their snapshot.
  cancelPendingBridgeStates(pending);
  const handoff = takeToolTurnHandoffResult(params);
  if (handoff) {
    return handoff;
  }
  const storeWarning =
    result.status === "completed"
      ? await commitCodeModeSessionStore(params.owner.sessionStore)
      : undefined;
  const channels = {
    ...(result.status === "completed" ? { value: result.value } : {}),
    ...(result.status === "failed" ? { error: result.error } : {}),
  };
  const metadata = {
    ...(result.status === "failed"
      ? {
          status: result.status,
          code: result.code,
          failurePhase: result.failurePhase,
          bridgeDispatchStarted: params.bridgeDispatch.started,
        }
      : { status: result.status }),
    telemetry: telemetry(params.runtime),
    ...(storeWarning ? { warnings: [storeWarning] } : {}),
  };
  const networkContent = params.runtime.hasNetworkContent();
  const delivered = output.takeResult(metadata, channels, networkContent, (source) => {
    params.bridgeDispatch.catalogCalls = undefined;
    return params.owner.results.retain(source, networkContent);
  });
  if (result.status === "completed" && !pending.length && params.bridgeDispatch.catalogCalls) {
    params.onCatalogOnlyCompletion?.(params.bridgeDispatch.catalogCalls);
  }
  return delivered;
}

export async function runWait(params: {
  toolCallId: string;
  ctx: ToolSearchToolContext;
  runId: string;
  signal?: AbortSignal;
  onUpdate?: AgentToolUpdateCallback;
  onRuntime?: (runtime: ToolSearchRuntime) => void;
}) {
  removeExpiredRuns();
  const state = resolveCodeModeWaitRun(params.runId, params.ctx);
  handoffRows.set(state.owner, { toolCallId: params.toolCallId });
  params.onRuntime?.(state.runtime);
  const retainedHandoff = state.owner.takeHandoff(params.toolCallId);
  if (retainedHandoff) {
    await state.owner.close();
    return state.output.takeResult(
      { status: "completed" as const, telemetry: telemetry(state.runtime) },
      { value: captureCodeModeValue(retainedHandoff.receipt, state.config.maxOutputBytes) },
      state.runtime.hasNetworkContent(),
    );
  }
  resumingRunIds.add(state.runId);
  // One wait call shares a single monotonic deadline across draining the prior
  // pending calls, the resume worker, and the inline settle phase.
  const budget: CodeModeCallBudget = {
    deadlineMs: performance.now() + (state.remainingRequiredBudgetMs ?? state.config.timeoutMs),
  };
  const { approvalWait } = state.owner;
  const signal = state.owner.bindCall(
    params.ctx.abortSignal && params.signal
      ? AbortSignal.any([params.ctx.abortSignal, params.signal])
      : (params.signal ?? params.ctx.abortSignal),
  );
  const context = {
    owner: state.owner,
    output: state.output,
    budget,
    parentToolCallId: state.parentToolCallId,
    toolCallId: params.toolCallId,
    codeModeReplayId: state.replayId,
    ctx: state.ctx,
    config: state.config,
    runtime: state.runtime,
    catalogProjection: state.catalogProjection,
    namespaceRuntime: state.namespaceRuntime,
    bridgeDispatch: state.bridgeDispatch,
    approvalWait,
    signal,
    onUpdate: params.onUpdate,
  };
  let releaseActiveRunSlot: (() => void) | undefined;
  try {
    // Active waits own their slot and call deadline; idle expiry applies only after parking.
    releaseActiveRunSlot = reserveActiveRunSlot(state.runId);
    // A required cell can be externally parked only for steering. Its original
    // completion contract (and all dispatched bridge identities) survives wait.
    if (state.owner.completionRequired) {
      return await settleCodeModeResult({
        ...context,
        pending: state.pending,
        reservedActiveRunSlot: true,
        result: {
          status: "waiting",
          continuation: state.continuation,
          settlementMode: state.settlementMode,
          pendingRequests: [],
          canceledRequestIds: [],
          output: EMPTY_CODE_MODE_OUTPUT,
        },
      });
    }
    const ready = await waitForCodeModePending(
      state.pending,
      state.settlementMode,
      budget,
      approvalWait,
      signal,
      state.owner.registerAwaiting,
    );
    const resumeBudgetMs = ready
      ? usableResumeBudgetMs(budget.deadlineMs, state.config)
      : undefined;
    if (!ready || resumeBudgetMs === undefined) {
      if (signal.aborted) {
        return (
          takeToolTurnHandoffResult(context) ?? {
            ...codeModeAbortedResult(state),
            failurePhase: "bridge" as const,
          }
        );
      }
      return storeSuspendedRun(state);
    }

    const delivery = takeSettledBridgeRequests(state.pending);
    const pending = state.pending;
    pending.splice(0, pending.length, ...pending.filter((entry) => !entry.settled));
    // The resumed guest inherits only the remaining shared execution budget;
    // the extra host margin is watchdog grace only.
    const result = await resumeCodeModeExecution(
      context,
      state.continuation,
      pending,
      delivery,
      resumeBudgetMs,
    );
    state.output.append(result.output);
    return await settleCodeModeResult({
      ...context,
      result,
      pending,
      reservedActiveRunSlot: true,
    });
  } catch (error) {
    const handoff = takeToolTurnHandoffResult(context);
    if (handoff) {
      return handoff;
    }
    const aborted = signal.aborted;
    const code = aborted ? ("aborted" as const) : codeModeFailureCode(error);
    const failurePhase = code === "invalid_input" ? "input" : "host";
    logCodeModeFailure(error, {
      stoppedByOwner: isErrorFromAgentRunStop(error, signal),
      sessionId: state.ctx.sessionId,
      sessionKey: state.ctx.sessionKey,
      runId: state.ctx.runId,
      toolCallId: params.toolCallId,
      codeModeRunId: state.runId,
      workerId: state.bridgeDispatch.workerId,
      failurePhase,
      bridgeDispatchStarted: state.bridgeDispatch.started,
    });
    await state.owner.close();
    cancelPendingBridgeStates(state.pending);
    return state.output.takeResult(
      {
        status: "failed" as const,
        code,
        failurePhase,
        bridgeDispatchStarted: state.bridgeDispatch.started,
        telemetry: telemetry(state.runtime),
      },
      { error: aborted ? "code mode execution aborted" : codeModeFailureMessage(error) },
      state.runtime.hasNetworkContent(),
    );
  } finally {
    approvalWait.onChange = undefined;
    releaseActiveRunSlot?.();
    resumingRunIds.delete(state.runId);
    if (!activeRuns.has(state.runId)) {
      await state.owner.close();
    }
  }
}
