import {
  modelDictationRecording,
  bindModelInputMessage,
} from "@openclaw/ai/internal/model-request-body";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { captureSessionModelContextView } from "../../../config/sessions/session-model-context-view.js";
import {
  runWithSessionSourceScope,
  type SessionSourceAssertion,
} from "../../../config/sessions/session-source-authority.js";
import type { ImageContent, UserMessage } from "../../../llm/types.js";
import { getUserTurnTranscriptAdmissionOwner } from "../../../sessions/user-turn-transcript-admission.js";
import { readModelPromptProjection } from "../../../sessions/user-turn-transcript.message.js";
import type { createTrajectoryRuntimeRecorder } from "../../../trajectory/runtime.js";
import { isTextContentBlock } from "../../content-blocks.js";
import { type ContextHandoffRecord, withContextHandoff } from "../../harness/context-handoff.js";
import type { Agent, AgentMessage } from "../../runtime/index.js";
import type { NextUserMessagePersistence } from "../../session-tool-result-guard.js";
import { buildSessionsYieldContextMessage } from "../../sessions-yield-context.js";
import { agentSessionQueuePromptContext } from "../../sessions/agent-session-prompting.js";
import type { FixedRequestTokenPressure } from "../../sessions/context-token-pressure.js";
import type { AgentSession } from "../../sessions/index.js";
import { withSessionManagerWrite } from "../../sessions/session-manager-write-admission.js";
import {
  persistedUserTurnKey,
  TOOL_FAILURE_INSTRUCTION,
  turnHoldsToolFailureInstruction,
} from "../../tool-outcome-instructions.js";
import { assertDictationRoute } from "../dictation.js";
import {
  declarePromptHistoryRewrite,
  recordAggregateTruncation,
} from "../prompt-cache-observability.js";
import type { MeasuredRequestContext } from "../prompt-cache-request-observer.js";
import type { ActiveEmbeddedRunAttachment } from "../run-state.js";
import { recordActiveEmbeddedRunPrompt } from "../runs.js";
import type { ToolResultPromptProjectionState } from "../session-prompt-state.js";
import { truncateOversizedToolResultsInMessages } from "../tool-result-truncation.js";
import { installModelPromptProjection, resolveModelPromptText } from "./attempt-llm-boundary.js";
import type { UserTranscriptContext } from "./attempt-llm-boundary.types.js";
import {
  isSessionsYieldAbortError,
  stripSessionsYieldArtifacts,
} from "./attempt-sessions-yield.js";
import { waitForEmbeddedAbortSettle } from "./attempt-subscription-cleanup.js";
import { wrapStreamFnWithMessageTransform } from "./message-transform-stream-wrapper.js";
import type { createRequestBoundaryCompaction } from "./request-boundary-compaction.js";
import { RequestBoundaryCompactedSignal } from "./request-boundary-signal.js";
import {
  buildSystemUpdateMessage,
  type RuntimeContextCustomMessage,
} from "./runtime-context-prompt.js";
import {
  buildRepetitionRecoveryReminder,
  TRANSCRIPT_CONTINUATION_PROMPT,
} from "./transcript-continuation-prompt.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type PromptSubmissionSession = {
  sessionManager?: AgentSession["sessionManager"];
  messages: AgentMessage[];
  readonly isCompacting: boolean;
  [agentSessionQueuePromptContext]: AgentSession[typeof agentSessionQueuePromptContext];
  agent: {
    state: { messages: AgentMessage[] };
    streamFn: StreamFn;
    transformContext?: (messages: AgentMessage[], signal?: AbortSignal) => Promise<AgentMessage[]>;
    prepareNextTurn?: Agent["prepareNextTurn"];
    prepareNextTurnWithContext?: Agent["prepareNextTurnWithContext"];
    continue?: () => Promise<void>;
  };
};

type PromptActiveSession = (
  prompt: string,
  options?: Parameters<AgentSession["prompt"]>[1],
) => Promise<void>;

type TrajectoryRecorder = Awaited<ReturnType<typeof createTrajectoryRuntimeRecorder>>;

export async function submitEmbeddedAttemptPrompt(input: {
  attempt: Pick<
    EmbeddedRunAttemptParams,
    | "promptCacheKey"
    | "replayCurrentTranscript"
    | "sessionId"
    | "sessionKey"
    | "skipPreparedUserTurnMessage"
    | "afterRepetition"
    | "suppressNextUserMessagePersistence"
    | "userTurnTranscriptRecorder"
    | "dictationRecording"
    | "inputAlreadyDelivered"
    | "abortSignal"
  >;
  beforePrompt?: () => Promise<void>;
  registration?: ActiveEmbeddedRunAttachment;
  activeSession: PromptSubmissionSession;
  appendContext?: string;
  contextTokenBudget: number;
  compactBeforeRequest?: ReturnType<typeof createRequestBoundaryCompaction>;
  /** The switch view this attempt opens its model's run with; its replies record it. */
  contextHandoff?: ContextHandoffRecord;
  images: ImageContent[];
  modelPrompt: string;
  normalizeToolCallIds?: Parameters<typeof wrapStreamFnWithMessageTransform>[1];
  onFinalPromptText: (prompt: string) => void;
  assertHostActive?: SessionSourceAssertion;
  getUserTranscriptContexts?: () => readonly UserTranscriptContext[] | undefined;
  withTranscriptWrite?: <T>(write: () => Promise<T>) => Promise<T>;
  prepareRequestTokenPressure?: (context: Parameters<StreamFn>[1]) => FixedRequestTokenPressure;
  onModelRequest?: (
    model: Parameters<StreamFn>[0],
    context: Parameters<StreamFn>[1],
    signal?: AbortSignal,
    fixedTokenPressure?: FixedRequestTokenPressure,
    extendsRequest?: MeasuredRequestContext,
  ) => MeasuredRequestContext | undefined | Promise<MeasuredRequestContext | undefined>;
  persistToolResultProjections: () => Promise<void>;
  prependContext?: string;
  promptActiveSession: PromptActiveSession;
  runtimeContextMessage?: RuntimeContextCustomMessage;
  runtimeOnly: boolean;
  setNextUserMessagePersistence?: (mode: NextUserMessagePersistence) => void;
  systemPrompt: string;
  toolResultAggregateMaxChars: number;
  toolResultMaxChars: number;
  toolResultPromptProjectionState: ToolResultPromptProjectionState;
  trajectoryRecorder: TrajectoryRecorder | null;
  transcriptPrompt: string;
}): Promise<void> {
  const { activeSession, attempt } = input;
  if (attempt.inputAlreadyDelivered) {
    attempt.abortSignal?.throwIfAborted();
    input.assertHostActive?.();
    return;
  }
  const userTurnRecorder = attempt.userTurnTranscriptRecorder;
  const projectionRecorder =
    attempt.skipPreparedUserTurnMessage || input.runtimeOnly || userTurnRecorder?.isBlocked()
      ? undefined
      : userTurnRecorder;
  const currentUserIdempotencyKey =
    attempt.skipPreparedUserTurnMessage !== true
      ? persistedUserTurnKey(userTurnRecorder)
      : undefined;
  const continueFromTranscript =
    attempt.replayCurrentTranscript !== undefined &&
    currentUserIdempotencyKey !== undefined &&
    !activeSession.messages.some(
      (message) =>
        message.role === "user" &&
        "idempotencyKey" in message &&
        message.idempotencyKey === currentUserIdempotencyKey,
    );
  const persistedUserIdempotencyKey = continueFromTranscript
    ? undefined
    : currentUserIdempotencyKey;
  const transcriptPrompt = continueFromTranscript
    ? TRANSCRIPT_CONTINUATION_PROMPT
    : input.transcriptPrompt;

  const promptContextMessages = [
    ...(input.runtimeContextMessage ? [input.runtimeContextMessage] : []),
    ...(attempt.replayCurrentTranscript === "with_tool_failure_instruction" &&
    !turnHoldsToolFailureInstruction(activeSession.messages, currentUserIdempotencyKey)
      ? [buildSystemUpdateMessage(TOOL_FAILURE_INSTRUCTION, "runtime-context", true, "append")]
      : []),
    ...(attempt.afterRepetition && attempt.skipPreparedUserTurnMessage
      ? [buildRepetitionRecoveryReminder()]
      : []),
  ];
  const installProviderPromptHistoryTransform = (): (() => void) => {
    const baseStreamFn = activeSession.agent.streamFn;
    let attemptDispatched = false;
    const recording = attempt.dictationRecording;
    const persistThenStream: StreamFn = async (model, context, options) => {
      const assembledView =
        captureCurrentPromptForModel &&
        input.compactBeforeRequest &&
        !activeSession.isCompacting &&
        activeSession.sessionManager
          ? captureSessionModelContextView(activeSession.sessionManager)
          : undefined;
      return runWithSessionSourceScope(
        input.assertHostActive,
        async () => {
          const assertRequestCurrent = () => {
            options?.signal?.throwIfAborted();
            (input.assertHostActive?.assertScopeCurrent ?? input.assertHostActive)?.();
          };
          await userTurnRecorder?.waitForRuntimePersistence();
          assertRequestCurrent();
          await input.persistToolResultProjections();
          assertRequestCurrent();
          const foregroundRequest = captureCurrentPromptForModel && !activeSession.isCompacting;
          if (foregroundRequest) {
            assertDictationRoute(recording, model);
          }
          const fixedTokenPressure = foregroundRequest
            ? input.prepareRequestTokenPressure?.(context)
            : undefined;
          const requestAnchor = foregroundRequest
            ? await input.onModelRequest?.(model, context, options?.signal, fixedTokenPressure)
            : undefined;
          assertRequestCurrent();
          if (foregroundRequest && input.compactBeforeRequest) {
            await input.compactBeforeRequest(
              async (compactionModel, compactionContext, compactionOptions, extendsRequest) => {
                await input.onModelRequest?.(
                  compactionModel,
                  compactionContext,
                  compactionOptions?.signal,
                  input.prepareRequestTokenPressure?.(compactionContext),
                  extendsRequest,
                );
                assertRequestCurrent();
                return baseStreamFn(compactionModel, compactionContext, compactionOptions);
              },
              model,
              context,
              options,
              requestAnchor,
              fixedTokenPressure,
              assembledView,
            );
            assertRequestCurrent();
          }
          assertRequestCurrent();
          input.assertHostActive?.();
          const sent =
            foregroundRequest && !attemptDispatched
              ? projectionRecorder?.getPersistedMessage?.()
              : undefined;
          const capture = projectionRecorder?.captureModelPromptProjection;
          if (sent && capture && readModelPromptProjection(sent) === undefined) {
            const text =
              typeof sent.content === "string"
                ? sent.content
                : (sent.content.find(isTextContentBlock)?.text ?? "");
            const freeze = () => capture(text, assertRequestCurrent);
            await (input.withTranscriptWrite ? input.withTranscriptWrite(freeze) : freeze());
            assertRequestCurrent();
          }
          if (foregroundRequest) {
            attemptDispatched = true;
            projectionRecorder?.markSentToProvider?.();
          }
          let requestContext = context;
          let requestOptions = options;
          let completedDictationKey: string | undefined;
          const takeRecording = foregroundRequest && recording?.take;
          if (takeRecording) {
            const key = persistedUserTurnKey(userTurnRecorder);
            const sources = requestContext.messages.filter(
              (message) =>
                message.role === "user" && key && Reflect.get(message, "idempotencyKey") === key,
            );
            const source = sources[0];
            if (sources.length !== 1 || source?.role !== "user") {
              throw new Error("Missing or ambiguous dictation input. Send again as text.");
            }
            const recorded = { ...source };
            const streamOptions = { ...options };
            modelDictationRecording.set(streamOptions, {
              take: takeRecording,
              matchesInput: bindModelInputMessage(recorded),
              onCompleted: () => {
                recording.take = undefined;
                completedDictationKey = key;
              },
            });
            requestContext = {
              ...context,
              messages: context.messages.map((message) =>
                message === source ? recorded : message,
              ),
            };
            requestOptions = streamOptions;
          }
          const stream = await baseStreamFn(model, requestContext, requestOptions);
          const handoff = foregroundRequest ? input.contextHandoff : undefined;
          if (handoff || takeRecording) {
            const result = stream.result.bind(stream);
            stream.result = async () => {
              const answer = await result();
              const key = completedDictationKey;
              completedDictationKey = undefined;
              const confirm =
                key &&
                userTurnRecorder &&
                getUserTurnTranscriptAdmissionOwner(userTurnRecorder)
                  ?.confirmDictationAudioDelivery;
              if (
                key &&
                confirm &&
                answer.stopReason !== "error" &&
                answer.stopReason !== "aborted"
              ) {
                const write = () => confirm(key, assertRequestCurrent);
                await (input.withTranscriptWrite ? input.withTranscriptWrite(write) : write());
              }
              return handoff ? withContextHandoff(answer, handoff) : answer;
            };
          }
          return stream;
        },
        { checkAfter: false },
      );
    };
    const providerPromptStreamFn = wrapStreamFnWithMessageTransform(
      persistThenStream,
      (messages, model) => {
        const providerPromptHistoryTruncation = truncateOversizedToolResultsInMessages(
          messages,
          input.contextTokenBudget,
          input.toolResultMaxChars,
          input.toolResultAggregateMaxChars,
          input.toolResultPromptProjectionState,
        );
        const providerMessages = providerPromptHistoryTruncation.messages;
        if (providerPromptHistoryTruncation.truncatedCount > 0) {
          declarePromptHistoryRewrite({ ...attempt, reason: "pruning" });
        }
        if (providerPromptHistoryTruncation.aggregateTruncatedCount > 0) {
          recordAggregateTruncation(attempt);
        }
        return input.normalizeToolCallIds?.(providerMessages, model) ?? providerMessages;
      },
    );
    activeSession.agent.streamFn = providerPromptStreamFn;
    return () => {
      if (activeSession.agent.streamFn === providerPromptStreamFn) {
        activeSession.agent.streamFn = baseStreamFn;
      }
    };
  };

  const internalPrompt =
    continueFromTranscript ||
    attempt.skipPreparedUserTurnMessage === true ||
    (attempt.suppressNextUserMessagePersistence === true && userTurnRecorder === undefined);
  const submittedPrompt = internalPrompt
    ? resolveModelPromptText({ ...input, text: transcriptPrompt })
    : transcriptPrompt;
  let captureCurrentPromptForModel = false;
  const cleanupModelPromptTransform = internalPrompt
    ? () => {}
    : installModelPromptProjection({
        session: activeSession,
        carrier: input.runtimeContextMessage,
        transcriptPrompt: input.transcriptPrompt,
        modelPrompt: input.modelPrompt,
        prependContext: input.prependContext,
        appendContext: input.appendContext,
        shouldCapturePrompt: () => captureCurrentPromptForModel,
        recorder: projectionRecorder,
        withTranscriptWrite: input.withTranscriptWrite,
        getUserTranscriptContexts: input.getUserTranscriptContexts,
        assertCurrent: input.assertHostActive,
      });
  const armModelPromptTransform = (submitted: boolean) => {
    captureCurrentPromptForModel ||= submitted;
  };
  const promptOptions = {
    ...(!input.runtimeOnly && input.images.length > 0 ? { images: input.images } : {}),
    ...(persistedUserIdempotencyKey ? { persistedUserIdempotencyKey } : {}),
    preflightResult: armModelPromptTransform,
  };
  const cleanupProviderPromptHistoryTransform = installProviderPromptHistoryTransform();
  const modelOnlyPrompt = input.runtimeOnly || internalPrompt;
  if (modelOnlyPrompt) {
    input.setNextUserMessagePersistence?.("runtime");
  }
  try {
    const cleanupPromptContext = promptContextMessages.map((message) =>
      activeSession[agentSessionQueuePromptContext](message),
    );
    try {
      await input.beforePrompt?.();
      attempt.abortSignal?.throwIfAborted();
      input.assertHostActive?.();
      input.onFinalPromptText(transcriptPrompt);
      input.trajectoryRecorder?.recordEvent("prompt.submitted", {
        prompt: input.modelPrompt,
        systemPrompt: input.systemPrompt,
        messages: activeSession.messages,
        imagesCount: input.images.length,
      });
      recordActiveEmbeddedRunPrompt(input.registration, transcriptPrompt);
      await input.promptActiveSession(submittedPrompt, promptOptions);
    } finally {
      for (const cleanup of cleanupPromptContext) {
        cleanup();
      }
    }
  } finally {
    if (modelOnlyPrompt) {
      input.setNextUserMessagePersistence?.("normal");
    }
    cleanupProviderPromptHistoryTransform();
    cleanupModelPromptTransform();
  }
}

type PromptSubmissionSkipReason = "blank_user_prompt" | "empty_prompt_history_images";

export function resolvePromptSubmissionSkipReason(params: {
  prompt: string;
  messages: readonly unknown[];
  imageCount: number;
}): PromptSubmissionSkipReason | null {
  if (params.prompt.trim().length > 0 || params.imageCount > 0) {
    return null;
  }
  return params.messages.some(hasVisiblePromptHistory)
    ? "blank_user_prompt"
    : "empty_prompt_history_images";
}

function hasVisiblePromptHistory(message: unknown): boolean {
  if (!message || typeof message !== "object") {
    return false;
  }
  const record = message as { role?: unknown; content?: unknown };
  if (record.role !== "user" && record.role !== "assistant") {
    return false;
  }
  return hasNonEmptyContent(record.content);
}

function hasNonEmptyContent(content: unknown): boolean {
  if (typeof content === "string") {
    return content.trim().length > 0;
  }
  if (Array.isArray(content)) {
    return content.some(hasNonEmptyContent);
  }
  if (!content || typeof content !== "object") {
    return false;
  }
  const record = content as { text?: unknown; content?: unknown };
  return hasNonEmptyContent(record.text) || hasNonEmptyContent(record.content);
}

type PromptErrorAttempt = Pick<EmbeddedRunAttemptParams, "runId" | "sessionId" | "abortSignal">;
type WithOwnedTranscriptWrite = <T>(operation: () => Promise<T> | T) => Promise<T>;

type EmbeddedAttemptPromptErrorOutcome = {
  promptFailure?: {
    error: unknown;
    source: "prompt";
  };
};

export async function handleEmbeddedAttemptPromptError(input: {
  activeSession: AgentSession;
  attempt: PromptErrorAttempt;
  error: unknown;
  markYieldAborted: () => void;
  withOwnedTranscriptWrite: WithOwnedTranscriptWrite;
  withdrawnYieldMail?: readonly UserMessage[];
  yieldAbortSettled: Promise<void> | null;
  yieldDetected: boolean;
  yieldMessage: string | null;
}): Promise<EmbeddedAttemptPromptErrorOutcome> {
  const yieldAborted = input.yieldDetected && isSessionsYieldAbortError(input.error);
  if (yieldAborted) {
    input.markYieldAborted();
  }
  if (yieldAborted) {
    await waitForEmbeddedAbortSettle({
      promise: input.yieldAbortSettled,
      runId: input.attempt.runId,
      sessionId: input.attempt.sessionId,
      reason: "sessions_yield",
    });
    await input.withOwnedTranscriptWrite(async () => {
      const transcriptRewritten = await withSessionManagerWrite(
        input.activeSession.sessionManager,
        async () => {
          const rewritten = await stripSessionsYieldArtifacts(input.activeSession);
          for (const message of input.withdrawnYieldMail ?? []) {
            input.attempt.abortSignal?.throwIfAborted();
            if (await input.activeSession.sessionManager.appendMessageAsync(message)) {
              input.activeSession.messages.push(message);
            }
          }
          return rewritten;
        },
      );
      if (input.yieldMessage) {
        await input.activeSession.sendCustomMessage(
          buildSessionsYieldContextMessage(input.yieldMessage),
          { triggerTurn: false },
        );
      }
      const target = transcriptRewritten && input.activeSession.sessionManager.getSessionTarget();
      if (target) {
        const { waitForSessionTranscriptProjection } =
          await import("../../../config/sessions/session-transcript-reconcile.js");
        await waitForSessionTranscriptProjection(target, input.attempt.abortSignal);
      }
    });
    return {};
  }

  if (input.error instanceof RequestBoundaryCompactedSignal) {
    return {};
  }

  return {
    promptFailure: {
      error: input.error,
      source: "prompt",
    },
  };
}
