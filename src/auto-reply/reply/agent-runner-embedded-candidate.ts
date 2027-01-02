import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type {
  CompactionAccountingFact,
  SourceReplyRunParams,
} from "../../agents/embedded-agent-runner/run/internal-params.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { resolveAgentHarnessPolicy } from "../../agents/harness/policy.js";
import type { ReplyDeliveryState } from "../../agents/reply-completion.js";
import { resolveGroupSessionKey } from "../../config/sessions.js";
import { readSessionEntryInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { resolveCronSavedSubscription } from "../../cron/inference-binding.js";
import { logVerbose } from "../../globals.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { resolveSessionPinnedHarnessId } from "../../sessions/agent-harness-session-key.js";
import { markReplyOperationGlobalLaneWaitProgress } from "../../sessions/session-controller.js";
import {
  isMarkdownCapableMessageChannel,
  resolveMessageChannel,
} from "../../utils/message-channel.js";
import type { ReplyPayload } from "../types.js";
import { createAgentLifecycleTerminalBackstop } from "./agent-lifecycle-terminal.js";
import { resolveTerminalReplyDelivery } from "./agent-runner-core.js";
import {
  createAgentRunEventHandler,
  type CompactionNoticeState,
  type MessageToolDeliveryState,
} from "./agent-runner-event-handler.js";
import type { CompletedAgentAuthSelection } from "./agent-runner-execution.types.js";
import type { AgentFallbackCandidateCommonParams } from "./agent-runner-fallback-cycle.types.js";
import { runMemoryFlushIfNeeded } from "./agent-runner-memory.js";
import { buildFallbackCandidateTurnParams } from "./agent-runner-run-params.js";
import { buildEmbeddedRunExecutionParams } from "./agent-runner-utils.js";
import { shouldBridgePreambleEvents } from "./get-reply.types.js";
import type { DirectBlockDelivery } from "./reply-delivery.js";
import { parseReplyDirectives } from "./reply-directives.js";
import { resolveReplyOperationTerminationFields } from "./reply-operation-abort.js";
import {
  bindSourceReplyDeliveryRuntime,
  readSourceReplyDeliveryRuntime,
} from "./source-reply-delivery-runtime.js";

export async function runEmbeddedFallbackCandidate(
  params: AgentFallbackCandidateCommonParams & {
    candidateAgentRuntime: string;
    candidateThinkingExplicit?: boolean;
    effectiveRun: AgentFallbackCandidateCommonParams["candidateRun"];
    directBlockDeliveries: DirectBlockDelivery[];
    getLifecycleGeneration: () => string;
    onLifecycleGeneration: (generation: string) => void;
    compactionNotices: CompactionNoticeState;
    messageToolDeliveryState: MessageToolDeliveryState;
    onCompactionFacts: (facts: {
      accounting?: CompactionAccountingFact;
      postCompactionModelAttempted: boolean;
    }) => void;
  },
): Promise<{
  result: Awaited<ReturnType<typeof runEmbeddedAgent>>;
  maintenanceAuthProfile?: CompletedAgentAuthSelection;
}> {
  const turn = params.turn;
  const resolveReplyDeliveryFacts: NonNullable<
    SourceReplyRunParams["resolveReplyDeliveryFacts"]
  > = async (minimumAssistantMessageIndex, refusedAssistantMessageIndex) => {
    let source: ReplyDeliveryState = "pending";
    const terminal = await resolveTerminalReplyDelivery({
      blockReplyPipeline: turn.blockReplyPipeline,
      directBlockDeliveries: params.directBlockDeliveries,
      minimumAssistantMessageIndex,
      refusedAssistantMessageIndex,
      resolveReplyDelivery: async (minimum, refused) => {
        const facts = await turn.opts?.resolveReplyDeliveryFacts?.(minimum, refused);
        if (facts) {
          source = facts.source;
          return facts.terminal;
        }
        source = (await turn.opts?.resolveReplyDelivery?.(minimum, refused)) ?? "missing";
        return source;
      },
    });
    return { source, terminal };
  };
  let maintenanceAuthProfile: CompletedAgentAuthSelection | undefined;
  const sourceReplyDeliveryRuntime = readSourceReplyDeliveryRuntime(params.candidateRun);
  const candidateRun = {
    ...params.candidateRun,
    ...params.candidateFastMode,
    thinkLevel: params.candidateThinkLevel,
    thinkingExplicit: params.candidateThinkingExplicit,
  };
  const runBaseParams = await buildEmbeddedRunExecutionParams({
    run: candidateRun,
    replyRoute: turn.followupRun,
    sessionCtx: turn.sessionCtx,
    hasRepliedRef: turn.opts?.hasRepliedRef,
    provider: params.provider,
    runId: params.runId,
    promptCacheKey: turn.opts?.promptCacheKey,
    cooldownProbe: params,
    model: params.model,
    agentRuntime: params.plan.runtime,
  });
  if (sourceReplyDeliveryRuntime) {
    bindSourceReplyDeliveryRuntime(runBaseParams, sourceReplyDeliveryRuntime);
  }
  const agentHarnessPolicy = params.agentHarnessRuntimeOverride
    ? ({ runtime: params.agentHarnessRuntimeOverride, runtimeSource: "model" } as const)
    : resolveAgentHarnessPolicy({
        provider: params.provider,
        modelId: params.model,
        config: params.runtimeConfig,
        agentId: turn.followupRun.run.agentId,
        sessionKey: turn.followupRun.run.runtimePolicySessionKey ?? turn.sessionKey,
      });
  let attemptCompactionCount = 0;
  let postCompactionModelAttempted = false;
  let compactionAccounting: CompactionAccountingFact | undefined;
  const lifecycleBackstop = createAgentLifecycleTerminalBackstop({
    runId: params.runId,
    sessionKey: turn.sessionKey,
    onTerminalEvent: turn.followupRun.run.internalEventExecution?.onTerminalEvent,
    suppressErrorNotice: turn.followupRun.run.internalEventExecution?.suppressErrorNotice,
    getLifecycleGeneration: params.getLifecycleGeneration,
    resolveTerminationFields: (error) =>
      resolveReplyOperationTerminationFields(error, params.runAbortSignal, turn.replyOperation),
  });
  params.onLifecycleBackstop(lifecycleBackstop);
  try {
    params.timing.logMilestoneIfSlow({
      runId: params.runId,
      sessionId: turn.followupRun.run.sessionId,
      sessionKey: turn.sessionKey,
      milestone: "before_embedded_run",
    });
    let eventHandler: ReturnType<typeof createAgentRunEventHandler> | undefined;
    const result = await params.timing.measure("embedded_run", () => {
      let toolResultChain: Promise<void> = Promise.resolve();
      const embeddedRunParams: SourceReplyRunParams = {
        ...runBaseParams,
        savedSubscription: resolveCronSavedSubscription(
          params.candidateRun.scheduledAutomation?.job,
          params.provider,
          params,
        ),
        beforeRecoveryCompaction: async ({
          preflightAdmission,
          onlyAccount,
          servedSpeed,
          reuseChatPrompt,
          ...recovery
        }) => {
          if (turn.recoveryMemoryFlushFailed) {
            return "skipped: already failed this turn";
          }
          const entry =
            turn.sessionKey && turn.storePath
              ? await readSessionEntryInWorker({
                  storePath: turn.storePath,
                  sessionKey: turn.sessionKey,
                })
              : turn.getActiveSessionEntry();
          if (entry?.sessionId !== recovery.sessionId) {
            return "skipped: source session changed";
          }
          turn.recoveryMemoryFlushFailed = true;
          const flushed = await runMemoryFlushIfNeeded({
            cfg: params.runtimeConfig,
            followupRun: {
              ...turn.followupRun,
              abortSignal: params.runAbortSignal ?? turn.followupRun.abortSignal,
              run: { ...candidateRun, ...recovery },
            },
            recoveryContextTokenBudget: recovery.contextTokenBudget,
            preflightAdmission,
            onlyAccount,
            servedSpeed,
            reuseChatPrompt,
            defaultModel: recovery.model,
            resolvedVerboseLevel: turn.resolvedVerboseLevel,
            sessionEntry: entry,
            sessionStore: turn.activeSessionStore,
            sessionKey: turn.sessionKey,
            runtimePolicySessionKey: turn.runtimePolicySessionKey,
            storePath: turn.storePath,
            replyOperation: turn.replyOperation,
            abortSignal: params.runAbortSignal,
            attemptSignal: recovery.signal,
            opts: { runId: params.runId },
          });
          turn.recoveryMemoryFlushFailed = ["failed", "exhausted"].includes(flushed.outcome);
          return flushed.outcome;
        },
        lifecycleGeneration: params.getLifecycleGeneration(),
        allowGatewaySubagentBinding: true,
        cronCreatorAuthorityCapability: turn.opts?.cronCreatorAuthorityCapability,
        cronCreatorAuthorityUnavailableReason:
          turn.opts?.turnAdoptionLifecycle?.cronCreatorAuthorityUnavailable,
        groupId: resolveGroupSessionKey(turn.sessionCtx)?.id,
        groupChannel:
          normalizeOptionalString(turn.sessionCtx.GroupChannel) ??
          normalizeOptionalString(turn.sessionCtx.GroupSubject),
        groupSpace: normalizeOptionalString(turn.sessionCtx.GroupSpace),
        ...buildFallbackCandidateTurnParams(params),
        requestedThinkLevel: params.plan.requestedThinkLevel,
        thinkingTurnExplicit: params.plan.thinkingTurnExplicit,
        ...turn.resumedCollector,
        contextWindow: turn.getActiveSessionEntry()?.contextWindow,
        sessionPromptDelivery: turn.getActiveSessionEntry()?.delivery,
        provider: params.provider,
        agentHarnessId: resolveSessionPinnedHarnessId(turn.getActiveSessionEntry()),
        agentHarnessRuntimeOverride: params.agentHarnessRuntimeOverride,
        agentHarnessRuntimePreparationHint:
          agentHarnessPolicy.runtimeSource !== "implicit" ? agentHarnessPolicy.runtime : undefined,
        sandboxSessionKey: turn.runtimePolicySessionKey,
        explicitSkillSelections: turn.followupRun.explicitSkillSelections,
        forceMessageTool:
          turn.followupRun.run.scheduledAutomation?.sourceDelivery?.messageTool.force ??
          turn.followupRun.run.sourceReplyDeliveryMode === "message_tool_only",
        ...(turn.followupRun.run.scheduledAutomation
          ? {
              disableMessageTool:
                turn.followupRun.run.scheduledAutomation.sourceDelivery?.messageTool.enabled ===
                false,
            }
          : {}),
        suppressTranscriptOnlyAssistantPersistence:
          turn.followupRun.run.suppressTranscriptOnlyAssistantPersistence,
        assistantErrorTranscript: params.assistantErrorTranscript,
        authProfileFailurePolicy: params.authProfileFailurePolicy,
        ...(params.cyberAccessProgram ? { cyberAccessProgram: params.cyberAccessProgram } : {}),
        ...(params.authProfileId &&
        (params.cyberAccessProgram || runBaseParams.authProfileIdSource !== "user")
          ? { authProfileId: params.authProfileId, authProfileIdSource: "user" as const }
          : {}),
        onAutoCompactionSucceeded: (count) => {
          attemptCompactionCount = Math.max(attemptCompactionCount, count);
        },
        toolResultFormat: (() => {
          const channel = resolveMessageChannel(turn.sessionCtx.Surface, turn.sessionCtx.Provider);
          return !channel || isMarkdownCapableMessageChannel(channel) ? "markdown" : "plain";
        })(),
        toolProgressDetail: turn.toolProgressDetail,
        toolAuthorityFingerprint: turn.replyOperation?.toolAuthorityFingerprint,
        deferTerminalLifecycle: true,
        onAttemptStart: lifecycleBackstop.beginAttempt,
        onAttemptTerminalReplaced: lifecycleBackstop.replaceAttemptTerminal,
        onCompactionAccounting: (fact) => {
          compactionAccounting = fact;
        },
        onDeferredLifecycleOwner: params.deferredLifecycle.adopt,
        onDeferredLifecycleAbort: params.deferredLifecycle.abort,
        onRetryWait: params.deferredLifecycle.beginRetryWait,
        onExecutionStarted: async (info) => {
          if (info?.lifecycleGeneration) {
            params.onLifecycleGeneration(info.lifecycleGeneration);
          }
          if (agentHarnessPolicy.runtime !== "openclaw" || info?.backend === "cloud-worker") {
            await params.prepareAgentRunStart();
          }
          if (turn.followupRun.run.scheduledAutomation) {
            await params.notifyScheduledExecutionStarted(
              lifecycleBackstop,
              () => turn.sessionKey ?? turn.followupRun.run.sessionKey,
            );
          }
        },
        onExecutionPhase: (info) => {
          if (info.phase === "model_call_started" && attemptCompactionCount > 0) {
            postCompactionModelAttempted = true;
          }
          params.signalExecutionPhaseForTyping(info);
        },
        onLaneWait: ({ waiting }) => {
          const replyOperation = turn.replyOperation;
          if (waiting && replyOperation) {
            markReplyOperationGlobalLaneWaitProgress(replyOperation);
          }
          turn.followupRun.run.scheduledAutomation?.onLaneWait?.({ waiting: waiting !== false });
        },
        draftOwnsCommentaryProgress: turn.opts?.draftOwnsCommentaryProgress,
        blockReplyBreak: turn.resolvedBlockStreamingBreak,
        blockReplyChunking: turn.blockReplyChunking,
        onPartialReply: async (payload) => {
          if (params.preserveProgressCallbackStartOrder && turn.pendingToolTasks.size > 0) {
            await racePromiseWithAbortSignal(toolResultChain, params.runAbortSignal);
          }
          return params.presentation.presentPartialReply(payload, "embedded");
        },
        onAssistantMessageStart: async (assistantMessageIndex) => {
          await params.presentation.presentWithTyping(turn.typingSignals.signalMessageStart(), () =>
            turn.opts?.onAssistantMessageStart?.(assistantMessageIndex),
          );
        },
        onCommentaryText:
          turn.opts?.onItemEvent &&
          shouldBridgePreambleEvents(turn.opts) &&
          (!turn.blockStreamingEnabled || turn.opts.draftOwnsCommentaryProgress)
            ? async ({ itemId, text }) => {
                const progressText = turn.opts?.draftOwnsCommentaryProgress
                  ? parseReplyDirectives(text).text
                  : text;
                if (!progressText.trim()) {
                  return;
                }
                await turn.opts?.onItemEvent?.({
                  itemId,
                  kind: "preamble",
                  phase: "end",
                  progressText,
                });
              }
            : undefined,
        onReasoningStream:
          turn.typingSignals.shouldStartOnReasoning || turn.opts?.onReasoningStream
            ? async (payload) => {
                if (turn.followupRun.run.silentExpected) {
                  return;
                }
                await params.presentation.presentWithTyping(
                  turn.typingSignals.signalReasoningDelta(),
                  () =>
                    turn.opts?.onReasoningStream?.({
                      text: payload.text,
                      mediaUrls: payload.mediaUrls,
                      isReasoningSnapshot: payload.isReasoningSnapshot,
                      requiresReasoningProgressOptIn: payload.requiresReasoningProgressOptIn,
                    }),
                );
              }
            : undefined,
        streamReasoningInNonStreamModes: turn.opts?.streamReasoningInNonStreamModes,
        onReasoningEnd: turn.opts?.onReasoningEnd
          ? async () => {
              await turn.opts?.onReasoningEnd?.();
            }
          : undefined,
        onAgentEvent: (event) => {
          eventHandler ??= createAgentRunEventHandler({
            turn,
            lifecycleBackstop,
            prepareAgentRunStart: params.prepareAgentRunStart,
            notifyAgentRunStart: params.notifyAgentRunStart,
            sourceRepliesAreToolOnly:
              (sourceReplyDeliveryRuntime?.currentMode ??
                turn.followupRun.run.sourceReplyDeliveryMode) === "message_tool_only",
            messageToolDeliveryState: params.messageToolDeliveryState,
            provider: params.provider,
            model: params.model,
            effectiveSessionId: params.effectiveRun.sessionId,
            compactionNotices: params.compactionNotices,
            onCompactionCompleted: () => {
              attemptCompactionCount += 1;
              return attemptCompactionCount;
            },
          });
          return eventHandler(event);
        },
        onBlockReply: params.presentation.blockReplyHandler,
        resolveReplyDelivery: async (minimum, refused) =>
          (await resolveReplyDeliveryFacts(minimum, refused)).terminal,
        resolveReplyDeliveryFacts,
        confirmSourceProgress:
          !turn.opts?.resolveReplyDelivery && !turn.opts?.resolveReplyDeliveryFacts
            ? true
            : undefined,
        onBlockReplyFlush:
          turn.blockStreamingEnabled && turn.blockReplyPipeline
            ? async () => {
                await turn.blockReplyPipeline?.flush({ force: true });
              }
            : undefined,
        shouldEmitToolResult: turn.shouldEmitToolResult,
        shouldEmitToolOutput: turn.shouldEmitToolOutput,
        onToolResult: turn.opts?.onToolResult
          ? (payload: ReplyPayload) => {
              const delivery = toolResultChain.then(async () => {
                turn.replyOperation?.recordActivity();
                const { text, skip } = params.presentation.normalizeStreamingText(payload);
                if (skip) {
                  return;
                }
                if (text !== undefined) {
                  await turn.typingSignals.signalTextDelta(text);
                }
                await turn.opts?.onToolResult?.({ ...payload, text });
              });
              toolResultChain = delivery.catch((err: unknown) => {
                logVerbose(`tool result delivery failed: ${String(err)}`);
              });
              const task = toolResultChain.finally(() => {
                turn.pendingToolTasks.delete(task);
              });
              turn.pendingToolTasks.add(task);
              return delivery;
            }
          : undefined,
      };
      embeddedRunParams.onSuccessfulAuthProfile = (profileId) => {
        maintenanceAuthProfile = {
          authProfileId: profileId,
          authProfileIdSource: profileId
            ? profileId === embeddedRunParams.authProfileId
              ? embeddedRunParams.authProfileIdSource
              : "auto"
            : undefined,
        };
      };
      return runEmbeddedAgent(embeddedRunParams);
    });
    const resultCompactionCount = Math.max(0, result.meta?.agentMeta?.compactionCount ?? 0);
    attemptCompactionCount = Math.max(attemptCompactionCount, resultCompactionCount);
    return {
      result,
      maintenanceAuthProfile,
    };
  } finally {
    const accounting: CompactionAccountingFact | undefined =
      compactionAccounting ??
      (attemptCompactionCount > 0
        ? {
            kind: "presentation-only",
            count: attemptCompactionCount,
            currentContextSnapshot: { tokens: undefined },
          }
        : undefined);
    params.onCompactionFacts({ accounting, postCompactionModelAttempted });
  }
}
