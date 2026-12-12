import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { captureSessionModelContextView } from "../../../config/sessions/session-model-context-view.js";
import {
  runWithSessionSourceScope,
  type SessionSourceAssertion,
} from "../../../config/sessions/session-source-authority.js";
import type { ImageContent, UserMessage } from "../../../llm/types.js";
import { readModelPromptProjection } from "../../../sessions/user-turn-transcript.message.js";
import type { createTrajectoryRuntimeRecorder } from "../../../trajectory/runtime.js";
import { isTextContentBlock } from "../../content-blocks.js";
import type { Agent, AgentMessage } from "../../runtime/index.js";
import type { NextUserMessagePersistence } from "../../session-tool-result-guard.js";
import { buildSessionsYieldContextMessage } from "../../sessions-yield-context.js";
import { agentSessionQueuePromptContext } from "../../sessions/agent-session-prompting.js";
import type { FixedRequestTokenPressure } from "../../sessions/context-token-pressure.js";
import type { AgentSession } from "../../sessions/index.js";
import { withSessionManagerWrite } from "../../sessions/session-manager-write-admission.js";
import { TOOL_FAILURE_INSTRUCTION } from "../../tool-outcome-instructions.js";
import {
  declarePromptHistoryRewrite,
  recordAggregateTruncation,
} from "../prompt-cache-observability.js";
import type { MeasuredRequestContext } from "../prompt-cache-request-observer.js";
import type { ActiveEmbeddedRunAttachment } from "../run-state.js";
import { updateActiveEmbeddedRunSnapshot } from "../runs.js";
import type { ToolResultPromptProjectionState } from "../session-prompt-state.js";
import { truncateOversizedToolResultsInMessages } from "../tool-result-truncation.js";
import { snapshotRecentMessages } from "./attempt-context-summary.js";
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
import type { RuntimeContextCustomMessage } from "./runtime-context-prompt.js";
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
    | "inputAlreadyDelivered"
    | "abortSignal"
  >;
  registration?: ActiveEmbeddedRunAttachment;
  activeSession: PromptSubmissionSession;
  appendContext?: string;
  contextTokenBudget: number;
  compactBeforeRequest?: ReturnType<typeof createRequestBoundaryCompaction>;
  images: ImageContent[];
  modelPrompt: string;
  modelPromptProvenance?: EmbeddedRunAttemptParams["inputProvenance"];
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
    /** The measured anchor of a request that this request only appends to. */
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
  transcriptLeafId: string | null;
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
    attempt.skipPreparedUserTurnMessage !== true && userTurnRecorder?.hasPersisted() === true
      ? (userTurnRecorder.getPersistedMessage?.() ?? userTurnRecorder.message)?.idempotencyKey
      : undefined;
  // An in-place resend reuses the admitted turn from context. When context lost it (a
  // compaction summarized it, or a context engine returned its own copy), appending the
  // prompt again under that key would re-admit the turn and, after the turn's completed
  // tool calls, read as a new request; the attempt continues from the transcript instead.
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

  const replayInstruction =
    attempt.replayCurrentTranscript === "with_tool_failure_instruction"
      ? {
          role: "user" as const,
          content: TOOL_FAILURE_INSTRUCTION,
          operatorMessage: { turnScoped: true },
          timestamp: Date.now(),
        }
      : undefined;
  const installProviderPromptHistoryTransform = (): (() => void) => {
    const baseStreamFn = activeSession.agent.streamFn;
    let attemptDispatched = false;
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
          // Runtime admission queues behind the user append; join it outside that write lane.
          await userTurnRecorder?.waitForRuntimePersistence();
          assertRequestCurrent();
          await input.persistToolResultProjections();
          assertRequestCurrent();
          const foregroundRequest = captureCurrentPromptForModel && !activeSession.isCompacting;
          const afterRepetition =
            !attemptDispatched && attempt.afterRepetition && attempt.skipPreparedUserTurnMessage;
          const requestContext =
            foregroundRequest && (replayInstruction || afterRepetition)
              ? {
                  ...context,
                  messages: [
                    ...context.messages,
                    ...(replayInstruction ? [replayInstruction] : []),
                    ...(afterRepetition ? [buildRepetitionRecoveryReminder()] : []),
                  ],
                }
              : context;
          // Observe before V2 decides: only this observation can anchor the request's
          // measured prefix. A checkpoint request is observed again as its own request.
          const fixedTokenPressure = foregroundRequest
            ? input.prepareRequestTokenPressure?.(requestContext)
            : undefined;
          const requestAnchor = foregroundRequest
            ? await input.onModelRequest?.(
                model,
                requestContext,
                options?.signal,
                fixedTokenPressure,
              )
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
              requestContext === context ? requestAnchor : undefined,
              fixedTokenPressure,
              assembledView,
            );
            assertRequestCurrent();
          }
          assertRequestCurrent();
          input.assertHostActive?.();
          // A capturing harness never dispatches unfrozen: before this attempt's first send, a
          // turn the prompt transform could not project (it left the request) freezes as its own
          // transcript text.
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
          const stream = await baseStreamFn(model, requestContext, options);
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
        // Bind measured pressure to the final ID-normalized provider context.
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

  input.onFinalPromptText(transcriptPrompt);
  input.trajectoryRecorder?.recordEvent("prompt.submitted", {
    prompt: input.modelPrompt,
    systemPrompt: input.systemPrompt,
    messages: activeSession.messages,
    imagesCount: input.images.length,
  });
  updateActiveEmbeddedRunSnapshot(input.registration, {
    transcriptLeafId: input.transcriptLeafId,
    messages: snapshotRecentMessages(activeSession.messages),
    inFlightPrompt: transcriptPrompt,
  });

  // An internal prompt has no transcript recorder to capture a model-facing projection,
  // so it is submitted and persisted as the exact text the model receives.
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
        modelPromptProvenance: input.modelPromptProvenance,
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
  // Retain the model prefix without attributing a synthetic or internal prompt to a human;
  // suppressing it would orphan the runtime context persisted after it.
  const modelOnlyPrompt = input.runtimeOnly || internalPrompt;
  if (modelOnlyPrompt) {
    input.setNextUserMessagePersistence?.("runtime");
  }
  try {
    // Persist after the user (or synthetic runtime prompt), retiring unconsumed
    // context when preflight handles or rejects the prompt before the loop starts.
    const cleanupRuntimeContextMessage = input.runtimeContextMessage
      ? activeSession[agentSessionQueuePromptContext](input.runtimeContextMessage)
      : () => {};
    try {
      await input.promptActiveSession(submittedPrompt, promptOptions);
    } finally {
      cleanupRuntimeContextMessage();
    }
  } finally {
    if (modelOnlyPrompt) {
      // Preflight can fail before consuming the one-shot persistence mode.
      input.setNextUserMessagePersistence?.("normal");
    }
    cleanupProviderPromptHistoryTransform();
    cleanupModelPromptTransform();
  }
}

type PromptSubmissionSkipReason = "blank_user_prompt" | "empty_prompt_history_images";

/** Classifies prompt submissions that have no visible current-turn content. */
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

/** Classifies prompt failures and performs yield or mid-turn recovery. */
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
    // Publish terminal state before fallible recovery so outer cleanup still recognizes the yield.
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
          // Append to the same branch, after its synthetic abort suffix has been removed.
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
        // Yield cleanup owns this rewrite; settle its projection before handing off the lane.
        // The caller signal stays live during a deliberate sessions_yield provider abort.
        const { waitForSessionTranscriptProjection } =
          await import("../../../config/sessions/session-transcript-reconcile.js");
        await waitForSessionTranscriptProjection(target, input.attempt.abortSignal);
      }
    });
    return {};
  }

  // The prompt phase records the boundary's committed compaction after the loop settles.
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
