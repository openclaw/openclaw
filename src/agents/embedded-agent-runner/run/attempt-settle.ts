import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readMessageIdempotencyKey } from "../../../config/sessions/transcript-message-identity.js";
import { sameSessionTranscriptTargetBinding } from "../../../config/sessions/transcript-target-binding.js";
import {
  assertOwnedTranscriptWriteCommit,
  SessionTranscriptWriterClaimReboundError,
  withSessionTranscriptWriteAssertion,
} from "../../../config/sessions/transcript-write-context.js";
import { waitForAbortSignal } from "../../../infra/abort-signal.js";
import {
  cancelExecRequestOwners,
  captureExecRequestOwners,
} from "../../../infra/exec-request-context.js";
import { isIncognitoSessionKey } from "../../../routing/session-key.js";
import { markReplyRunStep } from "../../../sessions/session-controller.watchdog-step.js";
import { AsyncWorkScope, captureAsyncWorkTracker } from "../../../shared/async-work-scope.js";
import {
  mergeAgentRunAttemptTerminal,
  projectAgentRunAttemptTerminal,
  setAgentRunAttemptTerminalFailure,
  type AgentRunAttemptFailureSource,
} from "../../agent-run-terminal-outcome.js";
import { listInFlightExec, waitForInFlightExec } from "../../bash-process-control.js";
import { sanitizeCompactionReplayMessages } from "../../compaction-replay.js";
import type { AgentMessage } from "../../runtime/index.js";
import { withSessionManagerAppend } from "../../sessions/session-manager-append-admission.js";
import { SessionTranscriptMessageCommittedError } from "../../sessions/session-manager-message-error.js";
import { appendSessionTranscriptNote } from "../../sessions/session-manager-write-admission.js";
import {
  runOutsideInFlightExecWork,
  runWithInFlightExecWork,
} from "../../tool-search-scheduling.js";
import { log } from "../logger.js";
import { detachActiveEmbeddedRun } from "../runs.js";
import { joinWithRunLivenessDeadline, RUN_LIVENESS_JOIN_TIMEOUT_MS } from "./abortable.js";
import type { EmbeddedAttemptExecutionPhaseInput } from "./attempt-execution-types.js";
import { completeEmbeddedAttemptAfterTurn } from "./attempt-finalize.js";
import {
  runEmbeddedAttemptPromptPhase,
  type EmbeddedAttemptPromptState,
} from "./attempt-prompt-phase.js";
import {
  completeEmbeddedAttemptResult,
  type EmbeddedRunAttemptWithReceiptEvidence,
} from "./attempt-result.js";
import type { PreparedStreamRuntime } from "./attempt-stream-runtime.types.js";
import { settleEmbeddedAttemptStream } from "./attempt-stream-settle.js";
import { buildPromptImageFailureNotice } from "./images.js";
import { shouldDeferHooksForSupersededPreparedRuntime } from "./superseded-runtime-recovery.js";

const FAILED_PROMPT_MEDIA_NOTE_TYPE = "openclaw.system-note";
const FAILED_PROMPT_MEDIA_NOTE_SOURCE = "prompt-image-hydration";

type SettledPhaseInput = EmbeddedAttemptExecutionPhaseInput & {
  getRepairedRejectedProviderReplay: () => boolean;
  preparedStreamRuntime: PreparedStreamRuntime;
};

type OneShotExecution = {
  work: AsyncWorkScope;
  signal: AbortSignal;
  timeoutOutcome?: EmbeddedRunAttemptWithReceiptEvidence["promptTimeoutOutcome"];
};

export async function runEmbeddedAttemptSettledPhase(
  input: SettledPhaseInput,
): Promise<EmbeddedRunAttemptWithReceiptEvidence> {
  const signal = input.preparedStreamRuntime.timeout.oneShotStopSignal;
  if (!signal) {
    return runOutsideInFlightExecWork(() => runSettledPhase(input));
  }
  const execution: OneShotExecution = { work: new AsyncWorkScope(), signal };
  const requestOwners = captureExecRequestOwners(input.attempt);
  const retainWork = captureAsyncWorkTracker();
  const recordExecTimeout = () => {
    if (
      projectAgentRunAttemptTerminal(input.state.terminal).timedOutByRunBudget &&
      (execution.work.hasPendingWork ||
        listInFlightExec(input.attempt.sessionKey?.trim() || input.attempt.sessionId).length > 0)
    ) {
      input.state.terminal = mergeAgentRunAttemptTerminal(input.state.terminal, {
        kind: "timeout",
        phase: "tool_execution",
        source: "observation",
      });
      execution.timeoutOutcome = { replayInvalid: true };
      execution.work.beginClose(signal.reason);
      if (requestOwners) {
        cancelExecRequestOwners(requestOwners, signal.reason);
      }
    }
  };
  signal.addEventListener("abort", recordExecTimeout, { once: true });
  if (signal.aborted) {
    recordExecTimeout();
  }
  try {
    return await runWithInFlightExecWork(execution.work, () => runSettledPhase(input, execution));
  } finally {
    void retainWork(async () => {
      try {
        await execution.work.drain();
      } finally {
        signal.removeEventListener("abort", recordExecTimeout);
      }
    });
  }
}

async function runSettledPhase(
  input: SettledPhaseInput,
  execution?: OneShotExecution,
): Promise<EmbeddedRunAttemptWithReceiptEvidence> {
  const { attempt, state } = input;
  const { sessionRuntime, toolBase } = input.prepared;
  const {
    agentSession: { activeSession },
    sessionManager,
    state: sessionRuntimeState,
    toolResultPromptProjectionState,
    transport: { effectivePromptCacheRetention, effectiveExtraParams },
  } = sessionRuntime;
  const { nestedToolActivityState } = toolBase;
  const promptState: EmbeddedAttemptPromptState = {
    contextBudgetStatus: undefined,
    yieldAborted: false,
  };
  const preparedStreamRuntime = input.preparedStreamRuntime;
  const {
    abortable,
    isProbeSession,
    onBlockReplyFlush,
    stream: preparedStream,
    timeout: attemptTimeout,
  } = preparedStreamRuntime;
  const {
    subscription,
    queueHandle,
    getBeforeAgentFinalizeRevisionReason,
    getBeforeAgentFinalizeRevisionEntryId,
  } = preparedStream;
  const { unsubscribe, waitForPendingEvents } = subscription;
  const {
    getRunAbortDeadlineAtMs,
    onRunAbortDeadlineChanged,
    clearTimers: clearAttemptTimeoutTimers,
  } = attemptTimeout;
  let settledStream: Awaited<ReturnType<typeof settleEmbeddedAttemptStream>>;
  let messagesSnapshot: AgentMessage[] = [];
  let sessionIdUsed = activeSession.sessionId;
  const sessionFileUsed = attempt.sessionFile;
  let cleanupError: Error | undefined;
  const readTerminal = () => projectAgentRunAttemptTerminal(state.terminal);
  const setFailure = (error: unknown, source: AgentRunAttemptFailureSource | null) => {
    state.terminal = setAgentRunAttemptTerminalFailure(
      state.terminal,
      error !== null && error !== undefined ? { error, source: source ?? "prompt" } : null,
    );
  };
  const markTimedOutDuringCompaction = () => {
    state.terminal = mergeAgentRunAttemptTerminal(state.terminal, {
      kind: "timeout",
      phase: "compaction",
      source: "observation",
    });
  };

  try {
    const { promptStartedAt, transcriptLeafId } = await runEmbeddedAttemptPromptPhase(
      input,
      promptState,
    );

    // Only a failure-free run-budget terminal may publish buffered text.
    const isFailureFreeRunBudgetTimeout = (): boolean => {
      const terminal = readTerminal();
      return terminal.timedOutByRunBudget && !terminal.failed;
    };
    const runBudgetTimeoutTerminal = isFailureFreeRunBudgetTimeout();
    const drainPendingEventsBounded = (afterRunBudgetTimeout: boolean) =>
      joinWithRunLivenessDeadline({
        // Partial-reply callbacks cannot mutate the buffer and may be stalled
        // on transport; timeout salvage needs only the serialized event chain.
        joinWork: afterRunBudgetTimeout
          ? () => waitForPendingEvents({ includePartialReplies: false })
          : waitForPendingEvents,
        ...(afterRunBudgetTimeout ? {} : { runAbortSignal: input.runAbortController.signal }),
        onTimeout: () => {
          log.warn(
            `pending subscription events did not settle within ${RUN_LIVENESS_JOIN_TIMEOUT_MS}ms; ` +
              `proceeding to stream settlement: runId=${attempt.runId}`,
          );
        },
      });
    markReplyRunStep(attempt.replyOperation, "drain-events");
    if (!runBudgetTimeoutTerminal) {
      await drainPendingEventsBounded(false);
    }
    // A timeout may already have aborted the signal, or fire during the first
    // join. Re-read ownership before draining without racing that signal.
    if (runBudgetTimeoutTerminal || isFailureFreeRunBudgetTimeout()) {
      await drainPendingEventsBounded(true);
    }
    // Ownership can change during the drain; publish only after the final read.
    if (isFailureFreeRunBudgetTimeout()) {
      subscription.flushPartialAssistantText();
    }
    const beforeAgentFinalizeRevisionReason = getBeforeAgentFinalizeRevisionReason();
    const beforeAgentFinalizeRevisionEntryId = getBeforeAgentFinalizeRevisionEntryId();
    let rewoundBeforeAgentFinalizeRevision = false;
    if (beforeAgentFinalizeRevisionReason && beforeAgentFinalizeRevisionEntryId) {
      markReplyRunStep(attempt.replyOperation, "finalize-rewind");
      await input.sessionLock.withOwnedTranscriptWrite(() =>
        withSessionManagerAppend(sessionManager, async () => {
          const rejectedEntry = sessionManager.getEntry(beforeAgentFinalizeRevisionEntryId);
          if (rejectedEntry?.type !== "message" || rejectedEntry.message.role !== "assistant") {
            throw new Error(
              `before_agent_finalize persisted assistant entry is missing or invalid ` +
                `(entry=${beforeAgentFinalizeRevisionEntryId})`,
            );
          }
          // Keep persistence append-only while excluding the rejected draft and
          // every trailing descendant from the hidden retry's active branch.
          await sessionManager.appendLeafControlAsync({
            targetId: rejectedEntry.parentId,
            appendParentId: rejectedEntry.parentId,
          });
          rewoundBeforeAgentFinalizeRevision = true;
        }),
      );
    }
    if (attempt.completionCheck?.conversationScribe?.failure) {
      setFailure(new Error(attempt.completionCheck.conversationScribe.failure), "prompt");
    }
    try {
      if (input.getRepairedRejectedProviderReplay() && !rewoundBeforeAgentFinalizeRevision) {
        activeSession.agent.state.messages = sanitizeCompactionReplayMessages(
          sessionManager.buildSessionContext().messages,
          { preserveSignedThinking: activeSession.preserveSignedThinkingBeforeCompaction },
        );
      }
      const settleTerminal = readTerminal();
      const streamSettleState = {
        promptError: settleTerminal.promptError,
        promptErrorSource: settleTerminal.promptErrorSource,
        yieldAborted: promptState.yieldAborted,
      };
      // Its bounded flush and compaction waits log their own timeouts; a long stall here
      // without one is the transcript capture.
      markReplyRunStep(attempt.replyOperation, "stream-settle");
      try {
        settledStream = await settleEmbeddedAttemptStream({
          attempt,
          activeSession,
          sessionManager,
          toolResultPromptProjectionState,
          withOwnedTranscriptWrite: input.sessionLock.withOwnedTranscriptWrite,
          state: streamSettleState,
          getRunAbortDeadlineAtMs,
          onRunAbortDeadlineChanged,
          shouldFlushForContextEngine: Boolean(
            input.activeContextEngine && !getBeforeAgentFinalizeRevisionReason(),
          ),
          subscription,
          readLifecycleState: readTerminal,
          markTimedOutDuringCompaction,
          runAbortSignal: input.runAbortController.signal,
          isProbeSession,
          onBlockReplyFlush,
          abortable,
          prePromptMessageCount: sessionRuntimeState.prePromptMessageCount,
          nestedToolActivityState,
          cache: {
            getObservation: preparedStreamRuntime.cache.getObservation,
            retention: effectivePromptCacheRetention,
            promptCacheTtl: effectiveExtraParams.promptCacheTtl,
          },
        });
      } catch (error) {
        // Settlement mutates this shared state before some failures. Publish it so
        // outer teardown keeps the recorded prompt error and attribution.
        setFailure(streamSettleState.promptError, streamSettleState.promptErrorSource);
        throw error;
      }
    } finally {
      if (rewoundBeforeAgentFinalizeRevision) {
        await input.sessionLock.withOwnedTranscriptWrite(() => {
          // Settlement classifies the completed attempt from its original
          // in-memory messages. Later work always sees the rewound branch.
          activeSession.agent.state.messages = sanitizeCompactionReplayMessages(
            sessionManager.buildSessionContext().messages,
            { preserveSignedThinking: activeSession.preserveSignedThinkingBeforeCompaction },
          );
        });
      }
    }
    // Publish settled fields before after-turn hooks: those hooks may throw, and
    // outer teardown still needs the completed stream snapshot and usage state.
    setFailure(settledStream.promptError, settledStream.promptErrorSource);
    if (settledStream.timedOutDuringCompaction) {
      markTimedOutDuringCompaction();
    }
    messagesSnapshot = settledStream.messagesSnapshot;
    sessionIdUsed = settledStream.sessionIdUsed;
    sessionRuntimeState.promptCache = settledStream.promptCache;

    const deferCompletionHooksForSupersededRuntime = shouldDeferHooksForSupersededPreparedRuntime({
      attempt,
      terminal: state.terminal,
      currentAttemptAssistant: settledStream.currentAttemptAssistant,
      currentAttemptCompletedAssistant: settledStream.currentAttemptCompletedAssistant,
      messagesSnapshot,
      subscription,
      yieldDetected: input.lifecycle.readYieldState().yieldDetected,
      hasClientToolCalls: sessionRuntime.agentSession.clientToolCallSlots.some(
        (slot) => slot.completed && Boolean(slot.params),
      ),
    });
    markReplyRunStep(attempt.replyOperation, "after-turn");
    await completeEmbeddedAttemptAfterTurn(input, settledStream, {
      yieldAborted: promptState.yieldAborted,
      transcriptLeafId,
      promptStartedAt,
      ...(deferCompletionHooksForSupersededRuntime ? { deferCompletionHooks: true } : {}),
      ...(beforeAgentFinalizeRevisionReason ? { beforeAgentFinalizeRevisionReason } : {}),
      settleExecution: execution
        ? async () => {
            const assistant =
              settledStream.currentAttemptCompletedAssistant ??
              settledStream.currentAttemptAssistant;
            const terminal = readTerminal();
            if (
              (terminal.cleanupYieldAborted && !terminal.failed) ||
              (state.terminal.kind === "ok" &&
                assistant?.stopReason !== "error" &&
                assistant?.stopReason !== "aborted")
            ) {
              await waitForAbortSignal(
                execution.signal,
                AsyncWorkScope.runWhenAllIdle(
                  () => [execution.work],
                  () =>
                    execution.signal.aborted
                      ? undefined
                      : waitForInFlightExec(attempt.sessionKey?.trim() || attempt.sessionId),
                ),
              );
            }
          }
        : undefined,
    });

    // Keep dedupe stable without exposing the run ID when note metadata is redacted.
    const imageFailureNoteKey =
      sessionRuntimeState.currentTurnImageFailureCount > 0
        ? `${FAILED_PROMPT_MEDIA_NOTE_SOURCE}:${sha256Hex(attempt.runId)}`
        : undefined;
    if (
      imageFailureNoteKey &&
      !activeSession.messages.some(
        (message) =>
          readMessageIdempotencyKey(message) === imageFailureNoteKey ||
          (message.role === "custom" &&
            message.customType === FAILED_PROMPT_MEDIA_NOTE_TYPE &&
            asOptionalRecord(message.details)?.source === FAILED_PROMPT_MEDIA_NOTE_SOURCE &&
            asOptionalRecord(message.details)?.runId === attempt.runId),
      )
    ) {
      const note = {
        role: "custom" as const,
        customType: FAILED_PROMPT_MEDIA_NOTE_TYPE,
        content: buildPromptImageFailureNotice(sessionRuntimeState.currentTurnImageFailureCount),
        display: true,
        idempotencyKey: imageFailureNoteKey,
        details: {
          source: FAILED_PROMPT_MEDIA_NOTE_SOURCE,
          runId: attempt.runId,
          failedMediaCount: sessionRuntimeState.currentTurnImageFailureCount,
        },
        timestamp: Date.now(),
      };
      const target = sessionManager.getSessionTarget();
      const sessionId = sessionManager.getSessionId();
      const assertBinding = () => {
        if (
          sessionManager.getSessionId() !== sessionId ||
          !sameSessionTranscriptTargetBinding(target, sessionManager.getSessionTarget())
        ) {
          throw new SessionTranscriptWriterClaimReboundError();
        }
      };
      let committedMessageId: string | undefined;
      try {
        markReplyRunStep(attempt.replyOperation, "image-failure-note");
        await input.sessionLock.withOwnedTranscriptWrite(async () => {
          assertBinding();
          if (target) {
            const appendAndPublish = async () => {
              assertBinding();
              const committed = await withSessionTranscriptWriteAssertion(
                target,
                assertBinding,
                () =>
                  appendSessionTranscriptNote(
                    target,
                    note,
                    attempt.config ? { config: attempt.config } : undefined,
                  ),
              );
              committedMessageId = committed.messageId;
              assertBinding();
              assertOwnedTranscriptWriteCommit(target);
              if (committed.appended || committed.currentTail) {
                activeSession.agent.state.messages = [...activeSession.messages, committed.message];
                messagesSnapshot = [...messagesSnapshot, committed.message];
              }
            };
            if (isIncognitoSessionKey(target.sessionKey)) {
              await withSessionManagerAppend(sessionManager, appendAndPublish);
            } else {
              await appendAndPublish();
            }
          } else {
            await withSessionManagerAppend(sessionManager, async () => {
              assertBinding();
              await sessionManager.appendMessageAsync(note);
              assertBinding();
              activeSession.agent.state.messages = [...activeSession.messages, note];
              messagesSnapshot = [...messagesSnapshot, note];
            });
          }
        });
      } catch (error) {
        if (committedMessageId && target) {
          throw new SessionTranscriptMessageCommittedError(committedMessageId, error, target);
        }
        throw error;
      }
    }
  } finally {
    const attachment = preparedStreamRuntime.stream.registration;
    const deferredLifecycleOwner = preparedStreamRuntime.stream.deferredLifecycleOwner;
    clearAttemptTimeoutTimers();
    // Every release belongs to this owner; one broken callback must not strand
    // the active run or mask the prompt failure that caused teardown.
    const cleanups: Array<readonly [string, () => void]> = [
      ["unsubscribe", unsubscribe],
      ["backend detach", () => attempt.replyOperation?.detachBackend(queueHandle)],
    ];
    if (!deferredLifecycleOwner) {
      cleanups.push([
        "active run cleanup",
        () =>
          detachActiveEmbeddedRun(
            attempt.sessionId,
            queueHandle,
            attempt.sessionKey,
            attempt.sessionFile,
            undefined,
            attachment,
          ),
      ]);
    }
    for (const [name, cleanup] of cleanups) {
      try {
        cleanup();
      } catch (error) {
        cleanupError ??= error instanceof Error ? error : new Error(String(error));
        log.error(
          `CRITICAL: ${name} failed, possible resource leak: runId=${attempt.runId} ${String(error)}`,
        );
      }
    }
  }

  if (cleanupError !== undefined) {
    throw cleanupError;
  }

  const beforeAgentFinalizeRevisionReason = getBeforeAgentFinalizeRevisionReason();
  const result = completeEmbeddedAttemptResult(input, settledStream, {
    ...promptState,
    sessionIdUsed,
    sessionFileUsed,
    messagesSnapshot,
    ...(execution?.timeoutOutcome ? { promptTimeoutOutcome: execution.timeoutOutcome } : {}),
    ...(beforeAgentFinalizeRevisionReason ? { beforeAgentFinalizeRevisionReason } : {}),
  });
  state.trajectoryEndRecorded = true;
  return result;
}
