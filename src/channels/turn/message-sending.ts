import { copyReplyPayloadMetadata, type ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { FinalizedMsgContext } from "../../auto-reply/templating.js";
import {
  deriveInboundMessageHookContext,
  resolveInboundReplyHookTarget,
} from "../../hooks/message-hook-mappers.js";
import { applyMessageSendingHook } from "../../infra/outbound/deliver-hooks.js";
import { normalizeEmptyPayloadForDelivery } from "../../infra/outbound/deliver-payload-normalize.js";
import { summarizeOutboundPayloadForTransport } from "../../infra/outbound/payloads.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import { createSuppressedChannelDeliveryResult } from "./delivery-result.js";
import type { ChannelDeliveryResult } from "./types.js";

type RoutedDirectMessageSendingTurn = {
  channel: string;
  accountId?: string;
  routeSessionKey: string;
  ctxPayload: FinalizedMsgContext;
};

export async function applyRoutedDirectMessageSending(params: {
  turn: RoutedDirectMessageSendingTurn;
  payload: ReplyPayload;
  runId?: string;
}): Promise<{ payload: ReplyPayload; suppression?: ChannelDeliveryResult }> {
  const hookRunner = getGlobalHookRunner();
  const hookCtx = deriveInboundMessageHookContext(params.turn.ctxPayload);
  const hookResult = await applyMessageSendingHook({
    hookRunner,
    enabled: hookRunner?.hasHooks("message_sending") ?? false,
    payload: params.payload,
    payloadSummary: summarizeOutboundPayloadForTransport(params.payload),
    to: resolveInboundReplyHookTarget(params.turn.ctxPayload, hookCtx),
    channel: params.turn.channel,
    accountId: params.turn.accountId,
    replyToId:
      params.payload.replyToId ??
      params.turn.ctxPayload.ReplyToIdFull ??
      params.turn.ctxPayload.ReplyToId,
    threadId: params.turn.ctxPayload.MessageThreadId,
    sessionKey: params.turn.routeSessionKey,
    runId: params.runId,
  });
  if (hookResult.cancelled) {
    return {
      payload: params.payload,
      suppression: createSuppressedChannelDeliveryResult({
        reason: "cancelled_by_message_sending_hook",
        cancelReason: hookResult.hookEffect?.cancelReason,
        metadata: hookResult.hookEffect?.metadata,
      }),
    };
  }
  const payload = normalizeEmptyPayloadForDelivery(hookResult.payload);
  if (!payload) {
    return {
      payload: hookResult.payload,
      suppression: createSuppressedChannelDeliveryResult({
        reason: hookResult.changed ? "empty_after_message_sending_hook" : "no_visible_payload",
      }),
    };
  }
  return { payload: copyReplyPayloadMetadata(params.payload, payload) };
}
