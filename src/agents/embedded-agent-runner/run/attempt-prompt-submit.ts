import { withProviderAcceptanceObserver } from "@openclaw/ai/transports";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import { captureSessionModelContextView } from "../../../config/sessions/session-model-context-view.js";
import {
  runWithSessionSourceScope,
  type SessionSourceAssertion,
} from "../../../config/sessions/session-source-authority.js";
import { resolveTimeoutMs } from "../../../config/timeout-defaults.js";
import { SESSION_READ_CAPACITY_WAIT_MS } from "../../../infra/worker-task-capacity-wait.js";
import type { ImageContent, UserMessage } from "../../../llm/types.js";
import { isRecordedAudioFact, readPersistedMediaFacts } from "../../../media/media-facts.js";
import { readUnsentTurnRecordings } from "../../../sessions/reply-operation-steered-input.js";
import { readModelPromptProjection } from "../../../sessions/user-turn-transcript.message.js";
import { readJobRemainingBudgetMs } from "../../../shared/abort-deadline-budget.js";
import type { createTrajectoryRuntimeRecorder } from "../../../trajectory/runtime.js";
import { isTextContentBlock } from "../../content-blocks.js";
import {
  type ContextHandoffRecord,
  emitContextHandoff,
  withContextHandoff,
  withShortenedRequest,
} from "../../harness/context-handoff.js";
import type { EmbeddedRunTrigger } from "../../run-trigger.js";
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
import {
  declarePromptHistoryRewrite,
  recordAggregateTruncation,
} from "../prompt-cache-observability.js";
import type { MeasuredRequestContext } from "../prompt-cache-request-observer.js";
import { checkpointSummaryRequest } from "../provider-prompt-state.js";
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
import type { RequestContextObservation } from "./preemptive-compaction.js";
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

const HISTORY_DISPATCH_RESERVE_MS = 250;

export function optionalHistoryCapacityWaitMs(input: {
  attemptRemainingMs: number | undefined;
  responseWindowMs: number | undefined;
  trigger?: EmbeddedRunTrigger;
  capacityWaitLimitMs?: number;
}): number {
  if (checkpointSummaryRequest.getStore() === true || input.responseWindowMs === undefined) {
    return 0;
  }
  const externalRemainingMs = readJobRemainingBudgetMs();
  // A cron job's watchdog starts outside the embedded attempt. If that
  // enclosing budget is unavailable for a cron run, skip optional recovery.
  if (input.trigger === "cron" && externalRemainingMs === undefined) {
    return 0;
  }
  const budgetMs =
    externalRemainingMs === undefined
      ? input.attemptRemainingMs
      : Math.min(input.attemptRemainingMs ?? Number.POSITIVE_INFINITY, externalRemainingMs);
  if (budgetMs === undefined) {
    return 0;
  }
  // History preparation runs before the stream watchdog starts. Its optional
  // wait must leave the configured model's effective response window inside
  // the earliest enclosing budget (job watchdog or attempt timer).
  const effectiveResponseWindowMs = Math.min(budgetMs, input.responseWindowMs);
  const spendableMs = budgetMs - effectiveResponseWindowMs - HISTORY_DISPATCH_RESERVE_MS;
  return Math.min(
    input.capacityWaitLimitMs ?? SESSION_READ_CAPACITY_WAIT_MS,
    Math.max(0, spendableMs),
  );
}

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
    | "replyOperation"
    | "userTurnTranscriptRecorder"
    | "inputAlreadyDelivered"
    | "abortSignal"
    | "config"
    | "trigger"
  > &
    Partial<Pick<EmbeddedRunAttemptParams, "runId">>;
  beforePrompt?: () => Promise<void>;
  onForegroundRequest?: () => void;
  registration?: ActiveEmbeddedRunAttachment;
  activeSession: PromptSubmissionSession;
  appendContext?: string;
  contextTokenBudget: number;
  compactBeforeRequest?: ReturnType<typeof createRequestBoundaryCompaction>;
  measureRequestBoundaryCompaction?: (compact: () => Promise<void>) => Promise<void>;
  /** The switch view this attempt opens its model's run with; its replies record it. */
  contextHandoff?: { record: ContextHandoffRecord; runId: string };
  images: ImageContent[];
  modelPrompt: string;
  normalizeToolCallIds?: Parameters<typeof wrapStreamFnWithMessageTransform>[1];
  onFinalPromptText: (prompt: string) => void;
  assertHostActive?: SessionSourceAssertion;
  getUserTranscriptContexts?: () => readonly UserTranscriptContext[] | undefined;
  withTranscriptWrite?: <T>(write: () => Promise<T>) => Promise<T>;
  prepareRequestTokenPressure?: (
    context: Parameters<StreamFn>[1],
    foregroundModel?: Parameters<StreamFn>[0],
  ) => FixedRequestTokenPressure;
  onModelRequest?: (
    model: Parameters<StreamFn>[0],
    context: Parameters<StreamFn>[1],
    signal?: AbortSignal,
    fixedTokenPressure?: FixedRequestTokenPressure,
    extendsRequest?: MeasuredRequestContext,
    capacityWaitBudgetMs?: number,
  ) => RequestContextObservation | undefined | Promise<RequestContextObservation | undefined>;
  getRunAbortRemainingMs?: () => number | undefined;
  effectiveResponseWindowMs?: number;
  persistToolResultProjections: () => Promise<void>;
  recordPrepWait?: (name: string, startedAt: number) => void;
  startProviderRequestPreparation?: () => void;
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
  const capacityWaitLimitMs = resolveTimeoutMs(
    "agent.prompt-worker-capacity-wait",
    SESSION_READ_CAPACITY_WAIT_MS,
    attempt.config,
  );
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
  const { recordPrepWait } = input;
  let promptSubmissionStartedAt: number | undefined;
  let agentLoopStartedAt: number | undefined;
  let agentLoopContextStartedAt: number | undefined;
  let promptProjectionWaitMs = 0;
  let firstStreamRequest = true;
  const installProviderPromptHistoryTransform = (): (() => void) => {
    const baseStreamFn = activeSession.agent.streamFn;
    let attemptDispatched = false;
    const persistThenStream: StreamFn = async (model, context, options) => {
      const measure = firstStreamRequest && recordPrepWait;
      firstStreamRequest = false;
      const assembledView =
        captureCurrentPromptForModel &&
        input.compactBeforeRequest &&
        !activeSession.isCompacting &&
        activeSession.sessionManager
          ? captureSessionModelContextView(activeSession.sessionManager)
          : undefined;
      const assertActiveBeforeScope =
        input.assertHostActive?.assertScopeCurrent ??
        (input.assertHostActive?.prepareSessionSourceScope ? undefined : input.assertHostActive);
      const assertBeforeScope = () => {
        options?.signal?.throwIfAborted();
        assertActiveBeforeScope?.();
      };
      assertBeforeScope();
      const persistenceStartedAt = !attemptDispatched && recordPrepWait ? Date.now() : undefined;
      await userTurnRecorder?.waitForRuntimePersistence();
      assertBeforeScope();
      await input.persistToolResultProjections();
      if (persistenceStartedAt !== undefined) {
        recordPrepWait?.("model-dispatch.transcript-persistence", persistenceStartedAt);
      }
      assertBeforeScope();
      const foregroundRequest = captureCurrentPromptForModel && !activeSession.isCompacting;
      const tokenPressureStartedAt = measure && foregroundRequest ? Date.now() : undefined;
      const fixedTokenPressure = foregroundRequest
        ? input.prepareRequestTokenPressure?.(context, model)
        : undefined;
      if (tokenPressureStartedAt !== undefined) {
        recordPrepWait?.("model-dispatch.token-pressure", tokenPressureStartedAt);
      }
      const observation = foregroundRequest
        ? await input.onModelRequest?.(
            model,
            context,
            options?.signal,
            fixedTokenPressure,
            undefined,
            optionalHistoryCapacityWaitMs({
              attemptRemainingMs: input.getRunAbortRemainingMs?.(),
              responseWindowMs: input.effectiveResponseWindowMs,
              trigger: input.attempt.trigger,
              capacityWaitLimitMs,
            }),
          )
        : undefined;
      assertBeforeScope();
      return runWithSessionSourceScope(
        input.assertHostActive,
        async () => {
          const assertRequestCurrent = () => {
            options?.signal?.throwIfAborted();
            (input.assertHostActive?.assertScopeCurrent ?? input.assertHostActive)?.();
          };
          const { compactBeforeRequest, measureRequestBoundaryCompaction } = input;
          let requestContext = context;
          if (foregroundRequest && compactBeforeRequest) {
            const compact = async () => {
              const fitted = await compactBeforeRequest(
                async (compactionModel, compactionContext, compactionOptions, extendsRequest) => {
                  await input.onModelRequest?.(
                    compactionModel,
                    compactionContext,
                    compactionOptions?.signal,
                    input.prepareRequestTokenPressure?.(compactionContext),
                    extendsRequest,
                    0,
                  );
                  assertRequestCurrent();
                  input.startProviderRequestPreparation?.();
                  return baseStreamFn(compactionModel, compactionContext, compactionOptions);
                },
                model,
                context,
                options,
                observation?.previousRequest,
                fixedTokenPressure,
                observation?.projectedPressure,
                assembledView,
              );
              assertRequestCurrent();
              if (fitted) {
                requestContext = fitted;
                declarePromptHistoryRewrite({ ...attempt, reason: "pruning" });
                await input.onModelRequest?.(
                  model,
                  fitted,
                  options?.signal,
                  input.prepareRequestTokenPressure?.(fitted, model),
                  undefined,
                  optionalHistoryCapacityWaitMs({
                    attemptRemainingMs: input.getRunAbortRemainingMs?.(),
                    responseWindowMs: input.effectiveResponseWindowMs,
                    trigger: input.attempt.trigger,
                    capacityWaitLimitMs,
                  }),
                );
                declarePromptHistoryRewrite({ ...attempt, reason: "pruning" });
                assertRequestCurrent();
              }
            };
            await (measureRequestBoundaryCompaction
              ? measureRequestBoundaryCompaction(compact)
              : compact());
          }
          assertRequestCurrent();
          input.assertHostActive?.();
          const sent =
            foregroundRequest && !attemptDispatched
              ? projectionRecorder?.getPersistedMessage?.()
              : undefined;
          const capture = projectionRecorder?.captureModelPromptProjection;
          if (sent && capture && readModelPromptProjection(sent) === undefined) {
            const projectionStartedAt = measure ? Date.now() : undefined;
            const text =
              typeof sent.content === "string"
                ? sent.content
                : (sent.content.find(isTextContentBlock)?.text ?? "");
            const freeze = () => capture(text, assertRequestCurrent);
            await (input.withTranscriptWrite ? input.withTranscriptWrite(freeze) : freeze());
            if (projectionStartedAt !== undefined) {
              recordPrepWait?.("model-dispatch.prompt-projection-fallback", projectionStartedAt);
            }
            assertRequestCurrent();
          }
          let requestOptions = options;
          if (foregroundRequest) {
            if (!attemptDispatched && input.contextHandoff) {
              emitContextHandoff({
                ...input.contextHandoff,
                sessionKey: attempt.sessionKey,
                provider: model.provider,
                model: model.id,
              });
            }
            attemptDispatched = true;
            const recordings = readUnsentTurnRecordings(attempt.replyOperation, projectionRecorder);
            if (!recordings.some(({ recorder }) => recorder === projectionRecorder)) {
              projectionRecorder?.markSentToProvider?.();
            }
            const submitted = recordings.filter(({ recorder }) => {
              const key = persistedUserTurnKey(recorder);
              return (
                key &&
                requestContext.messages.some(
                  (message) =>
                    message.role === "user" &&
                    "idempotencyKey" in message &&
                    message.idempotencyKey === key &&
                    readPersistedMediaFacts(message)?.some(isRecordedAudioFact),
                )
              );
            });
            if (submitted.length) {
              const confirm = async () => {
                for (const { recorder } of submitted) {
                  recorder.markSentToProvider?.(assertRequestCurrent);
                  await recorder.waitForRuntimePersistence();
                }
              };
              requestOptions = withProviderAcceptanceObserver<NonNullable<typeof options>>(
                {
                  ...options,
                  onResponse: async (response, responseModel) => {
                    await confirm();
                    return options?.onResponse?.(response, responseModel);
                  },
                },
                ({ kind }) => (kind === "provider_stream_opened" ? confirm() : undefined),
              );
            }
          }
          input.startProviderRequestPreparation?.();
          if (foregroundRequest) {
            input.onForegroundRequest?.();
          }
          const stream = await baseStreamFn(model, requestContext, requestOptions);
          if (requestContext !== context) {
            const result = stream.result.bind(stream);
            stream.result = async () => withShortenedRequest(await result());
          }
          const handoff = foregroundRequest ? input.contextHandoff?.record : undefined;
          if (handoff) {
            // Later turns of this model's run keep the view only when its replies record it.
            const result = stream.result.bind(stream);
            stream.result = async () => withContextHandoff(await result(), handoff);
          }
          return stream;
        },
        { checkAfter: false },
      );
    };
    const providerPromptStreamFn = wrapStreamFnWithMessageTransform(
      persistThenStream,
      (messages, model) => {
        if (agentLoopContextStartedAt !== undefined && firstStreamRequest) {
          recordPrepWait?.(
            "model-dispatch.agent-loop-context",
            agentLoopContextStartedAt + promptProjectionWaitMs,
          );
        }
        const historyTransformStartedAt =
          firstStreamRequest && recordPrepWait ? Date.now() : undefined;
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
        const normalizedMessages =
          input.normalizeToolCallIds?.(providerMessages, model) ?? providerMessages;
        if (historyTransformStartedAt !== undefined) {
          recordPrepWait?.("model-dispatch.stream-history-transform", historyTransformStartedAt);
        }
        return normalizedMessages;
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
        recordPromptProjectionWait: recordPrepWait
          ? (startedAt) => {
              if (agentLoopContextStartedAt !== undefined && firstStreamRequest) {
                const now = Date.now();
                promptProjectionWaitMs += Math.max(0, now - startedAt);
                recordPrepWait("model-dispatch.prompt-projection", now - promptProjectionWaitMs);
              }
            }
          : undefined,
        withTranscriptWrite: input.withTranscriptWrite,
        getUserTranscriptContexts: input.getUserTranscriptContexts,
        assertCurrent: input.assertHostActive,
      });
  const transformContext = activeSession.agent.transformContext;
  if (recordPrepWait && transformContext) {
    activeSession.agent.transformContext = (messages, signal) => {
      if (agentLoopStartedAt !== undefined && agentLoopContextStartedAt === undefined) {
        recordPrepWait("model-dispatch.prompt-submission", agentLoopStartedAt);
        agentLoopContextStartedAt = Date.now();
      }
      return transformContext.call(activeSession.agent, messages, signal);
    };
  }
  const armModelPromptTransform = (submitted: boolean) => {
    if (submitted && promptSubmissionStartedAt !== undefined && agentLoopStartedAt === undefined) {
      recordPrepWait?.("model-dispatch.prompt-preflight", promptSubmissionStartedAt);
      agentLoopStartedAt = Date.now();
    }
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
      const beforePromptStartedAt = recordPrepWait && input.beforePrompt ? Date.now() : undefined;
      await input.beforePrompt?.();
      if (beforePromptStartedAt !== undefined) {
        recordPrepWait?.("model-dispatch.before-prompt", beforePromptStartedAt);
      }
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
      promptSubmissionStartedAt = recordPrepWait ? Date.now() : undefined;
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
    if (recordPrepWait && transformContext) {
      activeSession.agent.transformContext = transformContext;
    }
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

/** Saves accepted messages the closing attempt withdrew, in order, for the next attempt to read. */
export async function saveWithdrawnMail(
  session: AgentSession,
  mail: readonly UserMessage[] = [],
  signal?: AbortSignal,
): Promise<void> {
  for (const message of mail) {
    signal?.throwIfAborted();
    if (await session.sessionManager.appendMessageAsync(message)) {
      session.messages.push(message);
    }
  }
}

export async function handleEmbeddedAttemptPromptError(input: {
  activeSession: AgentSession;
  attempt: PromptErrorAttempt;
  error: unknown;
  markYieldAborted: () => void;
  withOwnedTranscriptWrite: WithOwnedTranscriptWrite;
  withdrawnMail?: readonly UserMessage[];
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
          await saveWithdrawnMail(
            input.activeSession,
            input.withdrawnMail,
            input.attempt.abortSignal,
          );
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
