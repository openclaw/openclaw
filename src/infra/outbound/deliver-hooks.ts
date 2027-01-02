import { isDeepStrictEqual } from "node:util";
import { getGroupThreadDispatchContext } from "../../auto-reply/group-thread-context.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
} from "../../auto-reply/reply-payload.js";
import { finalizeInboundContext } from "../../auto-reply/reply/inbound-context.js";
import {
  markReplyDispatchBeforeDeliverDeadlineOwned,
  type ReplyDispatchBeforeDeliver,
} from "../../auto-reply/reply/reply-dispatcher.js";
import { runReplyPayloadSendingHook } from "../../auto-reply/reply/reply-payload-sending-hook.js";
import { consumeReplyUsageState } from "../../auto-reply/reply/reply-usage-state.js";
import type { FinalizedMsgContext, MsgContext } from "../../auto-reply/templating.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import {
  deriveInboundMessageHookContext,
  resolveInboundReplyHookTarget,
  toPluginMessageContext,
} from "../../hooks/message-hook-mappers.js";
import { stampAgentControls, unstampAgentControls } from "../../interactive/agent-control.js";
import {
  hasMessagePresentationBlocks,
  normalizeMessagePresentation,
  renderMessagePresentationFallbackText,
  type MessagePresentation,
} from "../../interactive/payload.js";
import { hasOutboundReplyContent } from "../../plugin-sdk/reply-payload.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { normalizeEmptyPayloadForDelivery } from "./deliver-payload-normalize.js";
import type { OutboundPayloadDeliveryOutcome } from "./deliver-types.js";
import type { QueuedReplyPayloadSendingHook } from "./delivery-queue-storage.js";
import {
  summarizeOutboundPayloadForTransport,
  type NormalizedOutboundPayload,
} from "./payloads.js";

export type ReplyPayloadSuppressedObserver = (
  payload: ReplyPayload,
  info: Parameters<ReplyDispatchBeforeDeliver>[1],
  reason: "cancelled_by_reply_payload_sending_hook" | "empty_after_reply_payload_sending_hook",
) => void | Promise<void>;

type PayloadSendingHookResult = {
  cancelled: boolean;
  changed: boolean;
  payload: ReplyPayload;
  hookEffect?: Extract<OutboundPayloadDeliveryOutcome, { status: "suppressed" }>["hookEffect"];
};

export function buildInboundReplyPayloadSendingBeforeDeliver(
  ctx: MsgContext | FinalizedMsgContext,
  runState: { runId?: string },
  onSuppressed?: ReplyPayloadSuppressedObserver,
): ReplyDispatchBeforeDeliver {
  const finalized = finalizeInboundContext(ctx);
  const hookCtx = deriveInboundMessageHookContext(finalized);
  return markReplyDispatchBeforeDeliverDeadlineOwned(async (payload, info) => {
    const group = getGroupThreadDispatchContext();
    const deliveryContext = group?.ctx ?? finalized;
    const deliveryHookContext = group ? deriveInboundMessageHookContext(group.ctx) : hookCtx;
    const runId = group ? group.runState.runId : runState.runId;
    const hookedPayload = await runReplyPayloadSendingHook({
      payload,
      kind: info.kind,
      channel: deliveryContext.Surface ?? deliveryContext.Provider,
      sessionKey: deliveryContext.SessionKey,
      runId,
      usageState: consumeReplyUsageState(runId),
      context: { ...toPluginMessageContext(deliveryHookContext), runId },
    });
    if (!hookedPayload) {
      await onSuppressed?.(payload, info, "cancelled_by_reply_payload_sending_hook");
      return null;
    }
    if (!hasOutboundReplyContent(hookedPayload)) {
      await onSuppressed?.(hookedPayload, info, "empty_after_reply_payload_sending_hook");
      return null;
    }
    return hookedPayload;
  });
}

export function buildLegacyInboundMessageSendingBeforeDeliver(
  ctx: MsgContext | FinalizedMsgContext,
): ReplyDispatchBeforeDeliver | undefined {
  const hookRunner = getGlobalHookRunner();
  if (!hookRunner?.hasHooks("message_sending")) {
    return undefined;
  }
  const finalized = finalizeInboundContext(ctx);
  const hookCtx = deriveInboundMessageHookContext(finalized);
  const replyTarget = resolveInboundReplyHookTarget(finalized, hookCtx);
  return markReplyDispatchBeforeDeliverDeadlineOwned(
    async (payload: ReplyPayload): Promise<ReplyPayload | null> => {
      if (!payload.text) {
        return payload;
      }
      const group = getGroupThreadDispatchContext();
      const result = await hookRunner.runMessageSending(
        { content: payload.text, to: replyTarget },
        {
          ...toPluginMessageContext(hookCtx),
          ...(group ? { sessionKey: group.ctx.SessionKey, runId: group.runState.runId } : {}),
        },
      );
      if (result?.cancel) {
        return null;
      }
      return result?.content == null
        ? payload
        : copyReplyPayloadMetadata(payload, { ...payload, text: result.content });
    },
  );
}

export function buildProjectedInboundMessageSendingBeforeDeliver(
  ctx: MsgContext | FinalizedMsgContext,
): ReplyDispatchBeforeDeliver {
  const finalized = finalizeInboundContext(ctx);
  const hookCtx = deriveInboundMessageHookContext(finalized);
  const replyTarget = resolveInboundReplyHookTarget(finalized, hookCtx);
  return markReplyDispatchBeforeDeliverDeadlineOwned(async (payload) => {
    const hookRunner = getGlobalHookRunner();
    const hookResult = await applyMessageSendingHook({
      hookRunner,
      enabled: hookRunner?.hasHooks("message_sending") ?? false,
      payload,
      payloadSummary: summarizeOutboundPayloadForTransport(payload),
      to: replyTarget,
      channel: hookCtx.channelId,
      accountId: hookCtx.accountId,
      replyToId: payload.replyToId ?? finalized.ReplyToIdFull ?? finalized.ReplyToId,
      threadId: finalized.MessageThreadId,
      sessionKey: finalized.SessionKey,
    });
    if (hookResult.cancelled) {
      return null;
    }
    return normalizeEmptyPayloadForDelivery(hookResult.payload);
  });
}

function mapCard(
  presentation: MessagePresentation,
  map: typeof stampAgentControls,
): MessagePresentation {
  return normalizeMessagePresentation(map({ presentation }).presentation) ?? presentation;
}

/**
 * Splits off the host's "From ..." block so a hook sees and replaces only the rest of the card.
 * Only an exact copy of that block is split off; anything else in the card stays editable.
 */
function splitCrossContextOrigin(payload: ReplyPayload): {
  editable?: MessagePresentation;
  originBlocks: MessagePresentation["blocks"];
  originIndex: number;
} {
  const { presentation } = payload;
  const originBlock = getReplyPayloadMetadata(payload)?.crossContextOriginBlock;
  const originBlocks = originBlock ? [originBlock] : [];
  const originIndex =
    presentation?.blocks.findIndex((block) => isDeepStrictEqual(block, originBlock)) ?? -1;
  if (!presentation || originIndex === -1) {
    return { editable: presentation, originBlocks, originIndex: 0 };
  }
  const blocks = presentation.blocks.toSpliced(originIndex, 1);
  return {
    editable: presentation.title || blocks.length > 0 ? { ...presentation, blocks } : undefined,
    originBlocks,
    originIndex,
  };
}

/** Keeps the detail lines still in the text, so a line an earlier hook removed stays removed. */
function keepPresentLines(details: string | undefined, text: string | undefined) {
  const present = new Set(text?.split("\n").map((line) => line.trim()));
  return details
    ?.split("\n")
    .filter((line) => present.has(line.trim()))
    .join("\n")
    .trim();
}

export async function applyMessageSendingHook(params: {
  hookRunner: ReturnType<typeof getGlobalHookRunner>;
  enabled: boolean;
  payload: ReplyPayload;
  payloadSummary: NormalizedOutboundPayload;
  to: string;
  channel: string;
  accountId?: string;
  replyToId?: string | null;
  threadId?: string | number | null;
  sessionKey?: string;
}): Promise<PayloadSendingHookResult> {
  const unchanged = () => ({
    cancelled: false,
    changed: false,
    payload: params.payload,
  });
  if (!params.enabled) {
    return unchanged();
  }
  try {
    const group = getGroupThreadDispatchContext();
    const payloadMetadata = getReplyPayloadMetadata(params.payload);
    const { editable: card, originBlocks, originIndex } = splitCrossContextOrigin(params.payload);
    // A hook sees the agent's own callback values; the host marks them again on the card it returns.
    const editable =
      card && payloadMetadata?.agentControls ? mapCard(card, unstampAgentControls) : card;
    const content = params.payloadSummary.hookContent ?? params.payloadSummary.text;
    const sendingResult = await params.hookRunner!.runMessageSending(
      {
        to: params.to,
        content,
        ...(editable ? { presentation: editable } : {}),
        replyToId: params.replyToId ?? undefined,
        threadId: params.threadId ?? undefined,
        metadata: {
          channel: params.channel,
          accountId: params.accountId,
          mediaUrls: params.payloadSummary.mediaUrls,
        },
      },
      {
        channelId: params.channel,
        accountId: params.accountId ?? undefined,
        conversationId: params.to,
        ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
        ...(group ? { sessionKey: group.ctx.SessionKey, runId: group.runState.runId } : {}),
      },
    );
    if (sendingResult?.cancel) {
      const { cancelReason, metadata } = sendingResult;
      return {
        ...unchanged(),
        cancelled: true,
        hookEffect:
          cancelReason || metadata
            ? {
                ...(cancelReason ? { cancelReason } : {}),
                ...(metadata ? { metadata } : {}),
              }
            : undefined,
      };
    }
    const replacement = editable && sendingResult?.presentation;
    if (sendingResult?.content == null && !replacement) {
      return unchanged();
    }
    const spokenOnly = params.payloadSummary.hookContent && !params.payloadSummary.text;
    const payload = copyReplyPayloadMetadata(params.payload, {
      ...params.payload,
      ...(sendingResult?.content == null
        ? {}
        : { [spokenOnly ? "spokenText" : "text"]: sendingResult.content }),
    });
    if (replacement) {
      const ownedCard = payloadMetadata?.agentControls
        ? mapCard(replacement, stampAgentControls)
        : replacement;
      const presentation = {
        ...ownedCard,
        blocks: ownedCard.blocks.toSpliced(originIndex, 0, ...originBlocks),
      };
      const cardChanged = !isDeepStrictEqual(replacement, normalizeMessagePresentation(editable));
      const hookSetText = sendingResult?.content != null;
      // Fallback text repeats the old card, so it changes with it unless the hook set the text itself.
      const staleFallback =
        payload.presentationTextMode === "fallback" && !hookSetText && cardChanged;
      // Native renderers drop fallback text, so text the hook set next to its card is not fallback.
      const textIsOwn = hookSetText && (cardChanged || sendingResult.content !== content);
      delete payload.presentation;
      delete payload.presentationTextMode;
      if (staleFallback) {
        delete payload.text;
      }
      // The origin marker alone is not a message: add it only when something is left to send.
      if (
        hasMessagePresentationBlocks(replacement) ||
        (originBlocks.length > 0 && normalizeEmptyPayloadForDelivery(payload))
      ) {
        payload.presentation = presentation;
        if (params.payload.presentationTextMode && !textIsOwn) {
          payload.presentationTextMode = params.payload.presentationTextMode;
        }
        if (staleFallback) {
          payload.text = [
            renderMessagePresentationFallbackText({ presentation }),
            keepPresentLines(payloadMetadata?.presentationTextDetails, params.payload.text),
          ]
            .filter(Boolean)
            .join("\n\n");
        }
      }
    }
    return {
      cancelled: false,
      changed: true,
      payload,
    };
  } catch {
    return unchanged();
  }
}

export async function applyReplyPayloadSendingHook(
  params: {
    hook: QueuedReplyPayloadSendingHook | undefined;
    payload: ReplyPayload;
  },
  hookRunner = getGlobalHookRunner(),
): Promise<PayloadSendingHookResult> {
  if (!params.hook) {
    return { cancelled: false, payload: params.payload, changed: false };
  }
  const nextPayload = await runReplyPayloadSendingHook(
    {
      payload: params.payload,
      kind: params.hook.kind,
      ...(params.hook.channel ? { channel: params.hook.channel } : {}),
      ...(params.hook.sessionKey ? { sessionKey: params.hook.sessionKey } : {}),
      ...(params.hook.runId ? { runId: params.hook.runId } : {}),
      context: params.hook.context,
    },
    hookRunner,
  );
  return {
    cancelled: !nextPayload,
    payload: nextPayload ?? params.payload,
    changed: nextPayload !== null && nextPayload !== params.payload,
  };
}
