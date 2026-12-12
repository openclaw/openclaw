import {
  OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST,
  supportsContextEngineDurableTurnAdvancement,
} from "../../../context-engine/host-compat.js";
import { createAbortError } from "../../../infra/abort-signal.js";
import { freezeDiagnosticTraceContext } from "../../../infra/diagnostic-trace-context.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { projectNestedToolActivityForHooks } from "../../../sessions/nested-tool-activity.js";
import { buildTrajectoryArtifacts } from "../../../trajectory/metadata.js";
import { hasAcceptedSessionSpawn } from "../../accepted-session-spawn.js";
import {
  mergeAgentRunAttemptTerminal,
  projectAgentRunAttemptTerminal,
} from "../../agent-run-terminal-outcome.js";
import { isAgentToolExecutionAvailable } from "../../agent-tool-availability.js";
import { FULL_BOOTSTRAP_COMPLETED_CUSTOM_TYPE } from "../../bootstrap-files.js";
import { hasAnyNonEmptyString } from "../../delivery-evidence-values.js";
import { countActiveToolExecutions } from "../../embedded-agent-subscribe.handlers.tools.start.js";
import { isSignalTimeoutReason } from "../../failover-error.js";
import { runAgentEndSideEffectsAsync } from "../../harness/agent-end-side-effects.js";
import { finalizeHarnessContextEngineTurn } from "../../harness/context-engine-lifecycle.js";
import { bindAgentHarnessHookMessages } from "../../harness/lifecycle-hook-messages.js";
import { captureAgentPluginRuntimeRefresh } from "../../plugin-runtime-refresh.js";
import type { AgentSession, SessionMessageEntry } from "../../sessions/index.js";
import { withSessionManagerAppend } from "../../sessions/session-manager-append-admission.js";
import {
  completedTurnMessageAnchor,
  captureCompletedTurnMessageAnchor,
} from "../../sessions/session-manager-message-anchor.js";
import { runContextEngineMaintenance } from "../context-engine-maintenance.js";
import { hasCommittedMessagingToolDeliveryEvidence } from "../delivery-evidence.js";
import { log } from "../logger.js";
import { markActiveEmbeddedRunAbandoned, type EmbeddedAgentQueueHandle } from "../runs.js";
import { buildEmbeddedForegroundPromptContext } from "./agent-end-context.js";
import { buildEmbeddedAgentHookContext } from "./agent-hook-context.js";
import type { EmbeddedAttemptExecutionPhaseInput } from "./attempt-execution-types.js";
import { readAttemptNestedToolActivity } from "./attempt-nested-tool-activity.js";
import { buildAfterTurnRuntimeContextFromUsage } from "./attempt-prompt-helpers.js";
import { SESSIONS_YIELD_ABORT_REASON } from "./attempt-sessions-yield.js";
import type { settleEmbeddedAttemptStream } from "./attempt-stream-settle.js";
import { hasAsyncActivity } from "./attempt-terminal-evidence.js";
import { captureAgentTerminalSnapshot } from "./attempt-terminal-snapshot.js";
import { shouldFlagCompactionTimeout } from "./compaction-timeout.js";
import type { EmbeddedAttemptDeferredLifecycleOwner } from "./deferred-lifecycle-owner.js";
import { resolveFinalAssistantVisibleText } from "./helpers.js";
import {
  isEmbeddedRunTerminalInterrupted,
  resolveEmbeddedRunAttemptTerminalOutcome,
} from "./terminal-outcome.js";
import type {
  EmbeddedAttemptExternalAbortController,
  EmbeddedAttemptExecutionState,
  EmbeddedRunAttemptParams,
  EmbeddedRunAttemptResult,
  EmbeddedRunAttemptTrajectoryRecorder,
} from "./types.js";

type FinalizeEmbeddedAttemptParams = {
  result: EmbeddedRunAttemptResult;
  trajectoryRecorder?: EmbeddedRunAttemptTrajectoryRecorder | null;
  synthesizedPayloadCount: number;
  emptyAssistantReplyIsSilent: boolean;
  hasTerminalOutput: boolean;
  silentExpected?: boolean;
  deferredLifecycleOwner?: EmbeddedAttemptDeferredLifecycleOwner;
};

export function finalizeEmbeddedAttempt(
  params: FinalizeEmbeddedAttemptParams,
): EmbeddedRunAttemptResult {
  const { result, trajectoryRecorder } = params;
  if (!trajectoryRecorder) {
    return result;
  }
  const terminalState = projectAgentRunAttemptTerminal(result.terminal);
  // Yield ends before message_end, so its lastAssistant—not an earlier cycle—owns visible text.
  const assistant = terminalState.cleanupYieldAborted
    ? result.lastAssistant
    : (result.currentAttemptCompletedAssistant ?? result.currentAttemptAssistant);
  const completionOutcome = resolveEmbeddedRunAttemptTerminalOutcome({
    attempt: result,
    assistant,
  });
  const stopReason =
    terminalState.cleanupYieldAborted && completionOutcome.status === "ok"
      ? "end_turn"
      : completionOutcome.stopReason;
  let assistantTexts = result.assistantTexts;
  // Error and abort text can describe interrupted generation, not a completed reply.
  if (!hasAnyNonEmptyString(assistantTexts) && stopReason !== "error" && stopReason !== "aborted") {
    const fallbackText = resolveFinalAssistantVisibleText(assistant)?.trim();
    if (fallbackText) {
      assistantTexts = [fallbackText];
    }
  }
  const interrupted = isEmbeddedRunTerminalInterrupted(completionOutcome);
  const failed = completionOutcome.status === "error";
  // Tool-use turns need explicit delivery; length stops also accept visible partial output.
  const hasDeliverableOrProgress =
    !interrupted &&
    !failed &&
    (params.silentExpected === true ||
      params.emptyAssistantReplyIsSilent ||
      result.didSendDeterministicApprovalPrompt === true ||
      hasCommittedMessagingToolDeliveryEvidence(result) ||
      hasAcceptedSessionSpawn(result.acceptedSessionSpawns) ||
      (result.clientToolCalls?.length ?? 0) > 0 ||
      result.yieldDetected === true ||
      hasAsyncActivity(result.toolMetas) ||
      (stopReason !== "toolUse" &&
        (params.hasTerminalOutput ||
          hasAnyNonEmptyString(assistantTexts) ||
          params.synthesizedPayloadCount > 0 ||
          (stopReason !== "length" && (result.successfulCronAdds ?? 0) > 0))));
  const status = interrupted
    ? "interrupted"
    : failed || !hasDeliverableOrProgress
      ? "error"
      : "success";
  const terminalError =
    !interrupted && !failed && !hasDeliverableOrProgress
      ? "non_deliverable_terminal_turn"
      : undefined;
  const promptError = terminalState.promptError
    ? formatErrorMessage(terminalState.promptError)
    : undefined;

  const terminalFields = {
    aborted: terminalState.aborted,
    externalAbort: terminalState.externalAbort,
    timedOut: terminalState.timedOut,
    idleTimedOut: terminalState.idleTimedOut,
    timedOutDuringCompaction: terminalState.timedOutDuringCompaction,
    timedOutDuringToolExecution: terminalState.timedOutDuringToolExecution,
    timedOutByRunBudget: terminalState.timedOutByRunBudget,
    promptError,
  };

  const modelFields = {
    ...terminalFields,
    promptErrorSource: terminalState.promptErrorSource,
    terminalError,
    usage: result.attemptUsage,
    promptCache: result.promptCache,
    compactionCount: result.compactionCount,
    assistantTexts: result.assistantTexts,
    stopReason,
    finalPromptText: result.finalPromptText,
  };
  trajectoryRecorder.recordEvent("model.completed", {
    ...modelFields,
    messagesSnapshot: result.messagesSnapshot,
  });
  trajectoryRecorder.recordEvent(
    "trace.artifacts",
    buildTrajectoryArtifacts({
      status,
      ...modelFields,
      compactionCount: result.compactionCount ?? 0,
      itemLifecycle: result.itemLifecycle,
      toolMetas: result.toolMetas,
      didSendViaMessagingTool: result.didSendViaMessagingTool,
      messagingToolSentTexts: result.messagingToolSentTexts,
      messagingToolSentMediaUrls: result.messagingToolSentMediaUrls,
      messagingToolSentTargets: result.messagingToolSentTargets,
      successfulCronAdds: result.successfulCronAdds ?? 0,
      lastToolError: result.lastToolError,
    }),
  );
  const sessionEndData = {
    status,
    ...terminalFields,
    terminalError,
    stopReason,
  };
  if (params.deferredLifecycleOwner) {
    params.deferredLifecycleOwner.recordSessionEnd(sessionEndData);
  } else {
    trajectoryRecorder.recordEvent("session.ended", sessionEndData);
  }

  return result;
}

export async function completeEmbeddedAttemptAfterTurn(
  input: EmbeddedAttemptExecutionPhaseInput,
  settled: Awaited<ReturnType<typeof settleEmbeddedAttemptStream>>,
  prompt: {
    yieldAborted: boolean;
    transcriptLeafId: string | null;
    promptStartedAt: number;
    deferCompletionHooks?: boolean;
    beforeAgentFinalizeRevisionReason?: string;
  },
): Promise<void> {
  const {
    attempt,
    activeContextEngine,
    agentDir,
    resolveActiveContextEnginePluginId,
    state: executionState,
  } = input;
  const { withOwnedTranscriptWrite } = input.sessionLock;
  const { effectiveWorkspace, sessionAgentId } = input.setup;
  const { sessionRuntime, bootstrap, toolBase, promptToolPolicy } = input.prepared;
  const { sessionManager, cacheTrace, anthropicPayloadLogger } = sessionRuntime;
  if (attempt.inputAlreadyDelivered) {
    return;
  }
  const { diagnosticTrace } = input.diagnostics;
  const { shouldRecordCompletedBootstrapTurn } = bootstrap;
  const { hookRunner } = sessionRuntime.agentSession;
  const { promptStartedAt, yieldAborted, transcriptLeafId } = prompt;
  const { sessionIdUsed, promptError, messagesSnapshot } = settled;
  const { nestedToolActivityState } = toolBase;
  const { prePromptMessageCount } = sessionRuntime.state;
  const contextEngineAfterTurnCheckpoint = sessionRuntime.contextGuards.getAfterTurnCheckpoint();
  const { lastCallUsage, promptCache, compactionOccurredThisAttempt } = settled;
  const { beforeAgentFinalizeRevisionReason } = prompt;
  let contextEngineTurn: { logicalTurnId: string; enginePluginId?: string } | undefined;

  // Context-engine hooks may call runtime LLM capabilities. Only the transcript
  // rewrite callback reacquires the synchronous session write boundary.
  if (activeContextEngine && !beforeAgentFinalizeRevisionReason) {
    const recordContextEngineTurnCandidate = attempt.onContextEngineTurnCandidate;
    const lifecycleState = projectAgentRunAttemptTerminal(executionState.terminal);
    let terminalEntryId: string | null | undefined;
    if (recordContextEngineTurnCandidate) {
      // Cache-TTL bookkeeping advances the leaf without adding a message anchor.
      // Other entry kinds retain their terminal semantics.
      terminalEntryId = null;
      let entryId = sessionManager.getLeafId();
      while (entryId) {
        const entry = sessionManager.getEntry(entryId);
        if (!entry || entry.type !== "custom" || entry.customType !== "openclaw.cache-ttl") {
          terminalEntryId = entry ? entryId : null;
          break;
        }
        entryId = entry.parentId;
      }
    }
    await finalizeHarnessContextEngineTurn({
      admittedRunContext: attempt.admittedRunContext,
      sessionKey: attempt.sessionKey,
      sessionTarget: attempt.sessionTarget,
      sessionFile: attempt.sessionFile,
      config: attempt.config,
      modelId: attempt.modelId,
      requestedModelId: attempt.requestedModelId,
      modelContextWindow: attempt.modelContextWindow,
      fallbackReason: attempt.fallbackReason,
      degradedReason: attempt.degradedReason,
      abortSignal: input.runAbortController.signal,
      contextEngine: activeContextEngine,
      promptError: Boolean(promptError),
      aborted: lifecycleState.aborted,
      yieldAborted,
      sessionIdUsed,
      messagesSnapshot,
      prePromptMessageCount: contextEngineAfterTurnCheckpoint ?? prePromptMessageCount,
      tokenBudget: attempt.contextTokenBudget,
      turnCandidate: recordContextEngineTurnCandidate
        ? {
            admission: attempt.userTurnTranscriptRecorder?.getAdmissionReceipt(),
            terminalEntryId,
            [completedTurnMessageAnchor]: captureCompletedTurnMessageAnchor(
              sessionManager,
              terminalEntryId,
            ),
            // Stamp agent_end only when finalize records this attempt. Its gate
            // already dropped prompt errors, aborts, yield aborts, and turns
            // without an admission plus a terminal anchor. A degraded lease runs
            // the legacy engine, so that attempt gets no field. Record first so a
            // throw leaves the field unset. The field is a correlation key, not
            // capture ownership: the recorded candidate can still be declined by
            // the outer runner, and plugins correlate fallback capture by
            // logicalTurnId.
            record: (facts) => {
              recordContextEngineTurnCandidate(facts);
              if (supportsContextEngineDurableTurnAdvancement(activeContextEngine)) {
                const ownerPluginId = resolveActiveContextEnginePluginId();
                contextEngineTurn = {
                  logicalTurnId: facts.boundary.admission.logicalTurnId,
                  ...(ownerPluginId ? { enginePluginId: ownerPluginId } : {}),
                };
              }
            },
          }
        : undefined,
      runtimeContext: recordContextEngineTurnCandidate
        ? undefined
        : buildAfterTurnRuntimeContextFromUsage({
            attempt,
            workspaceDir: effectiveWorkspace,
            agentDir,
            tokenBudget: attempt.contextTokenBudget,
            lastCallUsage,
            promptCache,
            activeAgentId: sessionAgentId,
            contextEnginePluginId: resolveActiveContextEnginePluginId(),
          }),
      contextEngineHostSupport: OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST,
      providerId: attempt.provider,
      runMaintenance: async (contextParams) =>
        await runContextEngineMaintenance({
          ...contextParams,
          contextEngine: activeContextEngine,
          sessionManager,
          withSessionManagerRewriteLock: withOwnedTranscriptWrite,
          config: attempt.config,
          agentId: sessionAgentId,
          contextEngineAgentId: attempt.contextEngineAgentId,
        }),
      sessionManager,
      warn: (message) => log.warn(message),
    });
  }

  const shouldPersistBootstrapCompletion = () => {
    const lifecycleState = projectAgentRunAttemptTerminal(executionState.terminal);
    const assistant = settled.currentAttemptCompletedAssistant ?? settled.currentAttemptAssistant;
    return (
      shouldRecordCompletedBootstrapTurn &&
      !promptError &&
      assistant?.stopReason !== "error" &&
      !lifecycleState.aborted &&
      !lifecycleState.timedOutDuringCompaction &&
      !compactionOccurredThisAttempt
    );
  };
  if (!beforeAgentFinalizeRevisionReason && shouldPersistBootstrapCompletion()) {
    await withOwnedTranscriptWrite(() =>
      withSessionManagerAppend(sessionManager, async () => {
        // Cancellation can arrive while an eligible completion waits for its writer.
        if (!shouldPersistBootstrapCompletion()) {
          return;
        }
        try {
          await sessionManager.appendCustomEntryAsync(FULL_BOOTSTRAP_COMPLETED_CUSTOM_TYPE, {
            timestamp: Date.now(),
            runId: attempt.runId,
            sessionId: attempt.sessionId,
          });
        } catch (entryErr) {
          log.warn(`failed to persist bootstrap completion entry: ${String(entryErr)}`);
        }
      }),
    );
  }

  const lifecycleAfterTurn = projectAgentRunAttemptTerminal(executionState.terminal);
  cacheTrace?.recordStage("session:after", {
    messages: messagesSnapshot,
    note: lifecycleAfterTurn.timedOutDuringCompaction
      ? "compaction timeout"
      : promptError
        ? "prompt error"
        : undefined,
  });
  anthropicPayloadLogger?.recordUsage(messagesSnapshot, promptError);

  // A detached run (such as skill experience review) writes no transcript or session record.
  // Firing agent_end would expose maintenance as a normal turn and schedule successor work.
  if (
    attempt.operation !== "settled-tool-finalization" &&
    attempt.sessionPersistence !== "detached" &&
    !beforeAgentFinalizeRevisionReason &&
    !prompt.deferCompletionHooks &&
    // A refresh continues this logical turn; agent_end fires once, after its final attempt.
    !(
      executionState.terminal.kind === "ok" &&
      captureAgentPluginRuntimeRefresh().continuesAfterAttempt()
    )
  ) {
    const lifecycleForAgentEnd = projectAgentRunAttemptTerminal(executionState.terminal);
    // Abort outranks failure in terminal-outcome precedence: teardown races can
    // stamp an AbortError into promptError, and surfacing it as `error` would
    // make agent_end consumers treat a user abort as an errored completion.
    const agentEndError =
      promptError && !lifecycleForAgentEnd.aborted ? formatErrorMessage(promptError) : undefined;
    const sourceTarget = sessionManager.getSessionTarget();
    let terminalEntry: SessionMessageEntry | undefined;
    let entry = sessionManager.getLeafEntry();
    // Suppressed writes can leave the previous turn as the tail. Partial current
    // turns remain useful, but review must never cross the pre-prompt boundary.
    while (entry && entry.id !== transcriptLeafId) {
      if (!terminalEntry && entry.type === "message") {
        terminalEntry = entry;
      }
      entry = entry.parentId ? sessionManager.getEntry(entry.parentId) : undefined;
    }
    const reachedPromptBoundary = transcriptLeafId === null || entry?.id === transcriptLeafId;
    executionState.agentTerminal = captureAgentTerminalSnapshot({
      terminalMessage: terminalEntry?.message,
      reachedPromptBoundary,
      success: !lifecycleForAgentEnd.aborted && !promptError,
      hasHookError: agentEndError !== undefined,
    });
    await runAgentEndSideEffectsAsync({
      [completedTurnMessageAnchor]:
        sourceTarget && terminalEntry && reachedPromptBoundary
          ? captureCompletedTurnMessageAnchor(sessionManager, terminalEntry.id)
          : undefined,
      completedTurnSource:
        sourceTarget && terminalEntry && reachedPromptBoundary
          ? { ...sourceTarget, entryId: terminalEntry.id }
          : undefined,
      event: bindAgentHarnessHookMessages(
        {
          messages: messagesSnapshot,
          success: !lifecycleForAgentEnd.aborted && !promptError,
          error: agentEndError,
          durationMs: Date.now() - promptStartedAt,
        },
        async () =>
          projectNestedToolActivityForHooks(
            messagesSnapshot,
            await readAttemptNestedToolActivity(sessionManager, nestedToolActivityState),
          ),
      ),
      ctx: {
        ...buildEmbeddedAgentHookContext(
          attempt,
          sessionAgentId,
          freezeDiagnosticTraceContext(diagnosticTrace),
        ),
        ...(contextEngineTurn ? { contextEngineTurn } : {}),
        modelProviderId: attempt.provider,
        modelId: attempt.modelId,
        modelContextWindowTokens: attempt.contextTokenBudget ?? attempt.model.contextWindow,
        foregroundPromptContext: buildEmbeddedForegroundPromptContext(
          { ...attempt, agentId: sessionAgentId },
          agentDir,
        ),
        authProfileId: attempt.authProfileId,
        // Prompt hooks can narrow the bundle; report the surface the model could call.
        toolNames: promptToolPolicy.current.uncompactedEffectiveTools
          .filter(isAgentToolExecutionAvailable)
          .map((tool) => tool.name),
        compacted: compactionOccurredThisAttempt,
        ...(attempt.config ? { config: attempt.config } : {}),
      },
      hookRunner,
    });
  }
}

type AbortLog = {
  warn(message: string): void;
};

type ActiveSessionAbort = (reason?: unknown) => Promise<void>;
type RunAbort = (isTimeout?: boolean, reason?: unknown) => void;

function createAttemptAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  return createAbortError("request aborted", { cause: signal.reason });
}

function createTimeoutAbortReason(): Error {
  return Object.assign(new Error("request timed out"), { name: "TimeoutError" });
}

function recordAttemptAbort(
  state: Pick<EmbeddedAttemptExecutionState, "terminal">,
  signal: AbortSignal,
  runId: string,
  isTimeout: boolean,
): void {
  state.terminal = mergeAgentRunAttemptTerminal(state.terminal, {
    kind: "aborted",
    source: signal.reason === SESSIONS_YIELD_ABORT_REASON ? "yield_cleanup" : "runtime",
  });
  if (isTimeout) {
    state.terminal = mergeAgentRunAttemptTerminal(state.terminal, {
      kind: "timeout",
      phase: "prompt",
      source: "runtime",
    });
    if (
      !projectAgentRunAttemptTerminal(state.terminal).timedOutDuringCompaction &&
      countActiveToolExecutions(runId) > 0
    ) {
      state.terminal = mergeAgentRunAttemptTerminal(state.terminal, {
        kind: "timeout",
        phase: "tool_execution",
        source: "observation",
      });
    }
  }
}

/** Owns the external AbortSignal listener and its handoff to the live session. */
export function createEmbeddedAttemptExternalAbortController(input: {
  abortSignal?: AbortSignal;
  cleanupAfterEarlyAbort: () => Promise<void>;
  runAbortController: AbortController;
  runId: string;
  state: Pick<EmbeddedAttemptExecutionState, "terminal">;
}): EmbeddedAttemptExternalAbortController {
  let abortActiveSession: ActiveSessionAbort | undefined;
  let abortRun: RunAbort | undefined;
  let isCompactionPendingOrRetrying: (() => boolean) | undefined;
  let isCompactionInFlight: (() => boolean) | undefined;
  let removeListener: (() => void) | undefined;
  let abortHandled = false;

  const onAbort = () => {
    const signal = input.abortSignal;
    if (!signal || abortHandled) {
      return;
    }
    // Preparation checkpoints and the listener share classification and side effects.
    // Mark before handoff because aborting live work can synchronously re-enter.
    abortHandled = true;
    input.state.terminal = mergeAgentRunAttemptTerminal(input.state.terminal, {
      kind: "aborted",
      source: "external",
    });
    const reason = signal.reason;
    const isTimeout = reason ? isSignalTimeoutReason(reason) : false;
    if (
      shouldFlagCompactionTimeout({
        isTimeout,
        isCompactionPendingOrRetrying: isCompactionPendingOrRetrying?.() ?? false,
        isCompactionInFlight: isCompactionInFlight?.() ?? false,
      })
    ) {
      input.state.terminal = mergeAgentRunAttemptTerminal(input.state.terminal, {
        kind: "timeout",
        phase: "compaction",
        source: "observation",
      });
    }
    if (abortRun) {
      abortRun(isTimeout, reason);
      return;
    }
    recordAttemptAbort(input.state, input.runAbortController.signal, input.runId, isTimeout);
    input.state.terminal = mergeAgentRunAttemptTerminal(input.state.terminal, {
      kind: "failed",
      source: "prompt",
      error: createAttemptAbortError(signal),
    });
    input.runAbortController.abort(isTimeout ? (reason ?? createTimeoutAbortReason()) : reason);
    void abortActiveSession?.(input.runAbortController.signal.reason);
  };

  const readFiredAbortError = () => {
    const signal = input.abortSignal;
    if (!signal?.aborted) {
      return undefined;
    }
    onAbort();
    return createAttemptAbortError(signal);
  };

  return {
    arm: () => {
      const signal = input.abortSignal;
      if (!signal || removeListener) {
        return;
      }
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      removeListener = () => {
        signal.removeEventListener("abort", onAbort);
        removeListener = undefined;
      };
    },
    dispose: () => {
      removeListener?.();
      // Retained abort reasons can keep this controller after its attempt ends.
      abortActiveSession = undefined;
      abortRun = undefined;
      isCompactionPendingOrRetrying = undefined;
      isCompactionInFlight = undefined;
    },
    setActiveSessionAbort: (abort) => {
      abortActiveSession = abort;
    },
    setCompactionState: (state) => {
      isCompactionPendingOrRetrying = state.isPendingOrRetrying;
      isCompactionInFlight = state.isInFlight;
    },
    setRunAbort: (abort) => {
      abortRun = abort;
    },
    throwIfFired: () => {
      const abortError = readFiredAbortError();
      if (abortError) {
        throw abortError;
      }
    },
    throwIfFiredAfterPrepCleanup: async () => {
      const abortError = readFiredAbortError();
      if (!abortError) {
        return;
      }
      await input.cleanupAfterEarlyAbort();
      throw abortError;
    },
  };
}

/** Interrupts an owned idle request without cancelling the enclosing reply or lane. */
export function createEmbeddedAttemptIdleInterruption(input: {
  runAbortController: AbortController;
  activeSession: Pick<AgentSession, "isCompacting">;
  state: Pick<EmbeddedAttemptExecutionState, "terminal">;
  abortRun: RunAbort;
}): (error: Error) => boolean {
  return (error) => {
    if (input.runAbortController.signal.aborted) {
      return false;
    }
    input.state.terminal = mergeAgentRunAttemptTerminal(input.state.terminal, {
      kind: "timeout",
      phase: input.activeSession.isCompacting ? "compaction" : "prompt",
      source: "idle",
    });
    input.abortRun(true, error);
    return true;
  };
}

/** Builds the live-session abort handler shared by timeouts and explicit cancellation. */
export function createEmbeddedAttemptRunAbort(input: {
  abortActiveSession: ActiveSessionAbort;
  activeSession: Pick<AgentSession, "abortCompaction" | "isCompacting">;
  attempt: Pick<
    EmbeddedRunAttemptParams,
    "onAttemptTimeout" | "runId" | "sessionFile" | "sessionId" | "sessionKey"
  >;
  getQueueHandle: () => EmbeddedAgentQueueHandle | undefined;
  isProbeSession: boolean;
  log: AbortLog;
  runAbortController: AbortController;
  state: Pick<EmbeddedAttemptExecutionState, "terminal">;
}): RunAbort {
  let abortAccepted = false;
  return (isTimeout = false, reason?: unknown) => {
    // Reply-operation cancellation can synchronously re-enter through its abort signal.
    // The attempt owner accepts the first reason so session and lock cleanup run once.
    if (abortAccepted) {
      return;
    }
    abortAccepted = true;
    recordAttemptAbort(
      input.state,
      input.runAbortController.signal,
      input.attempt.runId,
      isTimeout,
    );
    if (isTimeout) {
      const timeoutReason = reason instanceof Error ? reason : createTimeoutAbortReason();
      input.attempt.onAttemptTimeout?.(timeoutReason);
      input.runAbortController.abort(timeoutReason);
    } else {
      input.runAbortController.abort(reason);
    }
    if (input.activeSession.isCompacting) {
      try {
        input.activeSession.abortCompaction();
      } catch (error) {
        if (!input.isProbeSession) {
          input.log.warn(
            `embedded run abortCompaction failed: runId=${input.attempt.runId} sessionId=${input.attempt.sessionId} err=${String(error)}`,
          );
        }
      }
    }
    void input.abortActiveSession(input.runAbortController.signal.reason);
    const queueHandle = input.getQueueHandle();
    if (isTimeout && queueHandle) {
      markActiveEmbeddedRunAbandoned({
        sessionId: input.attempt.sessionId,
        handle: queueHandle,
        sessionKey: input.attempt.sessionKey,
        sessionFile: input.attempt.sessionFile,
        reason: "timeout",
      });
    }
  };
}
