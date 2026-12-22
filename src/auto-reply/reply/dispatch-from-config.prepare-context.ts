import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveAgentWorkspaceDir, resolveSessionAgentId } from "../../agents/agent-scope.js";
import { resolveReplyCompletion } from "../../agents/reply-completion.js";
import { throwAgentRunRestartAbortReason } from "../../agents/run-termination.js";
import { withPreparedSessionCapabilityRead } from "../../agents/subagents/spawn/subagent-session-store.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import {
  combineAgentRunTerminalOutcomes,
  recordAgentRunTerminalOutcome,
} from "../../channels/turn/agent-run-terminal-outcome.js";
import { prepareSessionPendingInputDedupeRecovery } from "../../config/sessions/session-accessor.pending-inputs.js";
import { logVerbose } from "../../globals.js";
import { toPluginConversationBinding } from "../../plugins/conversation-binding.js";
import { resolveSendPolicy } from "../../sessions/send-policy.js";
import {
  markChannelSourceEffectsCommitted,
  registerChannelSourceUncommittedClaimRelease,
} from "../../shared/channel-source-settlement.js";
import { createExactToolMatcher } from "../../shared/tool-grant.js";
import { sessionDeliveryChannel } from "../../utils/delivery-context.read.js";
import {
  isExplicitCommandTurnContext,
  resolveDetectedCommandTurnContext,
} from "../command-turn-detection.js";
import { isActiveRunSafeCommandTurn } from "../commands-registry.js";
import {
  registerReplyDispatcherSettledTask,
  waitForReplyDispatcherSettlement,
} from "../dispatch-dispatcher.js";
import type { ReplyPayload } from "../reply-payload.js";
import { capturePendingConversationTurnReply } from "./conversation-turn-capture.js";
import { resolveSessionStoreLookup } from "./dispatch-from-config.context.js";
import type { PluginBindingTranscriptOwner } from "./dispatch-from-config.events.js";
import { resolveVisibleRepliesPolicy } from "./dispatch-from-config.harness-defaults.js";
import type { PrepareDispatchDeliveryReadyState } from "./dispatch-from-config.prepare-delivery.js";
import type { DispatchFromConfigResult } from "./dispatch-from-config.types.js";
import { InboundDedupePendingError } from "./inbound-dedupe-error.js";
import { claimInboundDedupe } from "./inbound-dedupe.js";
import { emitMessageReceivedHooks as emitSharedMessageReceivedHooks } from "./message-received-hooks.js";
import { resolveOriginMessageProvider } from "./origin-routing.js";
import { recordReplyOperationAgentTurn } from "./reply-operation-run-state.js";
import { readReplySourceInput } from "./reply-source-binding.js";
import { readReplyInputLane } from "./reply-source-binding.types.js";
import { resolveInboundConversationToolPolicy } from "./reply-tool-authority-inbound.js";
import { resolveDispatchConversationBinding } from "./session-conversation-binding.js";
import {
  resolveReplyMessageToolAvailability,
  resolveStableMessageToolAvailability,
} from "./session-stable-reply-mode.js";
import {
  resolveSourceReplyExpectation,
  isUnauthorizedTextSlashCommand,
  resolveSourceReplyVisibilityPolicy,
} from "./source-reply-delivery-mode.js";
import type { SourceReplyDeliveryRuntimeOptions } from "./source-reply-delivery-runtime.js";
import {
  buildChannelSourceTurnId,
  readChannelSourceTurnId,
  setChannelSourceTurnId,
  shouldMintChannelSourceTurnId,
} from "./source-turn-id.js";
import {
  advanceUnpublishedSourceTurnRetryAttempt,
  readUnpublishedSourceTurnRetryAttempt,
} from "./source-turn-retry-store.js";
import {
  isReplyOperationStalledBeforeOutput,
  resolveStalledTurnErrorText,
  resolveStalledTurnNoticeText,
} from "./stalled-turn-recovery.js";

export async function prepareDispatchOperationContext(state: PrepareDispatchDeliveryReadyState) {
  const {
    acpDispatchSessionKey,
    buildMessageReceivedHookContext,
    cfg,
    ctx,
    dispatcher,
    hookRunner,
    isInternalWebchatTurn,
    markIdle,
    params,
    recordAgentDispatchCompleted,
    recordProcessed,
    replyRoute,
    sessionAgentId,
    sessionKey,
    sessionStoreEntry,
  } = state;
  const sendBindingNotice = async (
    payload: ReplyPayload,
    mode: "additive" | "terminal",
    transcriptOwner?: PluginBindingTranscriptOwner,
  ): Promise<boolean> => {
    if (sourceReplyPolicy.suppressAutomaticSourceDelivery) {
      return false;
    }
    return await state.deliverBindingPayload(payload, mode, transcriptOwner);
  };

  const pluginOwnedBindingRecord = state.allowInboundHandlers
    ? await resolveDispatchConversationBinding(cfg, ctx)
    : null;
  const pluginOwnedBinding = toPluginConversationBinding(pluginOwnedBindingRecord);
  const pluginBindingSessionKey = normalizeOptionalString(
    pluginOwnedBindingRecord?.targetSessionKey,
  );
  const pluginBindingTargetKind = pluginOwnedBindingRecord?.targetKind;
  const persistPluginBindingUserTurn = async (): Promise<
    PluginBindingTranscriptOwner | undefined
  > => {
    const recorder = params.replyOptions?.userTurnTranscriptRecorder;
    if (!recorder || !pluginBindingSessionKey) {
      return undefined;
    }
    const targetAgentId = resolveSessionAgentId({
      sessionKey: pluginBindingSessionKey,
      config: cfg,
      fallbackAgentId: ctx.AgentId,
    });
    const blockedOwner = (expectedSessionId?: string): PluginBindingTranscriptOwner => ({
      agentId: targetAgentId,
      sessionKey: pluginBindingSessionKey,
      ...(expectedSessionId ? { expectedSessionId } : {}),
      transcriptWriteBlocked: true,
    });
    if (recorder.hasPersisted()) {
      return blockedOwner();
    }
    const assertCurrent = () => state.getPreDispatchAbortSignal()?.throwIfAborted();
    let lastOwner: PluginBindingTranscriptOwner | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const targetSessionStoreEntry = await resolveSessionStoreLookup(
        {
          ...ctx,
          CommandTargetSessionKey: undefined,
          SessionKey: pluginBindingSessionKey,
        },
        cfg,
        assertCurrent,
      );
      assertCurrent();
      const targetSessionEntry = targetSessionStoreEntry.entry;
      if (!targetSessionEntry || targetSessionEntry.sessionId === lastOwner?.expectedSessionId) {
        break;
      }
      lastOwner = {
        agentId: targetAgentId,
        expectedSessionId: targetSessionEntry.sessionId,
        sessionKey: pluginBindingSessionKey,
      };
      const result = await recorder.persistApproved({
        target: {
          sessionId: targetSessionEntry.sessionId,
          sessionKey: pluginBindingSessionKey,
          sessionEntry: targetSessionEntry,
          ...(targetSessionStoreEntry.store ? { sessionStore: targetSessionStoreEntry.store } : {}),
          storePath: targetSessionStoreEntry.storePath,
          agentId: targetAgentId,
          cwd: resolveAgentWorkspaceDir(cfg, targetAgentId),
          config: cfg,
        },
        expectedSessionId: targetSessionEntry.sessionId,
        retryIfUnpersisted: true,
      });
      if (result) {
        return lastOwner;
      }
    }
    recorder.markBlocked();
    if (lastOwner) {
      logVerbose(`plugin-bound user-turn persistence skipped after the target session changed`);
    }
    return blockedOwner(lastOwner?.expectedSessionId);
  };

  const sendPolicy = resolveSendPolicy({
    cfg,
    entry: sessionStoreEntry.entry,
    sessionKey: sessionStoreEntry.sessionKey ?? sessionKey,
    channel:
      (state.shouldRouteToOriginating ? state.routeReplyChannel : undefined) ??
      sessionDeliveryChannel(sessionStoreEntry.entry) ??
      replyRoute.channel ??
      ctx.Surface ??
      ctx.Provider ??
      undefined,
    chatType: sessionStoreEntry.entry?.chatType,
  });
  const chatType = normalizeChatType(ctx.ChatType);
  state.replyOperationRunState.replyCompletion = resolveReplyCompletion(
    resolveSourceReplyExpectation({
      ctx,
      cfg,
      scheduledAutomation: params.replyOptions?.scheduledAutomation !== undefined,
    }),
    "empty",
  );
  const { configuredVisibleReplies, harnessDefaultVisibleReplies } =
    await resolveVisibleRepliesPolicy({
      cfg,
      chatType,
      ctx,
      entry: sessionStoreEntry.entry,
      sessionAgentId,
      sessionKey: acpDispatchSessionKey,
      sessionStore: sessionStoreEntry.store,
      turnModelOverride: params.replyOptions?.modelOverride,
    });
  const effectiveVisibleReplies = configuredVisibleReplies ?? harnessDefaultVisibleReplies;
  const prefersMessageToolDelivery =
    params.replyOptions?.sourceReplyDeliveryMode === "message_tool_only" ||
    (ctx.InboundEventKind === "room_event" && !isInternalWebchatTurn) ||
    (params.replyOptions?.sourceReplyDeliveryMode === undefined &&
      !isExplicitCommandTurnContext(ctx, cfg) &&
      (configuredVisibleReplies === "message_tool" ||
        (!isInternalWebchatTurn && effectiveVisibleReplies === "message_tool")));
  const groupPolicy = resolveInboundConversationToolPolicy({
    ctx,
    config: cfg,
    sessionKey: acpDispatchSessionKey,
  });
  const grant = params.replyOptions?.exactToolGrant;
  const messageToolAvailable =
    (!grant || createExactToolMatcher(grant)("message")) &&
    (await withPreparedSessionCapabilityRead(() =>
      resolveReplyMessageToolAvailability({
        cfg,
        sessionAgentId,
        sessionKey: acpDispatchSessionKey,
        groupPolicy,
        prefersMessageToolDelivery,
      }),
    ));
  const sessionStableMessageToolAvailable =
    effectiveVisibleReplies === "message_tool"
      ? await withPreparedSessionCapabilityRead(() =>
          resolveStableMessageToolAvailability({
            cfg,
            ctx,
            sessionEntry: sessionStoreEntry.entry,
            sessionAgentId,
            sessionKey: acpDispatchSessionKey,
          }),
        )
      : undefined;
  const sourceReplyPolicyParams = {
    cfg,
    ctx,
    scheduledAutomation: params.replyOptions?.scheduledAutomation !== undefined,
    strictMessageToolOnly: ctx.InboundEventKind === "room_event" && !isInternalWebchatTurn,
    sendPolicy,
    suppressAcpChildUserDelivery: state.suppressAcpChildUserDelivery,
    explicitSuppressTyping: params.replyOptions?.suppressTyping === true,
    shouldSuppressTyping: state.shouldSuppressTyping,
    messageToolAvailable,
    sessionStableMessageToolAvailable,
    requested: params.replyOptions?.sourceReplyDeliveryMode,
  } as const;
  let sourceReplyPolicy = resolveSourceReplyVisibilityPolicy({
    ...sourceReplyPolicyParams,
    defaultVisibleReplies: harnessDefaultVisibleReplies,
  });
  const alternateHarnessDefault =
    harnessDefaultVisibleReplies === "message_tool" ? "automatic" : "message_tool";
  const alternateSourceReplyDeliveryMode = resolveSourceReplyVisibilityPolicy({
    ...sourceReplyPolicyParams,
    defaultVisibleReplies: alternateHarnessDefault,
  }).sourceReplyDeliveryMode;
  const sourceReplyDeliveryModeOrigin =
    alternateSourceReplyDeliveryMode === sourceReplyPolicy.sourceReplyDeliveryMode
      ? "stable_policy"
      : "runtime_default";
  const sourceReplyDeliveryRuntimeOptions: SourceReplyDeliveryRuntimeOptions = {
    sourceReplyDeliveryModeOrigin,
    onSourceReplyDeliveryModeResolved: (mode) => {
      const stableMode = sourceReplyPolicy.sessionStableSourceReplyDeliveryMode;
      sourceReplyPolicy = resolveSourceReplyVisibilityPolicy({
        ...sourceReplyPolicyParams,
        requested: mode,
      });
      sourceReplyPolicy.sessionStableSourceReplyDeliveryMode = stableMode;
      Object.assign(state, sourceReplyPolicy, { sourceReplyPolicy });
    },
  };
  Object.assign(sourceReplyPolicy, sourceReplyDeliveryRuntimeOptions);
  const reasoningPayloadsEnabled = params.replyOptions?.reasoningPayloadsEnabled === true;
  const commentaryPayloadsEnabled = params.replyOptions?.commentaryPayloadsEnabled === true;
  const attachSourceReplyDeliveryMode = (
    result: DispatchFromConfigResult,
  ): DispatchFromConfigResult =>
    sourceReplyPolicy.sourceReplyDeliveryMode === "message_tool_only" ||
    sourceReplyPolicy.sendPolicyDenied
      ? {
          ...result,
          ...(sourceReplyPolicy.sourceReplyDeliveryMode === "message_tool_only"
            ? { sourceReplyDeliveryMode: sourceReplyPolicy.sourceReplyDeliveryMode }
            : {}),
          ...(sourceReplyPolicy.sendPolicyDenied ? { sendPolicyDenied: true } : {}),
        }
      : result;
  const baseDispatchResult = (queuedFinal = false) => ({
    queuedFinal,
    counts: dispatcher.getQueuedCounts(),
  });
  const explicitCommandTurnCtx = isExplicitCommandTurnContext(ctx, cfg);
  const activeRunSafeCommandTurn =
    explicitCommandTurnCtx &&
    isActiveRunSafeCommandTurn({
      commandTurn: resolveDetectedCommandTurnContext(ctx, cfg),
      cfg,
      provider: ctx.Provider ?? ctx.Surface,
    });
  const unauthorizedTextSlashSourceReplyCtx =
    (chatType === "group" || chatType === "channel") && isUnauthorizedTextSlashCommand(ctx);
  const shouldDeliverPluginBindingReply =
    !sourceReplyPolicy.suppressAutomaticSourceDelivery ||
    explicitCommandTurnCtx ||
    (ctx.InboundEventKind !== "room_event" && !unauthorizedTextSlashSourceReplyCtx);
  const skipDuplicate = () => {
    recordProcessed("skipped", { reason: "duplicate" });
    return {
      status: "complete" as const,
      result: attachSourceReplyDeliveryMode(baseDispatchResult()),
    };
  };

  const baseSourceTurnId =
    readChannelSourceTurnId(ctx) ??
    (shouldMintChannelSourceTurnId(ctx.Provider ?? ctx.Surface)
      ? buildChannelSourceTurnId({
          provider: resolveOriginMessageProvider({
            originatingChannel: replyRoute.channel,
            provider: ctx.Provider ?? ctx.Surface,
          }),
          accountId: replyRoute.accountId,
          conversationId: replyRoute.to,
          messageId:
            normalizeOptionalString(ctx.MessageSidFull) ?? normalizeOptionalString(ctx.MessageSid),
        })
      : undefined);
  const sourceTurnRetryAttempt = baseSourceTurnId
    ? await readUnpublishedSourceTurnRetryAttempt(baseSourceTurnId)
    : 0;
  const durableSourceTurnId =
    baseSourceTurnId && sourceTurnRetryAttempt > 0
      ? `${baseSourceTurnId}:retry:${sourceTurnRetryAttempt}`
      : baseSourceTurnId;
  setChannelSourceTurnId(ctx, durableSourceTurnId);
  const sourceRunId = normalizeOptionalString(ctx.MessageSid);
  const recorder = params.replyOptions?.userTurnTranscriptRecorder;
  let reclaimPendingInput: (() => boolean) | undefined;
  if (
    recorder?.getPendingInputMessage?.() &&
    !recorder.hasPersisted() &&
    sourceRunId &&
    sessionStoreEntry.sessionKey &&
    sessionStoreEntry.entry?.sessionId
  ) {
    const recoveryScope = {
      agentId: sessionStoreEntry.agentId ?? sessionAgentId,
      storePath: sessionStoreEntry.storePath,
      sessionKey: sessionStoreEntry.sessionKey,
      sessionId: sessionStoreEntry.entry.sessionId,
    };
    reclaimPendingInput = await prepareSessionPendingInputDedupeRecovery(
      recoveryScope,
      sourceRunId,
    );
  }
  const sourceSignal = readReplySourceInput(params.replyOptions)?.sourceAdapter?.signal;
  const claimInput = () => {
    const reclaim = reclaimPendingInput;
    return claimInboundDedupe(ctx, {
      reclaimPendingInput: reclaim ? () => !recorder!.hasPersisted() && reclaim() : undefined,
    });
  };
  const inboundDedupeClaim =
    reclaimPendingInput && recorder?.withPendingInputCurrent
      ? await recorder.withPendingInputCurrent(claimInput)
      : claimInput();
  const lifecycle = params.replyOptions?.turnAdoptionLifecycle;
  if (inboundDedupeClaim.status === "inflight" && lifecycle?.admission === "exclusive") {
    throw new InboundDedupePendingError();
  }
  if (inboundDedupeClaim.status === "duplicate" || inboundDedupeClaim.status === "inflight") {
    return skipDuplicate();
  }
  const hasObservedReplyDelivery = () =>
    state.getDispatchReplyOperation()?.sourceReplyDelivered ||
    state.getObservedReplyDelivery() ||
    state.turnLedger.hasObservedDelivery();
  // Core keeps its claim while a queued reply settles, then releases it if the
  // turn aborts before any reply or execution effect commits.
  const hasCommittedEffects = () =>
    state.inboundDedupeEffectsStarted ||
    explicitCommandTurnCtx ||
    Boolean(state.turnAdoptionState?.adopted) ||
    hasObservedReplyDelivery();
  const canReplayQuestion = (delivered: boolean) =>
    ctx.InboundEventKind === "user_request" &&
    !explicitCommandTurnCtx &&
    !delivered &&
    state.turnLedger.canAttemptFallback();
  const commitInboundDedupeIfClaimed = () => {
    const admission = state.replyOperationRunState.admission;
    if (
      lifecycle?.admission === "exclusive" &&
      admission?.status === "accepted" &&
      admission.mode === "followup" &&
      !state.turnAdoptionState?.adopted &&
      !state.inboundDedupeReplayUnsafe
    ) {
      return;
    }
    if (inboundDedupeClaim.status === "claimed") {
      if (hasCommittedEffects()) {
        markChannelSourceEffectsCommitted();
      } else {
        let retryAdvanced = false;
        const releaseIfStillUncommitted = async () => {
          if (hasCommittedEffects()) {
            return;
          }
          inboundDedupeClaim.release();
          if (baseSourceTurnId && !retryAdvanced) {
            retryAdvanced = true;
            await advanceUnpublishedSourceTurnRetryAttempt(
              baseSourceTurnId,
              sourceTurnRetryAttempt,
            );
          }
        };
        registerChannelSourceUncommittedClaimRelease(() => {
          void releaseIfStillUncommitted();
        });
        if (sourceSignal && ctx.InboundEventKind === "user_request") {
          registerReplyDispatcherSettledTask(dispatcher, async () => {
            if (sourceSignal.aborted) {
              await releaseIfStillUncommitted();
            }
          });
        }
      }
    }
    inboundDedupeClaim.commit?.();
  };
  const releaseInboundDedupeIfClaimed = () => inboundDedupeClaim.release?.();
  if (lifecycle && inboundDedupeClaim.status === "claimed") {
    const lane = readReplyInputLane(lifecycle);
    if (lane) {
      lane.releaseDedupe = inboundDedupeClaim.release;
    }
    const onAdopted = lifecycle.onAdopted;
    lifecycle.onAdopted = async () => {
      await onAdopted();
      markChannelSourceEffectsCommitted();
      inboundDedupeClaim.commit();
    };
    const onSettled = lifecycle.onSettled;
    lifecycle.onSettled = () => {
      markChannelSourceEffectsCommitted();
      inboundDedupeClaim.commit();
      return onSettled?.();
    };
    const onAbandoned = lifecycle.onAbandoned;
    lifecycle.onAbandoned = () => {
      if (!state.inboundDedupeReplayUnsafe && !state.turnAdoptionState?.adopted) {
        inboundDedupeClaim.release();
      }
      return onAbandoned?.();
    };
  }
  const finishReplyOperationBusyDispatch = (opts?: {
    dedupeDisposition?: "commit" | "release";
    recordAgentDispatchCompleted?: boolean;
    sessionMetadataChanges?: DispatchFromConfigResult["sessionMetadataChanges"];
  }): DispatchFromConfigResult => {
    void state.releasePreDispatchLifecycleAdmission(() =>
      waitForReplyDispatcherSettlement(dispatcher),
    );
    if (opts?.recordAgentDispatchCompleted) {
      recordAgentDispatchCompleted("completed", { reason: "reply-operation-active" });
    }
    recordProcessed("skipped", { reason: "reply-operation-active" });
    markIdle("message_completed");
    if (opts?.dedupeDisposition === "release") {
      releaseInboundDedupeIfClaimed();
    } else {
      commitInboundDedupeIfClaimed();
    }
    return attachSourceReplyDeliveryMode({
      ...baseDispatchResult(),
      ...(opts?.sessionMetadataChanges
        ? { sessionMetadataChanges: opts.sessionMetadataChanges }
        : {}),
    });
  };
  const finishReplyOperationAbortedDispatch = (): DispatchFromConfigResult => {
    const operation = state.getDispatchReplyOperation();
    recordReplyOperationAgentTurn([state.replyOperationRunState], operation);
    const queuedFinal =
      isReplyOperationStalledBeforeOutput(operation) &&
      state.replyOperationRunState.continueStalledTurn?.() !== true
        ? dispatcher.sendFinalReply({
            text: resolveStalledTurnNoticeText(operation),
            isError: true,
          })
        : false;
    const observedReplyDelivery = hasObservedReplyDelivery();
    const canRetry = state.turnAdoptionState
      ? !state.turnAdoptionState.adopted
      : sourceSignal?.aborted && !queuedFinal && canReplayQuestion(observedReplyDelivery);
    if (canRetry && !hasCommittedEffects()) {
      releaseInboundDedupeIfClaimed();
    } else {
      commitInboundDedupeIfClaimed();
    }
    recordProcessed("skipped", { reason: "reply_operation_aborted" });
    markIdle("message_completed");
    state.completeDispatchReplyOperation();
    throwAgentRunRestartAbortReason(state.getDispatchAbortSignal()?.reason);
    const result = attachSourceReplyDeliveryMode({
      ...baseDispatchResult(queuedFinal),
      ...(observedReplyDelivery ? { observedReplyDelivery: true } : {}),
    });
    const agentRunOutcome = state.getAgentRunTerminalOutcome();
    if (agentRunOutcome) {
      recordAgentRunTerminalOutcome(
        result,
        combineAgentRunTerminalOutcomes(
          agentRunOutcome,
          operation?.result?.kind === "failed" ? "failed" : "aborted",
        ),
        resolveStalledTurnErrorText(operation),
      );
    }
    return result;
  };

  const bindingState: {
    pluginFallbackReason?:
      | "plugin-bound-fallback-missing-plugin"
      | "plugin-bound-fallback-no-handler";
  } = {};
  const emitMessageReceivedHooks = () => {
    if (!state.allowInboundHandlers) {
      return;
    }
    emitSharedMessageReceivedHooks({
      ctx,
      hookRunner,
      sessionKey,
      timestamp: state.timestamp,
      buildContext: buildMessageReceivedHookContext,
    });
  };
  state.markProcessing();
  if (state.allowInboundHandlers && (await capturePendingConversationTurnReply({ cfg, ctx }))) {
    emitMessageReceivedHooks();
    commitInboundDedupeIfClaimed();
    recordProcessed("completed", { reason: "conversation-turn-reply" });
    markIdle("message_completed");
    return {
      status: "complete" as const,
      result: attachSourceReplyDeliveryMode({
        ...baseDispatchResult(),
        observedReplyDelivery: true,
      }),
    };
  }
  const nextState = Object.assign(state, {
    sendBindingNotice,
    pluginOwnedBinding,
    pluginBindingSessionKey,
    pluginBindingTargetKind,
    persistPluginBindingUserTurn,
    sendPolicy,
    chatType,
    sourceReplyPolicy,
    sourceReplyDeliveryRuntimeOptions,
    ...sourceReplyPolicy,
    reasoningPayloadsEnabled,
    commentaryPayloadsEnabled,
    attachSourceReplyDeliveryMode,
    explicitCommandTurnCtx,
    activeRunSafeCommandTurn,
    shouldDeliverPluginBindingReply,
    inboundDedupeClaim,
    commitInboundDedupeIfClaimed,
    finishReplyOperationBusyDispatch,
    finishReplyOperationAbortedDispatch,
    emitMessageReceivedHooks,
    bindingState,
  });
  return { status: "ready" as const, state: nextState };
}

type PrepareDispatchOperationContextResult = Awaited<
  ReturnType<typeof prepareDispatchOperationContext>
>;
export type PrepareDispatchOperationContextReadyState = Extract<
  PrepareDispatchOperationContextResult,
  { status: "ready" }
>["state"];
