import {
  bindOwnedSessionTranscriptWrites,
  withOwnedSessionTranscriptWrites,
} from "../../../config/sessions/transcript-write-context.js";
import { withGuardedFetchRequestAuthority } from "../../../infra/net/fetch-request-authority.js";
import { createDiagnosticEmbeddedRunOwner } from "../../../logging/diagnostic-run-activity.js";
import {
  createInactiveAdmittedRunError,
  resolveAdmittedRunActiveAssertion,
} from "../../admitted-run-context.js";
import {
  mergeAgentRunAttemptTerminal,
  projectAgentRunAttemptTerminal,
  type AgentRunAttemptTerminal,
} from "../../agent-run-terminal-outcome.js";
import { isToolBatchBoundarySafe } from "../../context-pressure.js";
import { agentSessionSetContextReplacementHook } from "../../sessions/agent-session-compaction.js";
import { hasPendingSessionManagerWrite } from "../../sessions/session-manager-write-admission.js";
import { getGatewayToolCallerIdentity } from "../../tools/gateway-caller-context.js";
import { log } from "../logger.js";
import {
  declarePromptHistoryRewrite,
  detachPromptCacheObservation,
} from "../prompt-cache-observability.js";
import type { EmbeddedAgentQueueHandle } from "../runs.js";
import { flushPendingToolResultsAfterIdle } from "../wait-for-idle-before-flush.js";
import { abortable as abortableWithSignal } from "./abortable.js";
import type { EmbeddedAttemptExecutionPhaseInput } from "./attempt-execution-types.js";
import {
  createEmbeddedAttemptIdleInterruption,
  createEmbeddedAttemptRunAbort,
} from "./attempt-finalize.js";
import { prepareEmbeddedAttemptHistory } from "./attempt-history-prepare.js";
import { runEmbeddedAttemptSettledPhase } from "./attempt-settle.js";
import { prepareEmbeddedAttemptStream } from "./attempt-stream-prepare.js";
import { installEmbeddedAttemptStreamGuards } from "./attempt-stream.js";
import { cleanupEmbeddedAttemptResources } from "./attempt-subscription-cleanup.js";
import { hasAsyncActivity } from "./attempt-terminal-evidence.js";
import { prepareEmbeddedAttemptTimeout } from "./attempt-timeout-prepare.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

export async function runEmbeddedAttemptExecutionPhase(
  input: EmbeddedAttemptExecutionPhaseInput,
): Promise<EmbeddedRunAttemptResult> {
  const { attempt, state } = input;
  const { sessionRuntime, systemPrompt, toolBase } = input.prepared;
  const {
    agentSession: { activeSession, replaySafeTools },
    settleTracker: { abortActiveSession, trackPromptSettlePromise },
  } = sessionRuntime;
  const assertActive = resolveAdmittedRunActiveAssertion(
    attempt.admittedRunContext,
    input.runAbortController.signal,
  );
  if (!assertActive) {
    input.runAbortController.signal.throwIfAborted();
    throw createInactiveAdmittedRunError(
      attempt.admittedRunContext,
      "embedded attempt requires an active admitted run",
    );
  }
  activeSession[agentSessionSetContextReplacementHook]((tokensAfter) => {
    declarePromptHistoryRewrite({ ...attempt, reason: "compaction" });
    toolBase.skillInstructionDeliveryCache.clear();
    attempt.onContextAccountingEvent?.({ kind: "compaction", tokensAfter });
  }, assertActive);
  let repairedRejectedProviderReplay = false;
  const diagnosticOwner = createDiagnosticEmbeddedRunOwner({
    sessionId: attempt.sessionId,
    sessionKey: attempt.sessionKey,
    runId: attempt.runId,
    watchdogAttempt: getGatewayToolCallerIdentity()?.watchdogAttempt,
  });
  const mergeTerminal = (incoming: AgentRunAttemptTerminal) => {
    state.terminal = mergeAgentRunAttemptTerminal(state.terminal, incoming);
  };

  const idleTimeoutTriggerRef: { current?: (error: Error) => void } = {};
  const toolBoundaryRef: { current?: () => boolean } = {};
  const streamGuardStartedAt = Date.now();
  const {
    normalizeToolCallIds,
    measureRequestBoundaryCompaction,
    startProviderRequestPreparation,
    onModelRequest,
    onModelUsage,
    getPromptCacheObservation,
    isModelCallActive,
    lastReplyScrubbedEndingToolName,
  } = installEmbeddedAttemptStreamGuards(input, {
    onRejectedProviderReplayRepaired: () => {
      repairedRejectedProviderReplay = true;
    },
    onIdleTimeout: (error) => {
      if (!activeSession.isCompacting) {
        idleTimeoutTriggerRef.current?.(error);
      }
    },
    diagnosticOwner,
  });
  input.setup.recordPrepWait?.("stream-setup.stream-guard-install", streamGuardStartedAt);
  input.setup.prepStages.mark("stream-setup");
  input.setup.emitPrepStageSummary("stream-ready");

  let preparedHistory: Awaited<ReturnType<typeof prepareEmbeddedAttemptHistory>>;
  try {
    preparedHistory = await withOwnedSessionTranscriptWrites(
      input.sessionLock.ownedTranscriptWriteContext,
      () => prepareEmbeddedAttemptHistory(input, assertActive),
    );
  } catch (error) {
    await cleanupEmbeddedAttemptResources({
      flushPendingToolResultsAfterIdle,
      session: activeSession,
      sessionManager: sessionRuntime.sessionManager,
      aborted: attempt.abortSignal?.aborted,
      abortSignal: attempt.abortSignal,
    });
    throw error;
  }

  const isProbeSession = attempt.sessionId?.startsWith("probe-") ?? false;
  const queueHandleRef: { current?: EmbeddedAgentQueueHandle } = {};
  const abortRun = createEmbeddedAttemptRunAbort({
    abortActiveSession,
    activeSession,
    attempt,
    getQueueHandle: () => queueHandleRef.current,
    isProbeSession,
    log,
    runAbortController: input.runAbortController,
    state: input.state,
  });
  input.externalAbortController.setRunAbort(abortRun);
  const interruptIdleRequest = createEmbeddedAttemptIdleInterruption({
    runAbortController: input.runAbortController,
    activeSession,
    state,
    abortRun,
  });
  idleTimeoutTriggerRef.current = interruptIdleRequest;
  const abortable = <T>(promise: Promise<T>): Promise<T> =>
    abortableWithSignal(input.runAbortController.signal, promise);
  const promptActiveSession = (
    prompt: string,
    options?: Parameters<typeof activeSession.prompt>[1],
  ): Promise<void> =>
    withOwnedSessionTranscriptWrites(input.sessionLock.ownedTranscriptWriteContext, async () => {
      if (input.runAbortController.signal.aborted) {
        return abortable(Promise.resolve());
      }
      const runPrompt = () => activeSession.prompt(prompt, options);
      return abortable(
        trackPromptSettlePromise(
          input.sessionLock.assertCronRootCurrent
            ? withGuardedFetchRequestAuthority(input.sessionLock.assertCronRootCurrent, runPrompt)
            : runPrompt(),
        ),
      );
    });
  const bindTranscriptCallback = <TArgs extends unknown[], TResult>(
    callback: ((...args: TArgs) => TResult) | undefined,
  ) =>
    callback
      ? bindOwnedSessionTranscriptWrites(input.sessionLock.ownedTranscriptWriteContext, callback)
      : undefined;
  const onBlockReply = bindTranscriptCallback(attempt.onBlockReply);
  const onBlockReplyFlush = bindTranscriptCallback(attempt.onBlockReplyFlush);
  const preparedStream = prepareEmbeddedAttemptStream({
    attempt,
    agentSession: sessionRuntime.agentSession,
    supportsNativeAudio: sessionRuntime.transport.supportsNativeAudio,
    toolSearchCatalogRef: toolBase.toolSearchCatalogRef,
    getUserTranscriptContexts: sessionRuntime.boundary.getUserTranscriptContexts,
    onModelUsage,
    applyPermissionMode: input.lifecycle.applyPermissionMode,
    background: {
      available: () => {
        const manager = sessionRuntime.sessionManager;
        let pending = manager.getPendingIds?.() ?? [];
        const nested = toolBase.nestedToolActivityState.pending;
        if (nested?.size) {
          const owners = new Set(Array.from(nested.values(), (owner) => owner.toolCallId));
          pending = pending.filter((id) => !owners.has(id));
          pending.push(...nested.keys());
        }
        return (
          Boolean(attempt.onBackgroundTranscript) &&
          !attempt.sessionManager &&
          !attempt.nativePlacementSandbox &&
          manager.isPersisted() &&
          !hasPendingSessionManagerWrite(manager) &&
          (pending.length
            ? pending.every((id) => toolBase.admittedShellCalls.has(id))
            : isModelCallActive())
        );
      },
      backgroundShellWriter: () =>
        sessionRuntime.sessionManager.hasPendingToolResults?.() ||
        toolBase.nestedToolActivityState.pending?.size
          ? toolBase.shellWriter
          : undefined,
      detach: () => {
        if (!sessionRuntime.detachBackgroundTranscript()) {
          return false;
        }
        detachPromptCacheObservation(attempt);
        delete toolBase.nestedToolActivityState.accepted?.target;
        return true;
      },
    },
    runAbortController: input.runAbortController,
    abortRun,
    markExternalAbort: () => mergeTerminal({ kind: "aborted", source: "external" }),
    recoverStalledModelCall: () =>
      isModelCallActive() &&
      interruptIdleRequest(
        Object.assign(
          new Error("LLM idle timeout (diagnostic stuck recovery): no response from model"),
          { code: "OPENCLAW_SESSION_WATCHDOG" },
        ),
      ),
    getRunState: () => {
      const terminal = projectAgentRunAttemptTerminal(state.terminal);
      return {
        aborted: terminal.aborted,
        promptError: terminal.promptError,
        timedOut: terminal.timedOut,
        yieldDetected: input.lifecycle.readYieldState().yieldDetected,
      };
    },
    onBlockReply,
    onBlockReplyFlush,
    runtimeChannel: systemPrompt.runtimeChannel,
    hookAgentId: input.setup.sessionAgentId,
    diagnosticTrace: input.diagnostics.diagnosticTrace,
    nestedToolActivityState: toolBase.nestedToolActivityState,
    isReplaySafeTool: (tool) => replaySafeTools.has(tool as never),
    diagnosticOwner,
    trajectoryRecorder: sessionRuntime.trajectoryRecorder,
  });
  state.deferredLifecycleOwner = preparedStream.deferredLifecycleOwner;
  toolBoundaryRef.current = () =>
    isToolBatchBoundarySafe({
      pendingToolCalls: activeSession.agent.state.pendingToolCalls.size,
      itemLifecycle: preparedStream.subscription.getItemLifecycle(),
      asyncActivity: hasAsyncActivity(preparedStream.subscription.toolMetas),
      parkedCodeModeRun: preparedStream.subscription.toolMetas.some(
        (entry) => entry.codeModeSuspended === true,
      ),
      approvalPromptSent: preparedStream.subscription.didSendDeterministicApprovalPrompt(),
    });
  input.lifecycle.setToolSearchCatalogExecutor(preparedStream.toolSearchCatalogExecutor);
  input.externalAbortController.setCompactionState({
    isPendingOrRetrying: preparedStream.subscription.isCompacting,
    isInFlight: () => activeSession.isCompacting,
  });
  queueHandleRef.current = preparedStream.queueHandle;

  const attemptTimeout = prepareEmbeddedAttemptTimeout({
    attempt,
    activeSession,
    runAbortSignal: input.runAbortController.signal,
    compactionState: preparedStream.subscription,
    compactionTimeoutMs: input.sessionLock.compactionTimeoutMs,
    isProbeSession,
    abortRun,
    markTimedOutDuringCompaction: () =>
      mergeTerminal({ kind: "timeout", phase: "compaction", source: "observation" }),
    markTimedOutByRunBudget: () =>
      mergeTerminal({ kind: "timeout", phase: "prompt", source: "run_budget" }),
  });
  toolBase.bindRunAbortDeadline(attemptTimeout.getRunAbortDeadlineAtMs);

  const preparedStreamRuntime = {
    abortable,
    normalizeToolCallIds,
    measureRequestBoundaryCompaction,
    startProviderRequestPreparation,
    cache: {
      onModelRequest,
      getObservation: getPromptCacheObservation,
    },
    history: preparedHistory,
    isProbeSession,
    isToolBoundarySafe: () => toolBoundaryRef.current?.() ?? false,
    lastReplyScrubbedEndingToolName,
    onBlockReplyFlush,
    promptActiveSession,
    stream: preparedStream,
    timeout: attemptTimeout,
  };
  return await runEmbeddedAttemptSettledPhase({
    ...input,
    preparedStreamRuntime,
    getRepairedRejectedProviderReplay: () => repairedRejectedProviderReplay,
  });
}
