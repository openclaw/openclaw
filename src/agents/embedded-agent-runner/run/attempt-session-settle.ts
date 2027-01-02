import {
  matchTranscriptRun,
  readMessageIdempotencyKey,
  readTranscriptRunMetadata,
} from "../../../config/sessions/transcript-message-identity.js";
import { beginTranscriptWait } from "../../../infra/agent-cleanup-metrics.js";
import { formatErrorMessage, toErrorObject } from "../../../infra/errors.js";
import { readCommittedSteeredInputs } from "../../../sessions/reply-operation-steered-input.js";
import { markReplyRunStep } from "../../../sessions/session-controller.watchdog-step.js";
import type { PersistedUserTurnMessage } from "../../../sessions/user-turn-input.types.js";
import { createPendingPromiseTracker } from "../../../shared/pending-promises.js";
import type { createTrajectoryRuntimeRecorder } from "../../../trajectory/runtime.js";
import { projectAgentRunAttemptTerminal } from "../../agent-run-terminal-outcome.js";
import { recordAgentCleanupFailure } from "../../run-cleanup-timeout.js";
import { isAgentRunRestartAbortReason } from "../../run-termination.js";
import type { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import type { AgentSession } from "../../sessions/index.js";
import { sessionManagerReleaseTranscript } from "../../sessions/session-manager-core.js";
import { clearToolSearchCatalog, type ToolSearchCatalogRef } from "../../tool-search.js";
import type { UserExcerptSource } from "../../tools/user-message-excerpt.js";
import { log } from "../logger.js";
import type { retainEmbeddedSessionPromptState } from "../session-prompt-state.js";
import { flushPendingToolResultsAfterIdle } from "../wait-for-idle-before-flush.js";
import { resolveUserTranscriptContexts } from "./attempt-history.js";
import type { UserTranscriptContext } from "./attempt-llm-boundary.types.js";
import type { EmitDiagnosticRunCompleted } from "./attempt-setup.js";
import {
  cleanupEmbeddedAttemptResources,
  waitForEmbeddedAbortSettle,
} from "./attempt-subscription-cleanup.js";
import { flushEmbeddedAttemptTrajectoryRecorder } from "./attempt-trajectory-flush.js";
import type { createEmbeddedAttemptTranscriptLifecycle } from "./attempt-transcript-lifecycle.js";
import type { EmbeddedAttemptDeferredLifecycleOwner } from "./deferred-lifecycle-owner.js";
import type { EmbeddedAttemptExecutionState, EmbeddedRunAttemptParams } from "./types.js";

export function createEmbeddedAttemptSessionSettleTracker(
  activeSession: Pick<AgentSession, "abort">,
) {
  const inFlight = new Set<Promise<void>>();
  let abortCleanupFailed = false;
  const recordAbortCleanupFailure = () => {
    if (abortCleanupFailed) {
      recordAgentCleanupFailure();
    }
  };
  const trackSettlePromise = createPendingPromiseTracker(inFlight);

  return {
    abortActiveSession: (reason?: unknown) =>
      trackSettlePromise(
        Promise.resolve(activeSession.abort(reason)).catch((error: unknown) => {
          abortCleanupFailed = true;
          throw error;
        }),
      ),
    buildAbortSettlePromise: () => {
      recordAbortCleanupFailure();
      return inFlight.size === 0
        ? null
        : Promise.allSettled(inFlight).then(recordAbortCleanupFailure);
    },
    trackPromptSettlePromise: trackSettlePromise,
  };
}

type AttemptTranscriptLifecycle = ReturnType<typeof createEmbeddedAttemptTranscriptLifecycle>;
type TrajectoryRecorder = Awaited<ReturnType<typeof createTrajectoryRuntimeRecorder>>;
type DisposableRuntime = { dispose(): Promise<void> | void };

export type EmbeddedAttemptSessionResources = {
  promptStateLease?: ReturnType<typeof retainEmbeddedSessionPromptState>;
  session?: AgentSession;
  getUserTranscriptContexts?: () => readonly UserTranscriptContext[] | undefined;
  replayedSteers?: Map<string, PersistedUserTurnMessage>;
  sessionManager?: ReturnType<typeof guardSessionManager>;
  ownsSessionManager?: boolean;
  removeToolResultContextGuard?: () => void;
  trajectoryRecorder: TrajectoryRecorder | null;
  buildAbortSettlePromise: () => Promise<void> | null;
};

export function createEmbeddedAttemptSessionResources(
  signal: AbortSignal,
  attempt: Pick<EmbeddedRunAttemptParams, "runId" | "replyOperation">,
) {
  let resources: EmbeddedAttemptSessionResources = {
    trajectoryRecorder: null,
    buildAbortSettlePromise: () => null,
  };
  if (attempt.replyOperation) {
    for (const message of readCommittedSteeredInputs(attempt.replyOperation)) {
      const key = readMessageIdempotencyKey(message);
      if (key && matchTranscriptRun(message, attempt.runId) === "steer") {
        (resources.replayedSteers ??= new Map()).set(key, message);
      }
    }
  }
  return {
    get resources() {
      return resources;
    },
    getCurrentUserMessages: () => {
      const messages = resources.session?.messages;
      if (!messages || signal.aborted) {
        return [];
      }
      const committed = resources
        .getUserTranscriptContexts?.()
        ?.filter(({ recorder }) => recorder?.getPersistedMessage?.());
      const contexts = resolveUserTranscriptContexts(messages, committed, undefined);
      return messages.flatMap<UserExcerptSource>((message, index) => {
        const context = contexts?.get(index);
        if (context) {
          const { transcriptMessage, timestampedExcerpt } = context;
          return timestampedExcerpt ? { transcriptMessage, timestampedExcerpt } : transcriptMessage;
        }
        if (resources.replayedSteers && message.role === "user" && !message.operatorMessage) {
          const key = readMessageIdempotencyKey(message);
          const original = key && resources.replayedSteers.get(key);
          if (original) {
            const target = readTranscriptRunMetadata(message)?.steerTargetRunId;
            if (target === undefined || target === original["__openclaw"]?.steerTargetRunId) {
              return original;
            }
          }
        }
        return [];
      });
    },
    takeForCleanup: () => {
      const released = resources;
      resources = { trajectoryRecorder: null, buildAbortSettlePromise: () => null };
      return released;
    },
  };
}

type CleanupEmbeddedAttemptSessionInput = EmbeddedAttemptSessionResources & {
  attempt: Pick<EmbeddedRunAttemptParams, "runId" | "sessionId" | "abortSignal" | "replyOperation">;
  transcriptLifecycle: Pick<AttemptTranscriptLifecycle, "beginCleanup" | "dispose">;
  bundleMcpRuntime?: DisposableRuntime;
  bundleLspRuntime?: DisposableRuntime;
  toolSearchCatalogRef?: ToolSearchCatalogRef;
  trajectoryEndRecorded: boolean;
  deferredLifecycleOwner?: EmbeddedAttemptDeferredLifecycleOwner;
  emitDiagnosticRunCompleted?: EmitDiagnosticRunCompleted;
  state: Pick<
    EmbeddedAttemptExecutionState,
    "terminal" | "beforeAgentRunBlockedBy" | "diagnosticFinalResponse"
  >;
};

export async function cleanupEmbeddedAttemptSessionPhase(
  input: CleanupEmbeddedAttemptSessionInput,
): Promise<void> {
  using _ = input.promptStateLease;
  const clearTranscriptRunCallbacks = input.sessionManager?.clearTranscriptRunCallbacks;
  const { attempt } = input;
  const initialState = projectAgentRunAttemptTerminal(input.state.terminal);
  const restartAbort = isAgentRunRestartAbortReason(attempt.abortSignal?.reason);
  let cleanupError: unknown;
  let finishDrainWait: (() => void) | undefined;
  let transcriptDrained = false;
  let resourcesDisposed = false;
  const releaseSettledTranscript = () => {
    if (!transcriptDrained || !resourcesDisposed) {
      return;
    }
    let finishIdleWait: (() => void) | undefined;
    const release = () => {
      finishIdleWait?.();
      if (input.session) {
        input.session.agent.state.messages = [];
      }
      if (input.ownsSessionManager) {
        input.sessionManager?.[sessionManagerReleaseTranscript]();
      }
    };
    if (input.session?.isStreaming) {
      const idle = input.session.agent.waitForIdle();
      finishIdleWait = beginTranscriptWait("streaming_idle", input.session.messages.length);
      void idle.then(release, release);
    } else {
      release();
    }
  };
  try {
    try {
      if (restartAbort) {
        markReplyRunStep(attempt.replyOperation, "abort-settle");
        await waitForEmbeddedAbortSettle({
          promise: input.buildAbortSettlePromise(),
          runId: attempt.runId,
          sessionId: attempt.sessionId,
        });
      }
      if (input.trajectoryRecorder && !input.trajectoryEndRecorded) {
        const sessionEndData = {
          status: initialState.promptError
            ? "error"
            : initialState.aborted || initialState.timedOut
              ? "interrupted"
              : "cleanup",
          aborted: initialState.aborted,
          externalAbort: initialState.externalAbort,
          timedOut: initialState.timedOut,
          idleTimedOut: initialState.idleTimedOut,
          timedOutDuringCompaction: initialState.timedOutDuringCompaction,
          timedOutDuringToolExecution: initialState.timedOutDuringToolExecution,
          timedOutByRunBudget: initialState.timedOutByRunBudget,
          promptError: initialState.promptError
            ? formatErrorMessage(initialState.promptError)
            : undefined,
        };
        if (input.deferredLifecycleOwner) {
          input.deferredLifecycleOwner.recordSessionEnd(sessionEndData);
        } else {
          input.trajectoryRecorder.recordEvent("session.ended", sessionEndData);
        }
      }
      if (
        !input.deferredLifecycleOwner ||
        input.state.terminal.kind !== "ok" ||
        input.state.terminal.settlementWarning ||
        attempt.abortSignal?.aborted ||
        input.state.beforeAgentRunBlockedBy !== undefined
      ) {
        markReplyRunStep(attempt.replyOperation, "trajectory-flush");
        await flushEmbeddedAttemptTrajectoryRecorder({
          runId: attempt.runId,
          sessionId: attempt.sessionId,
          log,
          trajectoryRecorder: input.trajectoryRecorder,
        });
      }
    } finally {
      clearToolSearchCatalog({ catalogRef: input.toolSearchCatalogRef });
      markReplyRunStep(attempt.replyOperation, "transcript-drain");
      await input.transcriptLifecycle.beginCleanup(() => {
        finishDrainWait?.();
        transcriptDrained = true;
        try {
          clearTranscriptRunCallbacks?.();
        } finally {
          releaseSettledTranscript();
        }
      });
      if (!transcriptDrained && input.session) {
        finishDrainWait = beginTranscriptWait("transcript_drain", input.session.messages.length);
      }
    }
  } catch (err) {
    recordAgentCleanupFailure();
    cleanupError = err;
  }

  try {
    const cleanupState = projectAgentRunAttemptTerminal(input.state.terminal);
    const cleanupAborted =
      Boolean(attempt.abortSignal?.aborted) ||
      cleanupState.aborted ||
      cleanupState.timedOut ||
      cleanupState.idleTimedOut ||
      cleanupState.timedOutDuringCompaction;
    const cleanupAbortLike = cleanupAborted || initialState.cleanupYieldAborted;
    markReplyRunStep(attempt.replyOperation, "resource-cleanup");
    await cleanupEmbeddedAttemptResources({
      ...input,
      sessionManager: input.sessionManager,
      flushPendingToolResultsAfterIdle,
      aborted: cleanupAbortLike,
      abortSignal: attempt.abortSignal,
      abortSettlePromise: cleanupAborted && !restartAbort ? input.buildAbortSettlePromise() : null,
      runId: attempt.runId,
      sessionId: attempt.sessionId,
    });
  } catch (err) {
    recordAgentCleanupFailure();
    cleanupError ??= err;
  } finally {
    try {
      markReplyRunStep(attempt.replyOperation, "transcript-dispose");
      await input.transcriptLifecycle.dispose();
    } catch (err) {
      recordAgentCleanupFailure();
      cleanupError ??= err;
    }
    resourcesDisposed = true;
    releaseSettledTranscript();
  }

  const finalState = projectAgentRunAttemptTerminal(input.state.terminal);
  const beforeAgentRunBlocked = input.state.beforeAgentRunBlockedBy !== undefined;
  const diagnosticTerminalAborted =
    finalState.aborted || finalState.timedOut || finalState.idleTimedOut;
  input.emitDiagnosticRunCompleted?.(
    cleanupError
      ? "error"
      : beforeAgentRunBlocked
        ? "blocked"
        : finalState.promptError
          ? "error"
          : diagnosticTerminalAborted
            ? "aborted"
            : "completed",
    cleanupError ?? finalState.promptError,
    beforeAgentRunBlocked
      ? { blockedBy: input.state.beforeAgentRunBlockedBy }
      : input.state.diagnosticFinalResponse
        ? { finalResponse: input.state.diagnosticFinalResponse }
        : undefined,
  );

  if (cleanupError) {
    await Promise.reject(toErrorObject(cleanupError, "Non-Error rejection"));
  }
}
