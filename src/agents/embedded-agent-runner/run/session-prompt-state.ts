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
import type { AgentMessage } from "../../runtime/index.js";
import type { CustomMessage } from "../../sessions/messages.js";
import { appendSessionTranscriptNote } from "../../sessions/session-manager-write-admission.js";
import {
  persistedUserTurnKey,
  TOOL_FAILURE_INSTRUCTION,
  turnHoldsToolFailureInstruction,
} from "../../tool-outcome-instructions.js";
import type { AcceptedCompactionSuccessor } from "../compaction-successor.js";
import { log } from "../logger.js";
import { buildOutputLimitNoticeText } from "./incomplete-turn-recovery.js";
import type {
  CompactedTurnRetry,
  RunEmbeddedAgentParamsWithSessionFile,
} from "./internal-params.js";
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
  preserveActiveTurn?: true | CompactedTurnRetry;
  afterRepetition?: true;
};

const CONTINUATION_NOTES: readonly [string, string] = [
  TRANSCRIPT_CONTINUATION_PROMPT,
  `${TRANSCRIPT_CONTINUATION_PROMPT} ${TOOL_FAILURE_INSTRUCTION}`,
];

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
  let settleOwnedTranscriptProjection = false;
  let suppressNextUserMessagePersistence = params.suppressNextUserMessagePersistence ?? false;
  let basePromptOverride: string | undefined;
  let continuation: EmbeddedRunAttemptParams["continuation"];
  const releaseContinuation = () => {
    if (continuation) {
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
  const canReplayCurrentUserTurn = (tailSettled: boolean) => {
    const recorder = params.userTurnTranscriptRecorder;
    return (
      (!activePrompt.internal ||
        (tailSettled && CONTINUATION_NOTES.includes(basePromptOverride ?? ""))) &&
      activePrompt.persisted &&
      Boolean(persistedUserTurnKey(recorder))
    );
  };
  const continueTranscript = (options?: {
    unsettledTail?: boolean;
    includeToolFailureInstruction?: boolean;
    afterRepetition?: true;
    transcript?: readonly AgentMessage[];
  }) => {
    if (params.onContextEngineTurnCandidate) {
      activePrompt.preserveActiveTurn = true;
    }
    if (options?.includeToolFailureInstruction) {
      activePrompt.includeToolFailureInstruction = true;
    }
    const question = params.clientConversation?.at(-1)?.entry.body;
    const restoreClientPrompt =
      question !== undefined &&
      params.userTurnTranscriptRecorder?.getPersistedMessage?.()?.content === question;
    if (
      !restoreClientPrompt &&
      !options?.unsettledTail &&
      canReplayCurrentUserTurn(options?.unsettledTail === false)
    ) {
      activePrompt.internal = false;
      activePrompt.replayCurrentTranscript = activePrompt.includeToolFailureInstruction
        ? "with_tool_failure_instruction"
        : true;
      return;
    }
    const instruction =
      activePrompt.includeToolFailureInstruction &&
      !turnHoldsToolFailureInstruction(
        options?.transcript ?? [],
        persistedUserTurnKey(params.userTurnTranscriptRecorder),
      )
        ? CONTINUATION_NOTES[1]
        : CONTINUATION_NOTES[0];
    activateInternalPrompt(
      restoreClientPrompt ? `${params.prompt}\n\n${instruction}` : instruction,
      options?.afterRepetition,
    );
  };
  const waitForCurrentUserMessagePersistence = async () => {
    if (params.userTurnTranscriptRecorder?.hasRuntimePersistencePending() === true) {
      await params.userTurnTranscriptRecorder.waitForRuntimePersistence();
    }
  };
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
        content: buildOutputLimitNoticeText(toolCallId),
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
    markOwnedTranscriptRetry: (retry?: CompactedTurnRetry) => {
      settleOwnedTranscriptProjection = true;
      if (retry && activePrompt.preserveActiveTurn) {
        activePrompt.preserveActiveTurn = retry;
      }
    },
    settleOwnedTranscriptProjection: async (
      target: AgentRunSessionTarget | undefined,
      abortSignal?: AbortSignal,
    ) => {
      const sessionId = target?.sessionId ?? activeSessionId;
      if (settleOwnedTranscriptProjection && !params.sessionManager && target && sessionId) {
        settleOwnedTranscriptProjection = false;
        const { waitForSessionTranscriptProjection } =
          await import("../../../config/sessions/session-transcript-reconcile.js");
        await waitForSessionTranscriptProjection({ ...target, sessionId }, abortSignal);
      }
    },
    continueFromCurrentTranscript: (options?: {
      unsettledTail?: boolean;
      includeToolFailureInstruction?: boolean;
      afterRepetition?: true;
      messages?: NonNullable<EmbeddedRunAttemptParams["continuation"]>["messages"];
      transcript?: readonly AgentMessage[];
    }) => {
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
