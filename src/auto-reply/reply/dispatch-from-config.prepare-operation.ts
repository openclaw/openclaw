import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveAgentIdentity } from "../../agents/identity.js";
import { resolveSessionModelRef } from "../../agents/session-model-ref.js";
import { readConversationBindingRouteFacts } from "../../channels/conversation-binding-route-facts.js";
import { scopeCommandTranscriptId } from "../../config/sessions/command-transcript.js";
import { resolveSessionWorkStartError } from "../../config/sessions/lifecycle.js";
import { CHANNEL_LINK_CODE_MESSAGE } from "../../gateway/channel-link-codes.js";
import { logVerbose } from "../../globals.js";
import { getSessionBindingService } from "../../infra/outbound/session-binding-service.js";
import {
  buildPluginBindingDeclinedText,
  buildPluginBindingErrorText,
  buildPluginBindingUnavailableText,
  hasShownPluginBindingFallbackNotice,
  markPluginBindingFallbackNoticeShown,
} from "../../plugins/conversation-binding.js";
import { withClaimingHookAdmission } from "../../plugins/hook-claim-admission.js";
import { getGlobalPluginRegistry } from "../../plugins/hook-runner-global.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../../plugins/runtime/gateway-request-scope.js";
import { waitForReplyBarrierSettlement } from "../../sessions/session-controller.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { resolveCommandAuthorizationAsync } from "../command-auth.js";
import { isNativeCommandTurn } from "../command-turn-context.js";
import { waitForReplyDispatcherSettlement } from "../dispatch-dispatcher.js";
import {
  markCommandReplyForDelivery,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../reply-payload.js";
import {
  DispatchReplyOperationAbortedError,
  runWithDispatchAbortSignal,
} from "./dispatch-from-config.abort.js";
import { shouldBypassPluginOwnedBindingForCommand } from "./dispatch-from-config.plugin-binding.js";
import type { PrepareDispatchOperationContextReadyState } from "./dispatch-from-config.prepare-context.js";
import {
  loadAbortRuntime,
  loadChannelLinkCodeRuntime,
  loadFastApproveRuntime,
} from "./dispatch-from-config.runtime-loaders.js";
import {
  mirrorDeliveredReplyToTranscript,
  sendReplyWithTranscriptMirror,
} from "./dispatch-from-config.transcript.js";
import { restoreArchivedDispatchSession } from "./dispatch-session-archive.js";
import { DispatchSessionRefreshRequiredError } from "./dispatch-session-refresh-error.js";
import { readReplySourceInput } from "./reply-source-binding.js";
import { resolveModelResponsePrefixContext } from "./response-prefix-template.js";
import { assertPreparedConversationBindingRouteCurrent } from "./session-conversation-binding.js";

export async function prepareDispatchOperation(state: PrepareDispatchOperationContextReadyState) {
  const {
    attachSourceReplyDeliveryMode,
    cfg,
    chatType,
    commitInboundDedupeIfClaimed,
    completeDispatchReplyOperation,
    ctx,
    deliverySuppressionReason,
    dispatcher,
    emitMessageReceivedHooks,
    finishReplyOperationAbortedDispatch,
    hookRunner,
    isPreDispatchOperationAborted,
    markIdle,
    params,
    persistPluginBindingUserTurn,
    pluginOwnedBinding,
    recordProcessed,
    sendBindingNotice,
    sessionAgentId,
    sessionKey,
    sessionStoreEntry,
    suppressDelivery,
    turnLedger,
  } = state;
  const input = readReplySourceInput(params.replyOptions);
  const assertRequestCurrent = () => {
    params.replyOptions?.assertChannelAuthority?.();
    input?.sourceAdapter?.authority?.assertCurrent?.();
    params.replyOptions?.internalEventExecution?.assertCurrent?.();
    if (isPreDispatchOperationAborted() || input?.retirementRequested) {
      throw new DispatchReplyOperationAbortedError();
    }
  };
  const archivedSource = state.operationSessionStoreEntry.entry;
  const sourceSessionKey = state.dispatchOperationSessionKey;
  // Native controls do not claim a reply turn, but must restore their source before side effects.
  if (
    isNativeCommandTurn(ctx.CommandTurn) &&
    archivedSource?.archivedAt !== undefined &&
    sourceSessionKey
  ) {
    assertRequestCurrent();
    const entry = await restoreArchivedDispatchSession({
      assertCurrent: assertRequestCurrent,
      ctx,
      entry: archivedSource,
      hasPluginOwnedBinding: Boolean(pluginOwnedBinding),
      placementContext: params.sessionWorkerPlacementContext,
      sessionKey: sourceSessionKey,
      storePath: state.operationSessionStoreEntry.storePath,
    });
    assertRequestCurrent();
    const error = resolveSessionWorkStartError(sourceSessionKey, entry, {
      expectedSessionId: archivedSource.sessionId,
    });
    if (error) {
      const payload: ReplyPayload = { text: error, isError: true };
      markCommandReplyForDelivery(payload);
      const queuedFinal = !state.sendPolicyDenied && dispatcher.sendFinalReply(payload);
      recordProcessed("skipped", { reason: "session-directive-rejected" });
      markIdle("message_completed");
      commitInboundDedupeIfClaimed();
      return {
        status: "complete" as const,
        result: attachSourceReplyDeliveryMode({
          queuedFinal,
          counts: dispatcher.getQueuedCounts(),
          ...(state.sendPolicyDenied ? { deliberateSilentTerminalReply: true as const } : {}),
        }),
      };
    }
    state.operationSessionStoreEntry.entry = entry;
  }
  const abortRuntime = params.fastAbortResolver ? null : await loadAbortRuntime();
  const fastAbortResolver = params.fastAbortResolver ?? abortRuntime?.tryFastAbortFromMessage;
  const formatAbortReplyTextResolver =
    params.formatAbortReplyTextResolver ?? abortRuntime?.formatAbortReplyText;
  if (!fastAbortResolver || !formatAbortReplyTextResolver) {
    throw new Error("abort runtime unavailable");
  }
  const finishFastCommand = async (fast: {
    payload?: ReplyPayload;
    reason: "fast_abort" | "before_dispatch_handled";
    logKind: "fast_abort" | "fast_approve" | "channel_link";
  }) => {
    if (pluginOwnedBinding) {
      await getSessionBindingService().touchAsync(
        pluginOwnedBinding.bindingId,
        undefined,
        pluginOwnedBinding,
      );
    }
    emitMessageReceivedHooks();
    let queuedFinal = false;
    let routedFinalCount = 0;
    // A link-code reply is the only answer its sender gets, so only a send-policy denial withholds it.
    const deliver = fast.logKind === "channel_link" ? !state.sendPolicyDenied : !suppressDelivery;
    if (deliver && fast.payload) {
      const contextFreeCommand = fast.logKind !== "fast_abort";
      if (contextFreeCommand) {
        setReplyPayloadMetadata(fast.payload, { commandReply: true, contextFreeCommand: true });
      }
      const selectedModel = resolveSessionModelRef(cfg, sessionStoreEntry.entry, sessionAgentId);
      const modelSelection = selectedModel && {
        ...selectedModel,
        thinkLevel: sessionStoreEntry.entry?.thinkingLevel,
      };
      const responsePrefixContext = {
        identityName: normalizeOptionalString(resolveAgentIdentity(cfg, sessionAgentId)?.name),
        // A model-less session has no model facts for the prefix.
        ...(modelSelection &&
          resolveModelResponsePrefixContext({
            ...modelSelection,
            thinkLevel: modelSelection.thinkLevel ?? "off",
          })),
      };
      const commandId = scopeCommandTranscriptId(
        normalizeOptionalString(state.messageIdForHook),
        state.hookState.inboundClaimContext,
      );
      const metadata =
        sessionKey && commandId
          ? {
              sessionKey,
              agentId: sessionAgentId,
              expectedSessionId: sessionStoreEntry.entry?.sessionId,
              commandText: ctx.commandText,
              commandId,
              ...(contextFreeCommand ? { contextFreeCommand: true as const } : {}),
              text: fast.payload.text,
              preferText: true,
              idempotencyKey: `${fast.logKind}:${commandId}`,
            }
          : undefined;
      // Routed delivery owns its destination-scoped prefix. Direct dispatchers already own
      // their prefix, so seed that live context only when no cross-channel route is used.
      const result = await state.routeReplyToOriginating(fast.payload, {
        responsePrefixContext,
        ...(metadata ? { mirror: false } : {}),
      });
      if (result) {
        queuedFinal = result.ok;
        if (state.isRoutedReplyDelivered(result)) {
          routedFinalCount += 1;
          await mirrorDeliveredReplyToTranscript({ metadata, cfg });
        }
        if (!result.ok) {
          logVerbose(
            `dispatch-from-config: route-reply (${fast.logKind}) failed: ${result.error ?? "unknown error"}`,
          );
        }
      } else {
        state.markInboundDedupeReplayUnsafe();
        if (modelSelection) {
          params.replyOptions?.onModelSelected?.(modelSelection);
        }
        const sent = sendReplyWithTranscriptMirror({
          dispatcher,
          cfg,
          metadata,
          payload: fast.payload,
          send: (payload) => turnLedger.sendQueued("final", payload),
        });
        queuedFinal = sent.queued;
      }
    } else if (!deliver) {
      logVerbose(
        `dispatch-from-config: ${fast.logKind} reply suppressed by ${deliverySuppressionReason} (session=${sessionKey ?? "unknown"})`,
      );
    }
    const counts = dispatcher.getQueuedCounts();
    counts.final += routedFinalCount;
    recordProcessed("completed", { reason: fast.reason });
    markIdle("message_completed");
    commitInboundDedupeIfClaimed();
    completeDispatchReplyOperation();
    return {
      status: "complete" as const,
      result: attachSourceReplyDeliveryMode({ queuedFinal, counts, commandReply: true }),
    };
  };
  // Stop retains its own source until its exchange is recorded, so later input persists after it.
  const stopReplySettled = createDeferredCore<unknown>();
  const fastAbort = await fastAbortResolver({
    ctx,
    cfg,
    isCommandTargetCurrent: params.replyOptions?.isCommandTargetCurrent,
    onAbortRequest: () => state.trackDispatchLifecycleWork(stopReplySettled.promise, "delivery"),
    ownInput: input,
  }).catch((error: unknown) => {
    stopReplySettled.resolve(undefined);
    throw error;
  });
  if (fastAbort.handled) {
    if (fastAbort.aborted || (fastAbort.stoppedSubagents ?? 0) > 0) {
      state.markInboundDedupeReplayUnsafe();
    }
    return await finishFastCommand({
      payload: {
        text: formatAbortReplyTextResolver(fastAbort),
      },
      reason: "fast_abort",
      logKind: "fast_abort",
    }).finally(() => {
      stopReplySettled.resolve(
        waitForReplyBarrierSettlement(
          waitForReplyDispatcherSettlement(dispatcher),
          dispatcher.resolveFollowupAdmissionBarrierTimeoutPolicy?.(),
        ),
      );
    });
  }
  stopReplySettled.resolve(undefined);
  if (/^\s*\/approve(?:@[^\s]+)?(?:\s|$)/i.test(ctx.commandText)) {
    const fastApprove = await (
      await loadFastApproveRuntime()
    ).tryFastApproveFromMessage({
      ctx,
      cfg,
      agentId: sessionAgentId,
      sessionKey,
    });
    if (fastApprove.handled) {
      return await finishFastCommand({
        ...(fastApprove.reply ? { payload: fastApprove.reply } : {}),
        reason: "before_dispatch_handled",
        logKind: "fast_approve",
      });
    }
  }
  if (CHANNEL_LINK_CODE_MESSAGE.test(ctx.commandText)) {
    const linkCode = await (await loadChannelLinkCodeRuntime()).tryRedeemChannelLinkCode(ctx);
    if (linkCode.handled) {
      return await finishFastCommand({
        payload: linkCode.reply,
        reason: "before_dispatch_handled",
        logKind: "channel_link",
      });
    }
  }
  // Resolve the binding before claiming the turn for plugin handlers or message
  // hooks. Fast abort, fast approval, and inbound dedupe remain ahead of this gate.
  const assertCurrentBindingRoute = async () => {
    if (ctx.InternalTurnSource === undefined && readConversationBindingRouteFacts(ctx)) {
      await assertPreparedConversationBindingRouteCurrent(ctx);
      if (isPreDispatchOperationAborted()) {
        throw new DispatchReplyOperationAbortedError();
      }
    }
  };
  await assertCurrentBindingRoute();
  const bound = pluginOwnedBinding && { ...pluginOwnedBinding };
  const prepareCurrentPluginBinding = async () => {
    if (!bound) {
      throw new Error("No configured plugin intake");
    }
    const currentBinding = await getSessionBindingService().resolveByConversationAsync(bound);
    if (
      currentBinding?.status !== "active" ||
      currentBinding.bindingId !== bound.bindingId ||
      currentBinding.boundAt !== bound.boundAt ||
      currentBinding.targetSessionKey !== state.pluginBindingSessionKey ||
      currentBinding.targetKind !== state.pluginBindingTargetKind ||
      currentBinding.metadata?.pluginBindingOwner !== "plugin" ||
      currentBinding.metadata?.pluginId !== bound.pluginId ||
      currentBinding.metadata?.pluginRoot !== bound.pluginRoot
    ) {
      throw new DispatchSessionRefreshRequiredError(
        new Error("conversation binding changed while recording activity"),
      );
    }
  };
  if (pluginOwnedBinding) {
    // Keep the reserved source in preparation while a changed binding can still
    // retry. A turn claim would terminalize that source when this attempt exits.
    await runWithDispatchAbortSignal(
      state.getPreDispatchAbortSignal(),
      async () => {
        assertRequestCurrent();
        await getSessionBindingService().touchAsync(
          pluginOwnedBinding.bindingId,
          undefined,
          pluginOwnedBinding,
        );
        await prepareCurrentPluginBinding();
      },
      state.trackDispatchLifecycleWork,
    );
  }
  const preDispatchAcquisition = await state.traceReplyPhase("reply.admit_pre_dispatch", () =>
    state.ensureDispatchReplyOperation("pre_dispatch", Boolean(pluginOwnedBinding)),
  );
  if (preDispatchAcquisition.status === "aborted") {
    return { status: "complete" as const, result: finishReplyOperationAbortedDispatch() };
  }
  if (preDispatchAcquisition.status === "busy") {
    return {
      status: "complete" as const,
      result: state.finishReplyOperationBusyDispatch({ dedupeDisposition: "release" }),
    };
  }

  const finishPluginBindingDispatch = async (outcome: "handled" | "declined" | "error") => {
    const settlement = await turnLedger.settleQueued(state.getPreDispatchAbortSignal());
    if (settlement === "aborted" || isPreDispatchOperationAborted()) {
      return { status: "complete" as const, result: finishReplyOperationAbortedDispatch() };
    }
    markIdle(outcome === "handled" ? "plugin_binding_dispatch" : `plugin_binding_${outcome}`);
    recordProcessed("completed", { reason: `plugin-bound-${outcome}` });
    commitInboundDedupeIfClaimed();
    completeDispatchReplyOperation();
    return {
      status: "complete" as const,
      // Routed replies bypass dispatcher counters. Only settled visible delivery
      // suppresses the no-reply warning; failed or hook-suppressed sends do not.
      result: attachSourceReplyDeliveryMode({
        queuedFinal: false,
        counts: dispatcher.getQueuedCounts(),
        ...(turnLedger.hasObservedDelivery() ? { observedReplyDelivery: true } : {}),
      }),
    };
  };

  if (pluginOwnedBinding) {
    if (isPreDispatchOperationAborted()) {
      return { status: "complete" as const, result: finishReplyOperationAbortedDispatch() };
    }
    params.replyOptions ??= {};
    const bypassPluginBinding = shouldBypassPluginOwnedBindingForCommand(
      ctx,
      cfg,
      params.replyOptions,
    );
    if (
      !bypassPluginBinding &&
      (state.sendPolicyDenied || (suppressDelivery && !state.suppressAutomaticSourceDelivery))
    ) {
      // Plugin-bound inbound handlers typically emit outbound replies we
      // cannot rewind. When automatic delivery is explicitly denied, skip the
      // plugin claim and fall through to normal suppressed agent processing.
      // message_tool_only is the normal visible-reply mode for group chats and
      // must still let the bound plugin own the turn unless sendPolicy denied it.
      logVerbose(
        `plugin-bound inbound skipped under ${deliverySuppressionReason} (plugin=${pluginOwnedBinding.pluginId} session=${sessionKey ?? "unknown"}); falling through to suppressed agent processing`,
      );
    } else if (!bypassPluginBinding) {
      // Bound native runtimes need the current owner decision, not stale bind-time identity.
      // The resolver folds internal operator.admin authority into this owner decision.
      const bindingAuthorization = await resolveCommandAuthorizationAsync({
        ctx,
        cfg,
        commandAuthorized: ctx.CommandAuthorized,
      });
      const targetedClaimOutcome = hookRunner?.runInboundClaimForPluginOutcome
        ? await (async () => {
            await runWithDispatchAbortSignal(
              state.getPreDispatchAbortSignal(),
              state.prepareHookMediaMetadata,
              state.trackDispatchLifecycleWork,
            );
            if (isPreDispatchOperationAborted()) {
              throw new DispatchReplyOperationAbortedError();
            }
            const authorizedInboundClaimEvent = {
              ...state.hookState.inboundClaimEvent,
              senderIsOwner: bindingAuthorization.senderIsOwner,
            };
            const claim = state.runWithDispatchLifecycleAdmission(async () => {
              const source = sessionStoreEntry.sessionKey;
              const entry = sessionStoreEntry.entry;
              const senderId = state.hookState.inboundClaimContext.senderId;
              let roleInput =
                source &&
                source === state.pluginBindingSessionKey &&
                entry?.sessionId &&
                entry.archivedAt === undefined &&
                senderId &&
                !ctx.InternalTurnSource &&
                !ctx.InputProvenance &&
                ctx.InboundAccessAuthorized === true &&
                !params.replyOptions?.operatorAuthority
                  ? {
                      sessionKey: source,
                      sessionId: entry.sessionId,
                      lifecycleRevision: entry.lifecycleRevision,
                      senderId,
                      prepare: prepareCurrentPluginBinding,
                    }
                  : undefined;
              try {
                return await withPluginRuntimeGatewayRequestScope(
                  {
                    isWebchatConnect: () => false,
                    ...getPluginRuntimeGatewayRequestScope(),
                    captureRoleInput(pluginId, agentId, key) {
                      if (
                        pluginId !== bound?.pluginId ||
                        agentId !== sessionAgentId ||
                        key !== source
                      ) {
                        return undefined;
                      }
                      const accepted = roleInput;
                      roleInput = undefined;
                      return accepted;
                    },
                  },
                  () =>
                    hookRunner.runInboundClaimForPluginOutcome(
                      pluginOwnedBinding.pluginId,
                      authorizedInboundClaimEvent,
                      withClaimingHookAdmission(
                        {
                          ...state.hookState.inboundClaimContext,
                          pluginBinding: pluginOwnedBinding,
                        },
                        { prepare: assertCurrentBindingRoute },
                      ),
                    ),
                );
              } finally {
                roleInput = undefined;
              }
            });
            state.trackDispatchLifecycleWork(claim);
            return await claim;
          })()
        : getGlobalPluginRegistry()?.plugins.some(
              (plugin) => plugin.id === pluginOwnedBinding.pluginId && plugin.status === "loaded",
            )
          ? ({ status: "no_handler" } as const)
          : ({ status: "missing_plugin" } as const);
      if (isPreDispatchOperationAborted()) {
        return { status: "complete" as const, result: finishReplyOperationAbortedDispatch() };
      }

      switch (targetedClaimOutcome.status) {
        case "handled": {
          const transcriptOwner = await persistPluginBindingUserTurn();
          if (targetedClaimOutcome.result.reply && state.shouldDeliverPluginBindingReply) {
            // A bound plugin's reply is the explicit output for this claimed turn,
            // not an automatic agent final; message-tool-only suppression must not
            // turn normal user-request bindings into silent channel responses.
            // Ambient room events keep the same privacy guard as final replies.
            await state.deliverBindingPayload(
              targetedClaimOutcome.result.reply,
              "terminal",
              transcriptOwner,
            );
          }
          return await finishPluginBindingDispatch("handled");
        }
        case "missing_plugin":
        case "no_handler": {
          state.bindingState.pluginFallbackReason =
            targetedClaimOutcome.status === "missing_plugin"
              ? "plugin-bound-fallback-missing-plugin"
              : "plugin-bound-fallback-no-handler";
          const shouldSuppressUnmentionedFallback =
            (chatType === "group" || chatType === "channel") &&
            ctx.WasMentioned === false &&
            !state.explicitCommandTurnCtx &&
            ctx.GroupRequireMention !== false;
          if (shouldSuppressUnmentionedFallback) {
            markIdle("plugin_binding_fallback_unmentioned");
            recordProcessed("completed", { reason: state.bindingState.pluginFallbackReason });
            commitInboundDedupeIfClaimed();
            completeDispatchReplyOperation();
            return {
              status: "complete" as const,
              result: attachSourceReplyDeliveryMode({
                queuedFinal: false,
                counts: dispatcher.getQueuedCounts(),
              }),
            };
          }
          if (
            !hasShownPluginBindingFallbackNotice(pluginOwnedBinding.bindingId, pluginOwnedBinding)
          ) {
            const didSendNotice = await sendBindingNotice(
              { text: buildPluginBindingUnavailableText(pluginOwnedBinding) },
              "additive",
            );
            if (didSendNotice) {
              markPluginBindingFallbackNoticeShown(
                pluginOwnedBinding.bindingId,
                pluginOwnedBinding,
              );
            }
          }
          break;
        }
        case "declined":
        case "error": {
          const transcriptOwner = await persistPluginBindingUserTurn();
          if (targetedClaimOutcome.status === "error") {
            logVerbose(
              `plugin-bound inbound claim failed for ${pluginOwnedBinding.pluginId}: ${targetedClaimOutcome.error}`,
            );
          }
          await sendBindingNotice(
            {
              text:
                targetedClaimOutcome.status === "error"
                  ? buildPluginBindingErrorText(pluginOwnedBinding)
                  : buildPluginBindingDeclinedText(pluginOwnedBinding),
            },
            "terminal",
            transcriptOwner,
          );
          return await finishPluginBindingDispatch(targetedClaimOutcome.status);
        }
      }
    }
  }

  emitMessageReceivedHooks();
  return {
    status: "ready" as const,
    state: Object.assign(state, { assertCurrentBindingRoute }),
  };
}

type PrepareDispatchOperationResult = Awaited<ReturnType<typeof prepareDispatchOperation>>;
export type PrepareDispatchOperationReadyState = Extract<
  PrepareDispatchOperationResult,
  { status: "ready" }
>["state"];
