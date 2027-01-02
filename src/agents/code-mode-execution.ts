import { setImmediate as yieldToScheduler } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { codeModeGcAttribution, logCodeModeFailure } from "../logging/code-mode-diagnostic.js";
import type { AgentRunApprovalWait } from "./agent-run-approval-wait.js";
import { readToolTurnHandoff, runWithToolTurnHandoffContext } from "./agent-tools.abort.js";
import { getSession } from "./bash-process-registry.js";
import {
  codeModeReplayIdForToolCall,
  isCodeModeSwarmAvailable,
  requiresCodeModeCompletion,
} from "./code-mode-bridge.js";
import type { CodeModeCatalogProjection } from "./code-mode-catalog.js";
import type { CodeModeConfig } from "./code-mode-config.types.js";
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
  type CodeModeWorkerResult,
  type PendingBridgeRequest,
} from "./code-mode-runtime.js";
import { commitCodeModeSessionStore } from "./code-mode-session-store.js";
import { describeStrayExecKeys } from "./code-mode-source.js";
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
  type PendingBridgeState,
  type CodeModeBridgeDispatchState,
  type CodeModeRunOwner,
} from "./code-mode-state.js";
import { nativeProcessToolCallableName, resolveCodeModeWaitRun } from "./code-mode-wait-errors.js";
import { isErrorFromAgentRunStop } from "./run-termination.js";
import type { AgentToolUpdateCallback } from "./runtime/index.js";
import type { ToolResultBudget } from "./tool-result-limits.js";
import { resolveCatalog } from "./tool-search-catalog.js";
import { ToolSearchRuntime } from "./tool-search-runtime.js";
import type { ToolSearchToolContext } from "./tool-search-types.js";
import { ToolInputError } from "./tools/common.js";

export async function runCodeModeExec(params: {
  toolCallId: string;
  ctx: ToolSearchToolContext;
  config: CodeModeConfig;
  resultBudget?: ToolResultBudget;
  code: string;
  assistantTurnId?: string;
  awaitResults?: boolean;
  strayKeys?: readonly string[];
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
  owner.handoffRow.toolCallId = params.toolCallId;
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
    if (result.status === "failed" && result.failurePhase === "input" && params.strayKeys) {
      result.error += describeStrayExecKeys(result.error, params.strayKeys);
    }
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
  handoff.toolCallId = params.toolCallId;
  return params.output.takeResult(
    { status: "completed" as const },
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
  if (newPendingRequests.length > 0 && params.budget.deadlineMs <= performance.now()) {
    throw new Error("interrupted");
  }
  pending.push(
    ...runWithToolTurnHandoffContext(params.owner.handoffRow, () =>
      createPendingBridgeStates(newPendingRequests, {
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
    ),
  );
}

function codeModeDiagnosticError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }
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
      reserve();
      dispatchCodeModeRequests(params, pending, boundary.pendingRequests);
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
      const ready = await waitForCodeModePending(
        pending,
        boundary.settlementMode,
        params.budget,
        params.approvalWait,
        signal,
        params.owner.registerAwaiting,
      );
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

const RUNNING_SHELL_SESSIONS_NAMED = 3;

function runningShellSessionWarning(
  bridgeDispatch: CodeModeBridgeDispatchState,
  ctx: ToolSearchToolContext,
) {
  const running = [...(bridgeDispatch.yieldedShellSessionIds ?? [])].filter((sessionId) => {
    const session = getSession(sessionId);
    return session?.exited === false && session.independentService !== true;
  });
  if (running.length === 0) {
    return undefined;
  }
  const processTool = nativeProcessToolCallableName(ctx);
  const named = running.slice(0, RUNNING_SHELL_SESSIONS_NAMED).join(", ");
  const more = running.length - RUNNING_SHELL_SESSIONS_NAMED;
  const rest =
    more > 0 ? `, and ${more} more${processTool ? ` (${processTool} list shows all)` : ""}` : "";
  const recovery = processTool
    ? `collect them with ${processTool} poll/log by sessionId instead of rerunning them.`
    : "do not rerun them.";
  return `The cell completed, but ${running.length} shell session(s) it started are still running: ${named}${rest}. Their commands may still be producing effects; ${recovery}`;
}

async function settleCodeModeResult(params: CodeModeSettlementContext) {
  let result = params.result;
  const pending = params.pending ?? [];
  if (result.status === "waiting") {
    cancelPendingBridgeStatesById(pending, result.canceledRequestIds);
  }
  const output = params.output;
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
        if (params.signal?.aborted) {
          cancelPendingBridgeStates(pending);
          return abortedResult();
        }
        if (params.owner.completionRequired) {
          throw new Error("interrupted");
        }
        return parkSnapshot(result);
      }
      const delivery = takeSettledBridgeRequests(pending);
      pending.splice(0, pending.length, ...pending.filter((entry) => !entry.settled));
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
  cancelPendingBridgeStates(pending);
  const handoff = takeToolTurnHandoffResult(params);
  if (handoff) {
    return handoff;
  }
  const storeWarning =
    result.status === "completed"
      ? await commitCodeModeSessionStore(params.owner.sessionStore)
      : undefined;
  const shellWarning =
    result.status === "completed"
      ? runningShellSessionWarning(params.bridgeDispatch, params.ctx)
      : undefined;
  const warnings = [storeWarning, shellWarning].filter((warning) => warning !== undefined);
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
    ...(warnings.length ? { warnings } : {}),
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
  state.owner.handoffRow.toolCallId = params.toolCallId;
  params.onRuntime?.(state.runtime);
  const retainedHandoff = state.owner.takeHandoff(params.toolCallId);
  if (retainedHandoff) {
    await state.owner.close();
    return state.output.takeResult(
      { status: "completed" as const },
      { value: captureCodeModeValue(retainedHandoff.receipt, state.config.maxOutputBytes) },
      state.runtime.hasNetworkContent(),
    );
  }
  resumingRunIds.add(state.runId);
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
    releaseActiveRunSlot = reserveActiveRunSlot(state.runId);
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
