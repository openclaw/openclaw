import type { SessionAdmissionTransition } from "../../../config/sessions/session-admission-transition.types.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../../config/sessions/transcript-write-context-store.js";
import {
  withOwnedSessionTranscriptWrites,
  type SessionTranscriptWriterFence,
} from "../../../config/sessions/transcript-write-context.js";
import type { ContextEngineSessionTarget } from "../../../context-engine/types.js";
import { getAgentRunContext, registerAgentRunContext } from "../../../infra/agent-run-registry.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { adoptExecRequestSession } from "../../../infra/exec-request-context.js";
import type { AgentRunSessionTarget } from "../../run-session-target.types.js";
import type { CustomMessage } from "../../sessions/messages.js";
import { appendSessionTranscriptNote } from "../../sessions/session-manager-write-admission.js";
import { TOOL_FAILURE_INSTRUCTION } from "../../tool-outcome-instructions.js";
import type { AcceptedCompactionSuccessor } from "../compaction-successor.js";
import { log } from "../logger.js";
import type { RunEmbeddedAgentParamsWithSessionFile } from "./internal-params.js";
import {
  buildContextEngineCompactionSessionTarget,
  prepareInitialSessionWriter,
} from "./session-bootstrap.js";
import { TRANSCRIPT_CONTINUATION_PROMPT } from "./transcript-continuation-prompt.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type ActivePrompt = {
  override?: string;
  persisted: boolean;
  internal: boolean;
  replayCurrentTranscript?: EmbeddedRunAttemptParams["replayCurrentTranscript"];
  includeToolFailureInstruction?: true;
  resumeAfterEngineCompaction?: true;
  afterRepetition?: true;
};

export async function createEmbeddedRunSessionPromptState(input: {
  runParams: RunEmbeddedAgentParamsWithSessionFile;
  sessionAgentId: string;
  resolvedSessionKey: string;
  lifecycleGeneration: NonNullable<RunEmbeddedAgentParamsWithSessionFile["lifecycleGeneration"]>;
  onInterrupt: (reason: Error) => void;
}) {
  const { runParams: params, sessionAgentId, resolvedSessionKey, lifecycleGeneration } = input;
  let activeSessionId = params.sessionId;
  let activeSessionFile = params.sessionFile;
  let activeSessionTarget: ContextEngineSessionTarget | undefined =
    await buildContextEngineCompactionSessionTarget({
      agentId: params.agentId ?? sessionAgentId,
      config: params.config,
      sessionFile: activeSessionFile,
      sessionId: activeSessionId,
      sessionKey: resolvedSessionKey,
      sessionTarget: params.sessionTarget,
    });
  const expectedWriterRunId = params.sessionTarget?.expectedWriterRunId?.trim();
  const existingWriterFence: SessionTranscriptWriterFence | undefined = expectedWriterRunId
    ? {
        expectedLifecycleRevision: params.sessionTarget?.expectedLifecycleRevision,
        expectedWriterRunId,
      }
    : undefined;
  const initialOwner = await prepareInitialSessionWriter({
    runParams: params,
    target: activeSessionTarget,
    onInterrupt: input.onInterrupt,
  });
  const initialWriter = initialOwner?.writer;
  const initialTarget = initialWriter ? { ...activeSessionTarget } : undefined;
  let sessionTargetAdopted = false;
  let committedCompactionSuccessor: AcceptedCompactionSuccessor | undefined;
  const committedCompactionTransitions: SessionAdmissionTransition[] = [];
  // Only retries after this run mutates its transcript may wait for deferred projection work.
  // Fresh attempts retain the projection owner's bounded, retryable failure contract.
  let settleOwnedTranscriptProjection = false;
  let suppressNextUserMessagePersistence = params.suppressNextUserMessagePersistence ?? false;
  let basePromptOverride: string | undefined;
  let continuation: EmbeddedRunAttemptParams["continuation"];
  const releaseContinuation = () => {
    if (continuation) {
      // Harness parameter copies may retain the envelope after its run-owned payload expires.
      continuation.messages = [];
      continuation.prompt = "";
      continuation = undefined;
    }
  };
  let compactionContinuationInstruction: string | undefined;
  const handedOffTranscript = getAgentRunContext(params.runId)?.transcriptContinuation;
  const activePrompt: ActivePrompt = {
    ...(handedOffTranscript?.includeToolFailureInstruction
      ? { includeToolFailureInstruction: true }
      : {}),
    get override() {
      const instruction = compactionContinuationInstruction;
      return instruction && basePromptOverride?.trim()
        ? `${basePromptOverride}\n\n${instruction}`
        : (instruction ?? basePromptOverride);
    },
    persisted: suppressNextUserMessagePersistence,
    internal: false,
  };

  const notifySessionIdChanged = (previousSessionId: string) => {
    // Update host provenance before callbacks can close the exact run owner.
    registerAgentRunContext(params.runId, { sessionId: activeSessionId, lifecycleGeneration });
    adoptExecRequestSession({ runId: params.runId, previousSessionId, sessionId: activeSessionId });
    params.replyOperation?.updateSessionId(activeSessionId);
    params.onSessionIdChanged?.(activeSessionId);
  };
  const adoptSessionId = (nextSessionId: string | undefined) => {
    if (!nextSessionId || nextSessionId === activeSessionId) {
      return;
    }
    const previousSessionId = activeSessionId;
    activeSessionId = nextSessionId;
    notifySessionIdChanged(previousSessionId);
  };
  const capturePreparedCompactionTarget = (
    target: Pick<AcceptedCompactionSuccessor, "sessionId" | "sessionFile" | "sessionTarget">,
  ) => {
    activeSessionId = target.sessionId;
    activeSessionFile = target.sessionFile;
    activeSessionTarget = target.sessionTarget;
    sessionTargetAdopted = true;
  };
  const recordCommittedCompactionSuccessor = (accepted: AcceptedCompactionSuccessor) => {
    // Commit-edge bookkeeping only: observers may cancel before the patch promise
    // returns, so neither notification callbacks nor another await belongs here.
    if (accepted.admissionTransition && committedCompactionSuccessor !== accepted) {
      committedCompactionTransitions.push(accepted.admissionTransition);
    }
    committedCompactionSuccessor = accepted;
    capturePreparedCompactionTarget(accepted);
  };
  const notifyCompactionSessionAdopted = (previousSessionId: string | undefined) => {
    if (previousSessionId && previousSessionId !== activeSessionId) {
      notifySessionIdChanged(previousSessionId);
    }
  };
  // Internal control prompts are model-only context, never operator-authored transcript turns.
  const activateInternalPrompt = (prompt: string, afterRepetition?: true) => {
    basePromptOverride = prompt;
    Object.assign(activePrompt, {
      persisted: true,
      internal: true,
      replayCurrentTranscript: undefined,
      afterRepetition,
    });
    suppressNextUserMessagePersistence = true;
  };
  if (params.pluginRuntimeRefreshContinuation) {
    activateInternalPrompt(params.prompt);
  }
  const activateCompactionContinuation = (instruction: string) => {
    compactionContinuationInstruction = instruction;
    activateInternalPrompt(basePromptOverride ?? "");
  };
  const clearCompactionContinuation = () => (compactionContinuationInstruction = undefined);
  const onUserMessagePersisted: NonNullable<
    RunEmbeddedAgentParamsWithSessionFile["onUserMessagePersisted"]
  > = (message) => {
    // A persisted internal prompt replays its compaction instruction from history.
    if (activePrompt.internal) {
      clearCompactionContinuation();
    }
    const messageMetadata = message as {
      __openclaw?: { beforeAgentRunBlocked?: unknown };
    };
    const blockedBeforeAgentRun = messageMetadata["__openclaw"]?.beforeAgentRunBlocked;
    const markCurrentUserMessagePersisted = () => {
      activePrompt.persisted = true;
      params.onUserMessagePersisted?.(message);
    };
    const recorder = params.userTurnTranscriptRecorder;
    if (!recorder) {
      markCurrentUserMessagePersisted();
      return;
    }
    if (blockedBeforeAgentRun !== undefined) {
      // The policy gate already appended the redacted message under the runtime writer.
      recorder.markBlocked();
      markCurrentUserMessagePersisted();
      return;
    }
    const markWhenPersisted = (persisted: { message?: unknown } | undefined) => {
      if (persisted?.message || recorder.hasPersisted()) {
        markCurrentUserMessagePersisted();
      }
    };
    const observedPersistence = recorder
      .persistApproved()
      .then(markWhenPersisted)
      .catch((persistError: unknown) => {
        log.warn(
          `failed to persist canonical embedded user turn transcript: ${formatErrorMessage(persistError)}`,
        );
      });
    recorder.markRuntimePersistencePending(observedPersistence);
  };
  // Only a persisted operator turn with an idempotency key is replayed in place;
  // anything else would append a second copy of the original request.
  const canReplayCurrentUserTurn = () => {
    const recorder = params.userTurnTranscriptRecorder;
    return (
      !activePrompt.internal &&
      activePrompt.persisted &&
      recorder?.hasPersisted() === true &&
      Boolean((recorder.getPersistedMessage?.() ?? recorder.message)?.idempotencyKey)
    );
  };
  // Every transcript retry resends a persisted keyed turn in place with its completed tools:
  // a hidden prompt would append another user turn and runtime carrier on each retry and
  // break the provider prompt cache. Only a turn that cannot be replayed, or an attempt
  // whose tail is not a request to resend, continues through the hidden prompt.
  const continueTranscript = (options?: {
    unsettledTail?: boolean;
    includeToolFailureInstruction?: boolean;
    afterRepetition?: true;
  }) => {
    if (options?.includeToolFailureInstruction) {
      activePrompt.includeToolFailureInstruction = true;
    }
    if (!options?.unsettledTail && canReplayCurrentUserTurn()) {
      activePrompt.replayCurrentTranscript = activePrompt.includeToolFailureInstruction
        ? "with_tool_failure_instruction"
        : true;
      return;
    }
    activateInternalPrompt(
      activePrompt.includeToolFailureInstruction
        ? `${TRANSCRIPT_CONTINUATION_PROMPT} ${TOOL_FAILURE_INSTRUCTION}`
        : TRANSCRIPT_CONTINUATION_PROMPT,
      options?.afterRepetition,
    );
  };
  const waitForCurrentUserMessagePersistence = async () => {
    if (params.userTurnTranscriptRecorder?.hasRuntimePersistencePending() === true) {
      await params.userTurnTranscriptRecorder.waitForRuntimePersistence();
    }
  };
  // An earlier model candidate handed this turn off after its tools settled. Start like
  // that candidate's own transcript retry: never as a new submission of the request.
  if (
    handedOffTranscript &&
    !params.pluginRuntimeRefreshContinuation &&
    params.modelRun !== true &&
    params.promptMode !== "none"
  ) {
    continueTranscript({ unsettledTail: handedOffTranscript.unsettledTail });
  }

  return {
    [Symbol.asyncDispose]: async () => {
      try {
        await initialOwner?.close();
      } finally {
        releaseContinuation();
      }
    },
    get sessionId() {
      return activeSessionId;
    },
    get sessionFile() {
      return activeSessionFile;
    },
    set sessionFile(value: string) {
      activeSessionFile = value;
    },
    get sessionTarget() {
      return activeSessionTarget;
    },
    set sessionTarget(value: ContextEngineSessionTarget | undefined) {
      activeSessionTarget = value;
      sessionTargetAdopted = true;
    },
    get sessionTargetAdopted() {
      return sessionTargetAdopted;
    },
    get committedCompactionTransitions() {
      return Object.freeze([...committedCompactionTransitions]);
    },
    get committedCompactionSuccessor() {
      return committedCompactionSuccessor;
    },
    // Context engines receive only portable session identity. Keep the admitted
    // writer fact private while carrying it across rebased/adopted targets.
    get sessionWriterFence() {
      return existingWriterFence ?? initialWriter?.committedFence;
    },
    withSessionWriterContext: <T>(run: () => Promise<T>): Promise<T> => {
      const withContext = () =>
        initialWriter && !initialWriter.committedFence
          ? withOwnedSessionTranscriptWrites(
              {
                sessionTarget: initialTarget,
                initialWriter,
                withTranscriptWrite: initialWriter.withTranscriptWrite,
              },
              run,
            )
          : runWithoutOwnedSessionTranscriptWrites(run);
      return initialOwner && !initialWriter?.committedFence
        ? initialOwner.run(withContext)
        : withContext();
    },
    recordOutputLimitNotice: async (toolCallId: string | undefined) => {
      const note: CustomMessage = {
        role: "custom",
        customType: "incomplete-tool-call",
        content:
          (toolCallId
            ? `Runtime notice: The tool call ${JSON.stringify(toolCallId.slice(0, 200))} was cut off at the provider's output limit (max_output_tokens) and was not executed. Split the remaining work into smaller tool calls with shorter arguments only if the original request allows continuing that work. `
            : "Runtime notice: The model response reached the provider's output limit (max_output_tokens) before producing an answer. Continue with a shorter response and smaller tool calls only if the original request allows continuing that work. ") +
          "Use recorded tool results to determine what completed, and do not repeat completed actions. Inspect state only for actions whose outcomes are unknown.",
        display: false,
        details: { reason: "max_output_tokens", ...(toolCallId ? { toolCallId } : {}) },
        timestamp: Date.now(),
      };
      if (params.sessionManager) {
        await params.sessionManager.appendMessageAsync(note);
      } else {
        const target = activeSessionTarget;
        if (!target?.agentId || !target.sessionId || !target.sessionKey || !target.storePath) {
          throw new Error("Missing session transcript target for output-limit recovery");
        }
        await appendSessionTranscriptNote(
          {
            ...target,
            agentId: target.agentId,
            sessionId: target.sessionId,
            sessionKey: target.sessionKey,
            storePath: target.storePath,
            ...(existingWriterFence ?? initialWriter?.committedFence),
          },
          note,
          { config: params.config },
        );
      }
    },
    get activePrompt() {
      return activePrompt;
    },
    get continuation() {
      return continuation;
    },
    get suppressNextUserMessagePersistence() {
      return suppressNextUserMessagePersistence;
    },
    set suppressNextUserMessagePersistence(value: boolean) {
      suppressNextUserMessagePersistence = value;
    },
    adoptSessionId,
    capturePreparedCompactionTarget,
    recordCommittedCompactionSuccessor,
    notifyCompactionSessionAdopted,
    activateInternalPrompt,
    activateCompactionContinuation,
    clearCompactionContinuation,
    markOwnedTranscriptRetry: () => {
      settleOwnedTranscriptProjection = true;
    },
    settleOwnedTranscriptProjection: async (
      target: AgentRunSessionTarget | undefined,
      abortSignal?: AbortSignal,
    ) => {
      const sessionId = target?.sessionId ?? activeSessionId;
      // A caller's manager owns the transcript even when metadata has a durable target.
      // Waiting on that borrowed identity can block an unrelated in-memory retry.
      if (settleOwnedTranscriptProjection && !params.sessionManager && target && sessionId) {
        settleOwnedTranscriptProjection = false;
        const { waitForSessionTranscriptProjection } =
          await import("../../../config/sessions/session-transcript-reconcile.js");
        await waitForSessionTranscriptProjection({ ...target, sessionId }, abortSignal);
      }
    },
    continueFromCurrentTranscript: (options?: {
      /** The attempt left partial output or unsettled work, so its tail is not a request to resend. */
      unsettledTail?: boolean;
      includeToolFailureInstruction?: boolean;
      afterRepetition?: true;
      messages?: NonNullable<EmbeddedRunAttemptParams["continuation"]>["messages"];
    }) => {
      // Raw model runs load no transcript history; the original prompt is their only task context.
      if (params.modelRun === true || params.promptMode === "none") {
        return;
      }
      if (options?.messages) {
        const messages = [...(continuation?.messages ?? []), ...options.messages];
        releaseContinuation();
        continuation = {
          prompt: params.prompt,
          messages,
        };
      }
      continueTranscript(options);
    },
    onUserMessagePersisted,
    waitForCurrentUserMessagePersistence,
    prepareCompactedTranscriptRetry: async (assertActive: () => void) => {
      await waitForCurrentUserMessagePersistence();
      assertActive();
      settleOwnedTranscriptProjection = true;
      if (activePrompt.internal) {
        suppressNextUserMessagePersistence = activePrompt.persisted;
      } else if (activePrompt.persisted) {
        continueTranscript();
      }
    },
  };
}
