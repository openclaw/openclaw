import {
  readRunExecutionGrant,
  readRunOperatorAuthority,
} from "../../agents/admitted-run-context.js";
import { narrowToolsAllowToSenderCeiling } from "../../agents/agent-command-execution-identity.js";
import { withAudioUploadPrompt } from "../../agents/audio-upload-fallback.js";
import {
  cliBackendAcceptsAuthProfileForwarding,
  resolveCliExecutionAuthProfileId,
} from "../../agents/cli-execution-auth.js";
import { buildCliMcpDelegationCapabilityBinding } from "../../agents/cli-runner/mcp-grant-context.js";
import {
  buildCliSessionForkRunParams,
  clearCliSessionInStore,
  settleCliSessionResult,
} from "../../agents/cli-session-store.js";
import { shouldClearFailedCliSessionBinding } from "../../agents/cli-session.js";
import {
  isFallbackAttempt,
  resolveDelegationCapability,
} from "../../agents/delegation-capability.js";
import { withAdmittedCliCandidate } from "../../agents/embedded-agent-runner/run-entry-cli.js";
import type { CompactionAccountingFact } from "../../agents/embedded-agent-runner/run/internal-params.js";
import { AgentHarnessPreflightError } from "../../agents/harness/errors.js";
import { isMemoryScribeSelection } from "../../agents/knowledge-scribe-scope.js";
import {
  getGeneratedMediaTaskIdsForSessionKey,
  hasNewGeneratedMediaTaskForSessionKey,
} from "../../agents/media-generation-activity.js";
import { findModelByNativeAlias, findModelInCatalog } from "../../agents/model-catalog-lookup.js";
import { assertParticipationRuntime } from "../../agents/participation-ceiling.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import { resolveCollapsedSessionAuthPinSource } from "../../config/sessions/auth-profile-override-provenance.js";
import { resolveCronSavedSubscription } from "../../cron/inference-binding.js";
import { scheduledNoticePrompt } from "../../infra/scheduled-notice.js";
import { promptAudioInput } from "../../media/prompt-image-input.js";
import { shouldPreserveUserFacingSessionStateForInputProvenance } from "../../sessions/input-provenance.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import { createAgentLifecycleTerminalBackstop } from "./agent-lifecycle-terminal.js";
import { resolveRunAuthProfile } from "./agent-runner-auth-profile.js";
import {
  createCliReasoningStreamBridge,
  createCliToolSummaryTracker,
  keepCliSessionBindingOnlyWhenReused,
  runCliAgentWithLifecycle,
} from "./agent-runner-cli-dispatch.js";
import { buildCommandOutputFromToolResultEvent } from "./agent-runner-command-output.js";
import type { AgentFallbackCandidateCommonParams } from "./agent-runner-fallback-cycle.types.js";
import { deliverPreparedBlockReply } from "./agent-runner-presentation.js";
import {
  buildFallbackCandidateTurnParams,
  buildReplyRunStateParams,
  resolveRunModelHasVision,
  resolveReplyScheduledToolPolicy,
} from "./agent-runner-run-params.js";
import { buildReplyRouteThreadingToolContext } from "./agent-runner-utils.js";
import { prepareCliReplyPayload } from "./cli-reply-payload.js";
import {
  createCompactionNoticePayload,
  deliverCompactionNoticePayload,
  shouldNotifyUserAboutCompaction,
} from "./compaction-notice.js";
import { shouldBridgePreambleEvents } from "./get-reply.types.js";
import { hasInboundAudio } from "./inbound-media.js";
import { resolveOriginMessageProvider } from "./origin-routing.js";
import { resolveSessionReplyMessageId } from "./reply-message-id.js";
import { resolveReplyOperationTerminationFields } from "./reply-operation-abort.js";
import { resolveReplyRunTrigger } from "./reply-turn-kind.js";
import { readSourceReplyDeliveryRuntime } from "./source-reply-delivery-runtime.js";

export async function runCliFallbackCandidate(
  params: AgentFallbackCandidateCommonParams & {
    cliExecutionProvider: string;
    lifecycleGeneration: string;
    onCompactionAccounting: (fact: CompactionAccountingFact) => void;
  },
): ReturnType<typeof runCliAgentWithLifecycle> {
  assertParticipationRuntime(readRunOperatorAuthority(params)?.participationCeiling, "cli");
  const turn = params.turn;
  const scribe = turn.followupRun.run.toolBindings?.knowledge_scribe;
  const audio = promptAudioInput({
    media: turn.followupRun.media,
    replyOperation: turn.replyOperation,
    userTurnTranscriptRecorder: params.userTurnTranscriptRecorder,
  });
  if (audio === "recording") {
    const message =
      "This CLI cannot send recordings. Choose a model that accepts audio input and try again.";
    throw new AgentHarnessPreflightError(message, { userMessage: message });
  }
  const onPreparedBlockReply = turn.opts?.onPreparedBlockReply;
  const onNativeBlockReply: NonNullable<typeof turn.opts>["onBlockReply"] =
    turn.opts?.onBlockReply ??
    (onPreparedBlockReply
      ? (payload, context) => deliverPreparedBlockReply({ onPreparedBlockReply }, payload, context)
      : undefined);
  const sendCompactionNotice = async (phase: "start" | "end" | "incomplete") => {
    if (!shouldNotifyUserAboutCompaction(params.runtimeConfig)) {
      return;
    }
    await deliverCompactionNoticePayload(
      createCompactionNoticePayload({
        phase,
        currentMessageId: resolveSessionReplyMessageId(turn.sessionCtx),
        applyReplyToMode: turn.applyReplyToMode,
      }),
      turn.opts?.onBlockReply ?? turn.onCompactionNoticePayload,
      phase,
    );
  };
  const expectedLifecycleRevision = turn.getActiveSessionEntry()?.lifecycleRevision;
  const nativeAliasEntry = findModelByNativeAlias(
    params.candidateRun.thinkingCatalog ?? [],
    params.cliExecutionProvider,
    params.model,
  );
  const selectedModelEntry =
    findModelInCatalog(params.candidateRun.thinkingCatalog ?? [], params.provider, params.model) ??
    nativeAliasEntry;
  const modelHasVision = await resolveRunModelHasVision({
    run: params.candidateRun,
    provider: params.provider,
    model: params.model,
  });
  const sessionKey = turn.sessionKey ?? turn.followupRun.run.sessionKey;
  const sessionTarget =
    sessionKey && turn.storePath
      ? {
          agentId: turn.followupRun.run.agentId,
          sessionId: turn.followupRun.run.sessionId,
          sessionKey,
          storePath: turn.storePath,
        }
      : undefined;
  const lifecycleBackstop = createAgentLifecycleTerminalBackstop({
    runId: params.runId,
    sessionKey: turn.sessionKey,
    onTerminalEvent: turn.followupRun.run.internalEventExecution?.onTerminalEvent,
    suppressErrorNotice: turn.followupRun.run.internalEventExecution?.suppressErrorNotice,
    startedAt: null,
    getLifecycleGeneration: () => params.lifecycleGeneration,
    resolveTerminationFields: (error) =>
      resolveReplyOperationTerminationFields(error, params.runAbortSignal, turn.replyOperation),
  });
  params.onLifecycleBackstop(lifecycleBackstop);
  const allowCliAuthProfileForwarding = cliBackendAcceptsAuthProfileForwarding({
    provider: params.cliExecutionProvider,
    config: params.runtimeConfig,
    agentId: params.candidateRun.agentId,
  });
  const hookMessageProvider = resolveOriginMessageProvider({
    originatingChannel: turn.followupRun.originatingChannel,
    provider: turn.sessionCtx.Provider,
  });
  const cliThreadingContext = buildReplyRouteThreadingToolContext({
    run: params.candidateRun,
    replyRoute: turn.followupRun,
    sessionCtx: turn.sessionCtx,
    hasRepliedRef: turn.opts?.hasRepliedRef,
  });
  const cliThreadRequired = cliThreadingContext.sameChannelThreadRequired === true;
  const cliCurrentThreadId = cliThreadRequired
    ? cliThreadingContext.currentThreadTs
    : (turn.followupRun.originatingThreadId ?? turn.sessionCtx.MessageThreadId);
  const cliReplyToMode = cliThreadRequired
    ? cliThreadingContext.replyToMode
    : (turn.followupRun.originatingReplyToMode ?? turn.sessionCtx.ReplyToMode);
  const cliCurrentMessageId =
    cliThreadingContext.currentMessageId != null
      ? String(cliThreadingContext.currentMessageId)
      : undefined;
  const commandDetailsVisible = turn.resolvedVerboseLevel === "full";
  const cliToolSummaryTracker = createCliToolSummaryTracker({
    detailMode: turn.toolProgressDetail,
    commandDetailsVisible,
    shouldEmitToolResult: turn.shouldEmitToolResult,
    shouldEmitToolOutput: turn.shouldEmitToolOutput,
    deliver: (payload) => turn.opts?.onToolResult?.(payload),
  });
  const deliverCliCommandOutcome = async (
    payload: Parameters<typeof cliToolSummaryTracker.noteToolEvent>[0],
    commandBearing: boolean,
  ) => {
    const onCommandOutput = turn.opts?.onCommandOutput;
    if (!onCommandOutput) {
      return;
    }
    const commandOutput = buildCommandOutputFromToolResultEvent({
      stream: "tool",
      data: { ...payload, commandBearing },
    });
    if (commandOutput) {
      await onCommandOutput(commandOutput);
    }
  };
  const bridgeCliPreambleProgress =
    Boolean(turn.opts?.onItemEvent) && shouldBridgePreambleEvents(turn.opts);
  const draftOwnsProgress = bridgeCliPreambleProgress && turn.opts?.draftOwnsCommentaryProgress;
  const bridgeCliDurableCommentary =
    !draftOwnsProgress &&
    Boolean(params.presentation.blockReplyHandler) &&
    (turn.blockStreamingEnabled || turn.opts?.commentaryPayloadsEnabled === true);
  const toolAuthorityRoute = { provider: params.provider, model: params.model };
  const toolAuthorityFingerprint =
    await turn.replyOperation?.bindToolAuthorityRouteAsync(toolAuthorityRoute);
  return params.timing.measure("cli_run", () =>
    withAdmittedCliCandidate(
      {
        claim: {
          sessionId: turn.followupRun.run.sessionId,
          sessionKey,
          agentId: turn.followupRun.run.agentId,
          runId: params.runId,
        },
        admission: {
          preparedRunAdmission: params.preparedRunAdmission,
          lifecycleGeneration: params.lifecycleGeneration,
          isFinalFallbackAttempt: params.isFinalFallbackAttempt,
          abortSignal: params.runAbortSignal,
          trigger: resolveReplyRunTrigger(turn),
          inputProvenance: turn.followupRun.run.inputProvenance,
        },
        provider: params.cliExecutionProvider,
        sessionTarget,
        expectedLifecycleRevision,
        readMode: "read-only",
        getSessionEntry: () => turn.getActiveSessionEntry(),
        classifyResult: params.classifyResult,
        onCompactionAccounting: params.onCompactionAccounting,
      },
      async ({
        sessionEntry: initialSessionEntry,
        publishContext,
        cliSessionBinding,
        assertSettlementCurrent,
        settleResult,
        persistStoppedFirstSession,
      }) => {
        let sessionEntry = initialSessionEntry;
        const clearCliBinding = () =>
          clearCliSessionInStore({
            agentId: turn.followupRun.run.agentId,
            provider: params.cliExecutionProvider,
            expectedCliSessionId: cliSessionBinding?.sessionId,
            expectedSessionId: sessionEntry?.sessionId,
            assertCommitAllowed: assertSettlementCurrent,
            sessionKey: turn.sessionKey,
            sessionStore: turn.activeSessionStore,
            storePath: turn.storePath,
            activeSessionEntry: sessionEntry,
          });
        const sessionPinned =
          params.candidateRun.authProfileId?.trim() === sessionEntry?.authProfileOverride?.trim() &&
          resolveCollapsedSessionAuthPinSource(sessionEntry) === "user";
        const authProfileId = allowCliAuthProfileForwarding
          ? await resolveCliExecutionAuthProfileId({
              signal: params.runAbortSignal,
              assertRefreshAdmission: assertSettlementCurrent,
              modelId: params.model,
              cliExecutionProvider: params.cliExecutionProvider,
              authProfileProvider: params.provider,
              config: params.runtimeConfig,
              agentDir: params.candidateRun.agentDir,
              savedSubscription: resolveCronSavedSubscription(
                params.candidateRun.scheduledAutomation?.job,
                params.provider,
                params,
              ),
              selected: sessionPinned
                ? params.candidateRun
                : resolveRunAuthProfile(params.candidateRun, params.provider, {
                    config: params.runtimeConfig,
                  }),
              sessionBinding: cliSessionBinding,
            })
          : resolveRunAuthProfile(params.candidateRun, params.cliExecutionProvider, {
              config: params.runtimeConfig,
            }).authProfileId;
        const diagnosticOwner = params.deferredLifecycle.handoffToCli();
        const forkCliSessionOnResume = cliSessionBinding?.forkNextResume === true;
        const forkRunParams =
          cliSessionBinding?.sessionId && sessionKey && turn.activeSessionStore && turn.storePath
            ? buildCliSessionForkRunParams(
                {
                  agentId: turn.followupRun.run.agentId,
                  provider: params.cliExecutionProvider,
                  expectedCliSessionId: cliSessionBinding.sessionId,
                  sessionKey,
                  sessionStore: turn.activeSessionStore,
                  storePath: turn.storePath,
                  assertCommitAllowed: assertSettlementCurrent,
                  abortSignal: params.runAbortSignal,
                },
                (entry) => {
                  sessionEntry = entry;
                },
              )
            : undefined;
        const mediaTaskIdsBefore = getGeneratedMediaTaskIdsForSessionKey(
          turn.sessionKey,
          turn.followupRun.run.agentId,
        );
        let droppedCliSessionReplacement = false;
        await params.prepareAgentRunStart();
        assertSettlementCurrent();
        const current = buildFallbackCandidateTurnParams(params);
        if (readRunExecutionGrant(params)?.permissionCeiling) {
          current.toolsAllow = narrowToolsAllowToSenderCeiling(current.toolsAllow);
        }
        const input = audio
          ? await withAudioUploadPrompt(current, audio, {
              userTurnTranscriptRecorder: params.userTurnTranscriptRecorder,
              config: params.runtimeConfig,
              modelSelectionLocked: params.candidateRun.modelSelectionLocked,
              agentId: params.candidateRun.agentId,
              agentDir: params.candidateRun.agentDir,
              workspaceDir: params.candidateRun.workspaceDir,
              messageProvider: hookMessageProvider,
              chatType: turn.sessionCtx.ChatType,
              sessionKey,
              provider: params.provider,
              modelId: params.model,
              signal: params.runAbortSignal,
              assertCurrent: assertSettlementCurrent,
            })
          : current;
        // CLI tooling reads the session entry and MCP also considers the exec override.
        // Keep both projections local to the admitted scheduled turn.
        const scheduledReadOnly =
          params.preparedRunAdmission?.executionGrant?.scheduledOwnerReadOnly;
        const candidateResult = await runCliAgentWithLifecycle({
          runId: params.runId,
          lifecycleGeneration: params.lifecycleGeneration,
          onExecutionTime: (startedAt) =>
            lifecycleBackstop.note({ stream: "lifecycle", data: { phase: "start", startedAt } }),
          onAgentRunStart: params.notifyAgentRunStart,
          onCliLaunch: turn.followupRun.run.internalEventExecution?.onCliLaunch,
          suppressAssistantBridge: turn.followupRun.run.silentExpected,
          onActivity: () => turn.replyOperation?.recordActivity(),
          onErrorBeforeLifecycle:
            params.cliExecutionProvider === "claude-cli" && cliSessionBinding?.sessionId
              ? async (error) => {
                  if (
                    !shouldClearFailedCliSessionBinding({
                      error,
                      binding: cliSessionBinding,
                      hasNewGeneratedMediaTask: hasNewGeneratedMediaTaskForSessionKey(
                        turn.sessionKey,
                        mediaTaskIdsBefore,
                        turn.followupRun.run.agentId,
                      ),
                    })
                  ) {
                    return;
                  }
                  await clearCliBinding();
                }
              : undefined,
          preserveProgressCallbackStartOrder: params.preserveProgressCallbackStartOrder,
          onAssistantText: (text) => params.presentation.presentPartialReply({ text }, "cli"),
          onCompletedReply: async (text, assistantMessageIndex) => {
            params.runAbortSignal?.throwIfAborted();
            assertSettlementCurrent();
            const reply = prepareCliReplyPayload(text, cliCurrentMessageId, assistantMessageIndex);
            await params.presentation.blockReplyHandler?.(reply, { completed: true });
          },
          onReasoningText: createCliReasoningStreamBridge(turn.opts?.onReasoningStream),
          onPlanUpdate: turn.opts?.onPlanUpdate,
          onReasoningProgress: (payload) => turn.opts?.onReasoningProgress?.(payload),
          onCompactionStart: async () => {
            await turn.opts?.onCompactionStart?.();
            await sendCompactionNotice("start");
          },
          onCompactionEnd: async (event) => {
            await turn.opts?.onCompactionEnd?.(event);
            await sendCompactionNotice(event?.completed === true ? "end" : "incomplete");
          },
          onToolEvent: async (payload) => {
            const summaryPromise = cliToolSummaryTracker.noteToolEvent(payload);
            if (payload.phase === "result") {
              await deliverCliCommandOutcome(payload, await summaryPromise);
              return;
            }
            const { name, phase, args, toolCallId } = payload;
            const deliverToolStart = () =>
              turn.opts?.onToolStart?.({
                ...(toolCallId ? { toolCallId } : {}),
                name,
                phase,
                args,
                detailMode: turn.toolProgressDetail,
              });
            if (!params.preserveProgressCallbackStartOrder) {
              await summaryPromise;
              await Promise.all([turn.typingSignals.signalToolStart(), deliverToolStart()]);
              return;
            }
            await Promise.all([
              summaryPromise,
              params.presentation.presentWithTyping(
                turn.typingSignals.signalToolStart(),
                async () => {
                  await deliverToolStart();
                },
              ),
            ]);
          },
          onItemEvent: turn.opts?.onItemEvent,
          onCommentaryText:
            bridgeCliPreambleProgress || bridgeCliDurableCommentary
              ? async (payload) => {
                  const deliveries: unknown[] = [];
                  const reply = prepareCliReplyPayload(payload.text, cliCurrentMessageId);
                  if (bridgeCliPreambleProgress) {
                    deliveries.push(
                      turn.opts?.onItemEvent?.({
                        itemId: payload.itemId,
                        kind: "preamble",
                        progressText: draftOwnsProgress ? reply.text : payload.text,
                        ...(bridgeCliDurableCommentary ? { suppressDurableProgress: true } : {}),
                      }),
                    );
                  }
                  if (draftOwnsProgress && reply.mediaUrls?.length) {
                    reply.text = undefined;
                    setReplyPayloadMetadata(reply, { sourceReplyFinal: false });
                    const deliverMedia =
                      params.presentation.blockReplyHandler ?? turn.opts?.onToolResult;
                    deliveries.push(deliverMedia?.(reply));
                  } else if (bridgeCliDurableCommentary) {
                    if (!turn.blockStreamingEnabled) {
                      reply.isCommentary = true;
                    }
                    deliveries.push(params.presentation.blockReplyHandler?.(reply));
                  }
                  await Promise.all(deliveries);
                }
              : undefined,
          onFastModeAutoProgress: (payload) => turn.opts?.onToolResult?.(payload),
          transformResult:
            turn.followupRun.currentInboundEventKind === "room_event"
              ? (resultLocal) =>
                  keepCliSessionBindingOnlyWhenReused({
                    result: resultLocal,
                    existingSessionId: cliSessionBinding?.sessionId,
                    onDroppedReplacement: () => {
                      droppedCliSessionReplacement = true;
                    },
                  })
              : undefined,
          runParams: {
            ...input,
            ...readSourceReplyDeliveryRuntime(params.turn.followupRun.run)?.projectSessionPrompt(
              {
                extraSystemPrompt: params.turn.followupRun.run.extraSystemPrompt,
                extraSystemPromptTurnContext:
                  params.turn.followupRun.run.extraSystemPromptTurnContext,
              },
              params.turn.followupRun.run.cliSessionBindingFacts?.sourceReplyDeliveryMode,
            ),
            ...buildReplyRunStateParams(turn.followupRun.run),
            ...(isMemoryScribeSelection(scribe) && { toolBindings: { knowledge_scribe: scribe } }),
            diagnosticOwner,
            publishContext,
            sessionId: turn.followupRun.run.sessionId,
            ...(turn.followupRun.strandedReplyRetry === true
              ? { promptOrigin: "host" as const }
              : {}),
            sessionKey,
            sessionTarget,
            sessionEntry: scheduledReadOnly
              ? {
                  ...(sessionEntry ?? { sessionId: turn.followupRun.run.sessionId, updatedAt: 0 }),
                  permissionMode: "read-only",
                }
              : sessionEntry,
            chatType:
              normalizeChatType(turn.followupRun.originatingChatType) ??
              normalizeChatType(turn.sessionCtx.ChatType) ??
              params.candidateRun.chatType,
            runtimePolicySessionKey:
              turn.followupRun.run.runtimePolicySessionKey ?? turn.runtimePolicySessionKey,
            agentId: turn.followupRun.run.agentId,
            jobId: turn.followupRun.run.scheduledAutomation?.job.id,
            assertCurrent: turn.followupRun.run.scheduledAutomation?.assertCurrent,
            onExecutionStarted: turn.followupRun.run.scheduledAutomation
              ? () => params.notifyScheduledExecutionStarted(lifecycleBackstop, () => sessionKey)
              : undefined,
            beforePrompt:
              scheduledNoticePrompt(params.runId) ??
              (async () => {
                params.runAbortSignal?.throwIfAborted();
                assertSettlementCurrent();
                turn.followupRun.run.internalEventExecution?.onStarted(params.runId);
              }),
            execCompletion: turn.followupRun.run.internalEventExecution?.execCompletion,
            scheduledToolPolicy: resolveReplyScheduledToolPolicy(turn.followupRun.run),
            config: params.runtimeConfig,
            persistAssistantTranscript:
              turn.followupRun.currentInboundEventKind === "room_event" ||
              turn.followupRun.run.suppressTranscriptOnlyAssistantPersistence !== true,
            storePath: turn.storePath,
            ...buildCliMcpDelegationCapabilityBinding(
              resolveDelegationCapability({
                fallbackActive: isFallbackAttempt(params),
                inputProvenance: turn.followupRun.run.inputProvenance,
                disableTools: turn.opts?.disableTools,
                toolsAllow: current.toolsAllow,
              }),
            ),
            modelProvider: params.provider,
            cyberAccessProgram: params.candidateRun.cyberAccessProgram,
            requesterModel: { provider: params.provider, model: params.model },
            modelHasVision,
            modelContextWindow: selectedModelEntry?.contextWindow,
            ...(nativeAliasEntry ? { nativeModelId: nativeAliasEntry.id } : {}),
            modelContextTokens: selectedModelEntry?.contextTokens,
            contextWindow: sessionEntry?.contextWindow,
            provider: params.cliExecutionProvider,
            execOverrides: scheduledReadOnly
              ? { ...turn.followupRun.run.execOverrides, mode: "deny" }
              : turn.followupRun.run.execOverrides,
            bashElevated: turn.followupRun.run.bashElevated,
            model: params.model,
            thinkLevel: params.candidateThinkLevel,
            fastMode: params.candidateFastMode.fastMode,
            fastModeAutoOnSeconds: params.candidateFastMode.fastModeAutoOnSeconds,
            timeoutMs: turn.followupRun.run.timeoutMs,
            runTimeoutOverrideMs: turn.followupRun.run.runTimeoutOverrideMs,
            runId: params.runId,
            extraSystemPromptStatic: turn.followupRun.run.extraSystemPromptStatic,
            cliSessionBindingFacts: turn.followupRun.run.cliSessionBindingFacts,
            cliSessionId: cliSessionBinding?.sessionId,
            cliSessionBinding,
            forkCliSessionOnResume,
            ...forkRunParams,
            ...(turn.followupRun.currentInboundEventKind === "room_event" ||
            shouldPreserveUserFacingSessionStateForInputProvenance(
              turn.followupRun.run.inputProvenance,
            )
              ? {}
              : {
                  persistStoppedFirstCliSession: (binding, options) =>
                    persistStoppedFirstSession({
                      binding,
                      replacesInvalidatedSessionId: options?.replacesInvalidatedSessionId,
                      expectedSession: sessionEntry,
                      sessionStore: turn.activeSessionStore,
                    }),
                }),
            authProfileId,
            mediaImageLayout: params.currentTurnImages.mediaImageLayout,
            messageChannel: turn.followupRun.originatingChannel,
            messageProvider: hookMessageProvider,
            currentChannelId:
              turn.followupRun.originatingTo ?? turn.sessionCtx.OriginatingTo ?? turn.sessionCtx.To,
            currentMessagingTarget: cliThreadingContext.currentMessagingTarget,
            senderId: turn.followupRun.run.senderId,
            senderName: turn.followupRun.run.senderName,
            senderUsername: turn.followupRun.run.senderUsername,
            senderE164: turn.followupRun.run.senderE164,
            groupId: turn.followupRun.run.groupId,
            groupChannel: turn.followupRun.run.groupChannel,
            groupSpace: turn.followupRun.run.groupSpace,
            spawnedBy: turn.followupRun.run.spawnedBy,
            chatId: turn.followupRun.originatingChatId,
            currentThreadTs: cliCurrentThreadId != null ? String(cliCurrentThreadId) : undefined,
            currentMessageId: cliCurrentMessageId,
            replyToMode: cliReplyToMode,
            currentInboundAudio: hasInboundAudio(turn.sessionCtx),
            agentAccountId: turn.followupRun.run.agentAccountId,
            skillLibraryAuthoring: params.candidateRun.skillLibraryAuthoring,
            toolAuthorityFingerprint,
            onBlockReply: onNativeBlockReply,
            onPartialReply: turn.opts?.onPartialReply,
            onToolResult:
              turn.opts?.onToolResult &&
              (async (payload) => {
                await turn.opts?.onToolResult?.(payload);
              }),
            omitPreToolText:
              !turn.blockStreamingEnabled &&
              !turn.opts?.onPartialReply &&
              !isInternalMessageChannel(hookMessageProvider),
            onExecutionPhase: params.signalExecutionPhaseForTyping,
          },
        });
        if (droppedCliSessionReplacement) {
          return await settleCliSessionResult(candidateResult, async () => {
            await clearCliBinding();
            params.classifyResult(candidateResult);
          });
        }
        return settleResult({
          result: candidateResult,
          expectedSession: sessionEntry,
          sessionStore: turn.activeSessionStore,
          preserveBinding: shouldPreserveUserFacingSessionStateForInputProvenance(
            turn.followupRun.run.inputProvenance,
          ),
        });
      },
    ),
  );
}
