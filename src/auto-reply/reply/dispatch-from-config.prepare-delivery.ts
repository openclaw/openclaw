import { isParentOwnedBackgroundAcpSession } from "@openclaw/acp-core/session-interaction-mode";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveSendableOutboundReplyParts } from "openclaw/plugin-sdk/reply-payload";
import { withAcpSessionEntryRead } from "../../acp/runtime/session-meta-read.js";
import { captureRequesterOrigin } from "../../agents/requester-origin.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import { logVerbose } from "../../globals.js";
import { RUN_STALE_TAKEOVER_MS } from "../../logging/diagnostic-run-activity.js";
import { INTERNAL_MESSAGE_CHANNEL, normalizeMessageChannel } from "../../utils/message-channel.js";
import { resolveCommandTurnTargetSessionKey } from "../command-turn-context.js";
import {
  copyReplyPayloadMetadata,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../reply-payload.js";
import type { PluginBindingTranscriptOwner } from "./dispatch-from-config.events.js";
import type { GatherDispatchRequestReadyState } from "./dispatch-from-config.gather.js";
import { maybeApplyTtsToReplyPayload, hasAskUserPayload } from "./dispatch-from-config.payloads.js";
import {
  loadReplyMediaPathsRuntime,
  loadRouteReplyRuntime,
} from "./dispatch-from-config.runtime-loaders.js";
import type { ReplyDispatchKind, ReplyDispatchOperation } from "./reply-dispatcher.types.js";
import { beginReplyOperationFinalizationWork } from "./reply-run-finalization-lease.js";
import {
  createReplyDeliveryContext,
  resolveReplyDeliveryAccountId,
  resolveReplyToMode,
} from "./reply-threading.js";
import type { ResponsePrefixContext } from "./response-prefix-template.js";
import { resolveRuntimePolicySessionKey } from "./runtime-policy-session-key.js";

function resolveReplyPolicyConversationType(ctx: GatherDispatchRequestReadyState["ctx"]) {
  const sourceSessionKey = ctx.SessionKey;
  const targetSessionKey = resolveCommandTurnTargetSessionKey(ctx);
  if (targetSessionKey && targetSessionKey !== sourceSessionKey) {
    return undefined;
  }
  const chatType = normalizeChatType(ctx.ChatType);
  return chatType === "channel" ? "group" : chatType;
}

export async function prepareDispatchDelivery(state: GatherDispatchRequestReadyState) {
  const {
    cfg,
    ctx,
    groupId,
    markInboundDedupeReplayUnsafe,
    replyRoute,
    sessionStoreEntry,
    turnLedger,
  } = state;
  const assertPreparationCurrent = () => state.getPreDispatchAbortSignal()?.throwIfAborted();
  // Delivery uses the current parent fields after gather's runtime preparation.
  // A session without a parent cannot need the ACP child-delivery restriction.
  const suppressAcpChildUserDelivery = sessionStoreEntry.sessionKey
    ? await withAcpSessionEntryRead(
        {
          cfg,
          agentId: sessionStoreEntry.agentId,
          sessionKey: sessionStoreEntry.sessionKey,
          assertCurrent: assertPreparationCurrent,
        },
        (session) =>
          isParentOwnedBackgroundAcpSession(
            session?.entry ? { ...session.entry, acp: session.acp } : undefined,
          ),
        {
          includeMetadata: (entry) =>
            Boolean(
              normalizeOptionalString(entry?.spawnedBy) ||
              normalizeOptionalString(entry?.parentSessionKey),
            ),
        },
      )
    : false;
  assertPreparationCurrent();
  const effectiveExplicitDeliverRoute =
    ctx.ExplicitDeliverRoute === true || replyRoute.inheritedExternalRoute === true;
  const resolveRouting = (isRoutableChannel: (channel: string | undefined) => boolean) => {
    const originatingChannel = normalizeMessageChannel(replyRoute.channel);
    const providerChannel = normalizeMessageChannel(ctx.Provider);
    const surfaceChannel = normalizeMessageChannel(ctx.Surface);
    const resolvedSurface = providerChannel ?? surfaceChannel;
    const internalWebchatTurn =
      resolvedSurface === INTERNAL_MESSAGE_CHANNEL &&
      (surfaceChannel === INTERNAL_MESSAGE_CHANNEL || !surfaceChannel) &&
      !effectiveExplicitDeliverRoute;
    const routeToOriginating = Boolean(
      !suppressAcpChildUserDelivery &&
      !internalWebchatTurn &&
      isRoutableChannel(originatingChannel) &&
      replyRoute.to &&
      originatingChannel !== resolvedSurface,
    );
    return {
      originatingChannel,
      currentSurface: resolvedSurface,
      isInternalWebchatTurn: internalWebchatTurn,
      shouldRouteToOriginating: routeToOriginating,
      shouldSuppressTyping:
        suppressAcpChildUserDelivery ||
        routeToOriginating ||
        originatingChannel === INTERNAL_MESSAGE_CHANNEL,
    };
  };
  const {
    currentSurface: normalizedCurrentSurface,
    isInternalWebchatTurn,
    shouldRouteToOriginating: hasRouteReplyCandidate,
  } = resolveRouting(Boolean);
  const routeReplyRuntime = hasRouteReplyCandidate ? await loadRouteReplyRuntime() : undefined;
  const {
    originatingChannel: routeReplyChannel,
    currentSurface,
    shouldRouteToOriginating,
    shouldSuppressTyping,
  } = resolveRouting(routeReplyRuntime?.isRoutableChannel ?? (() => false));
  const routeReplyTo = replyRoute.to;
  // Durable intent identifies an outbound write; it never authorizes a new
  // destination or bypasses private-webchat and parent-owned-session fences.
  const canRouteDurableBlockReply = Boolean(
    !suppressAcpChildUserDelivery &&
    !isInternalWebchatTurn &&
    routeReplyChannel &&
    routeReplyTo &&
    routeReplyChannel === normalizedCurrentSurface,
  );
  const deliveryChannel = shouldRouteToOriginating
    ? (routeReplyChannel ?? currentSurface)
    : currentSurface;
  const { preparedTtsPreferences, getDispatchReplyOperation } = state;
  const maybeApplyTtsWithFinalizationLease = async (
    payload: ReplyPayload,
    kind: ReplyDispatchKind,
  ) => {
    const ttsContext = {
      cfg,
      channel: deliveryChannel,
      ttsAuto: state.sessionTtsAuto,
      agentId: state.sessionAgentId,
      accountId: replyRoute.accountId,
    };
    const replyOperation = getDispatchReplyOperation();
    // Provider fallbacks can outlive the default lease, but remain bounded by
    // the same hard no-progress ceiling used for stale run takeover.
    const finishFinalizationWork = replyOperation
      ? beginReplyOperationFinalizationWork(replyOperation, RUN_STALE_TAKEOVER_MS)
      : undefined;
    try {
      const ttsPayload = await maybeApplyTtsToReplyPayload({
        ...ttsContext,
        payload,
        kind,
        preparedTtsPreferences,
        inboundAudio:
          state.inboundAudio ||
          state.getDispatchReplyOperation()?.acceptedSteeredInboundAudio === true,
      });
      replyOperation?.watchdog.progress("finalization", "reply:tts_prepared");
      return ttsPayload;
    } finally {
      finishFinalizationWork?.();
    }
  };
  const replyContextAccountId = routeReplyChannel
    ? resolveReplyDeliveryAccountId(cfg, routeReplyChannel, replyRoute.accountId)
    : undefined;
  let normalizeReplyMediaPaths:
    | ReturnType<(typeof import("./reply-media-paths.js"))["createReplyMediaPathNormalizer"]>
    | undefined;
  const normalizeReplyMediaPayload = async (payload: ReplyPayload): Promise<ReplyPayload> => {
    if (isInternalWebchatTurn || !resolveSendableOutboundReplyParts(payload).hasMedia) {
      return payload;
    }
    if (!normalizeReplyMediaPaths) {
      const { createReplyMediaPathNormalizer } = await loadReplyMediaPathsRuntime();
      normalizeReplyMediaPaths = createReplyMediaPathNormalizer({
        cfg,
        agentId: state.sessionAgentId,
        sessionKey: resolveRuntimePolicySessionKey({
          agentId: state.sessionAgentId,
          cfg,
          ctx,
          sessionKey: state.acpDispatchSessionKey,
        }),
        workspaceDir: state.workspaceDir,
        requesterOrigin: captureRequesterOrigin({
          sessionKey: ctx.SessionKey,
          messageProvider: ctx.Provider ?? ctx.Surface,
          agentAccountId: ctx.AccountId,
          chatType: ctx.ChatType,
          groupId,
          groupChannel: ctx.GroupChannel,
          groupSpace: ctx.GroupSpace,
          senderId: ctx.SenderId,
          senderName: ctx.SenderName,
          senderUsername: ctx.SenderUsername,
          senderE164: ctx.SenderE164,
          conversationRestrictions: state.params.replyOptions?.conversationRestrictions,
        }),
        messageProvider: deliveryChannel,
        accountId: replyContextAccountId,
        groupId,
        groupChannel: ctx.GroupChannel,
        groupSpace: ctx.GroupSpace,
        requesterSenderId: ctx.SenderId,
        requesterSenderName: ctx.SenderName,
        requesterSenderUsername: ctx.SenderUsername,
        requesterSenderE164: ctx.SenderE164,
      });
    }
    return await normalizeReplyMediaPaths(payload);
  };

  const routeReplyOperationToOriginating = async (
    operation: ReplyDispatchOperation,
    options?: {
      abortSignal?: AbortSignal;
      mirror?: boolean;
      kind?: ReplyDispatchKind;
      responsePrefixContext?: ResponsePrefixContext;
      sessionKey?: string;
      deliveryIntentId?: string;
    },
  ) => {
    const payload = operation.kind === "prepared" ? operation.plan.payload : operation.payload;
    const durableRouteAuthorized =
      options?.deliveryIntentId !== undefined && canRouteDurableBlockReply;
    const runtime =
      routeReplyRuntime ?? (durableRouteAuthorized ? await loadRouteReplyRuntime() : undefined);
    if (
      (!shouldRouteToOriginating && !durableRouteAuthorized) ||
      !routeReplyChannel ||
      !routeReplyTo ||
      !runtime
    ) {
      if (options?.deliveryIntentId) {
        throw new Error("durable block reply route unavailable");
      }
      return null;
    }
    markInboundDedupeReplayUnsafe();
    // Outbound session.key must match the session key used by the agent
    // runtime that produced this payload, so agent_end and message delivery
    // hooks expose the same canonical key for native command redirects.
    const agentRuntimeSessionKey =
      options?.sessionKey ??
      (ctx.CommandSource === "native"
        ? (resolveCommandTurnTargetSessionKey(ctx) ?? ctx.SessionKey)
        : ctx.SessionKey);
    const routeParams: Omit<Parameters<typeof runtime.routeReply>[0], "payload"> = {
      channel: routeReplyChannel,
      to: routeReplyTo,
      agentId: state.sessionAgentId,
      sessionKey: agentRuntimeSessionKey,
      policySessionKey:
        options?.sessionKey ?? resolveCommandTurnTargetSessionKey(ctx) ?? ctx.SessionKey,
      policyConversationType: resolveReplyPolicyConversationType(ctx),
      accountId: replyContextAccountId,
      requesterSenderId: ctx.SenderId,
      requesterSenderName: ctx.SenderName,
      requesterSenderUsername: ctx.SenderUsername,
      requesterSenderE164: ctx.SenderE164,
      threadId: state.routeReplyThreadId,
      replyDelivery: createReplyDeliveryContext(
        resolveReplyToMode(cfg, routeReplyChannel, replyContextAccountId, replyRoute.chatType),
        replyRoute.chatType,
      ),
      cfg,
      abortSignal: options?.abortSignal,
      mirror: options?.mirror,
      isGroup: state.isGroup,
      groupId,
      replyKind: options?.kind ?? "final",
      runId: state.params.replyOptions?.runId,
      responsePrefixContext: options?.responsePrefixContext,
      deliveryIntentId: options?.deliveryIntentId,
    };
    const result =
      operation.kind === "prepared"
        ? await runtime.routePreparedReply({ ...routeParams, plan: operation.plan })
        : await runtime.routeReply({ ...routeParams, payload });
    // Routed sends settle here: the transport result is the settlement. This is
    // the single routed choke point, so every routed lane feeds the turn ledger.
    turnLedger.recordRoutedDelivery(options?.kind ?? "final", payload, result);
    if (result.delivered && !result.ambiguous) {
      state.getDispatchReplyOperation()?.watchdog.progress("finalization", "reply:routed_delivery");
    }
    return result;
  };

  const routeReplyToOriginating = (
    payload: ReplyPayload,
    options?: Parameters<typeof routeReplyOperationToOriginating>[1],
  ) => routeReplyOperationToOriginating({ kind: "raw", payload }, options);

  const isRoutedReplyDelivered = (result: { delivered: boolean; ambiguous?: boolean }) =>
    result.delivered && result.ambiguous !== true;

  const sendReplyOperationAsync = async (
    operation: ReplyDispatchOperation,
    abortSignal?: AbortSignal,
    kind: "tool" | "block" = "tool",
    deliveryIntentId?: string,
  ) => {
    const payload = operation.kind === "prepared" ? operation.plan.payload : operation.payload;
    if (!routeReplyRuntime && !deliveryIntentId) {
      return null;
    }
    const effectiveAbortSignal = abortSignal ?? state.getDispatchAbortSignal();
    if (effectiveAbortSignal?.aborted) {
      return null;
    }
    const result = await routeReplyOperationToOriginating(operation, {
      abortSignal: effectiveAbortSignal,
      mirror: false,
      kind,
      deliveryIntentId,
    });
    if (result && !result.ok) {
      logVerbose(`dispatch-from-config: route-reply failed: ${result.error ?? "unknown error"}`);
      if (deliveryIntentId && result.queueCustody !== "held") {
        throw new Error(result.error ?? "durable block reply delivery failed", {
          cause: result.cause,
        });
      }
    }
    if (hasAskUserPayload(payload) && !effectiveAbortSignal?.aborted && !result?.delivered) {
      throw new Error("ask_user prompt delivery failed");
    }
    return result;
  };

  const sendPayloadAsync = (payload: ReplyPayload) =>
    sendReplyOperationAsync({ kind: "raw", payload });

  const deliverBindingPayload = async (
    payload: ReplyPayload,
    mode: "additive" | "terminal",
    transcriptOwner?: PluginBindingTranscriptOwner,
  ): Promise<boolean> => {
    // Metadata is delivery-specific. Keep it off the plugin-owned payload so a
    // reused reply object cannot carry a stale transcript owner into a later turn.
    const bindingPayload = setReplyPayloadMetadata(
      copyReplyPayloadMetadata(payload, { ...payload }),
      {
        sourceReplyTranscriptMirror: transcriptOwner
          ? {
              sessionKey: transcriptOwner.sessionKey,
              agentId: transcriptOwner.agentId,
              ...(transcriptOwner.expectedSessionId
                ? { expectedSessionId: transcriptOwner.expectedSessionId }
                : {}),
              ...(transcriptOwner.transcriptWriteBlocked ? { transcriptWriteBlocked: true } : {}),
            }
          : undefined,
      },
    );
    const result = await routeReplyToOriginating(bindingPayload, {
      kind: mode === "terminal" ? "final" : "tool",
      sessionKey: transcriptOwner?.sessionKey,
    });
    if (result) {
      if (!result.ok) {
        logVerbose(
          `dispatch-from-config: route-reply (plugin binding notice) failed: ${result.error ?? "unknown error"}`,
        );
      }
      return result.delivered || result.suppressed === true;
    }
    markInboundDedupeReplayUnsafe();
    return turnLedger.sendQueued(mode === "additive" ? "tool" : "final", bindingPayload).queued;
  };
  return Object.assign(state, {
    suppressAcpChildUserDelivery,
    normalizedCurrentSurface,
    isInternalWebchatTurn,
    routeReplyChannel,
    canRouteDurableBlockReply,
    shouldRouteToOriginating,
    shouldSuppressTyping,
    routeReplyTo,
    deliveryChannel,
    maybeApplyTtsWithFinalizationLease,
    replyContextAccountId,
    normalizeReplyMediaPayload,
    routeReplyToOriginating,
    isRoutedReplyDelivered,
    sendPayloadAsync,
    sendReplyOperationAsync,
    deliverBindingPayload,
  });
}

export type PrepareDispatchDeliveryReadyState = Awaited<ReturnType<typeof prepareDispatchDelivery>>;
