import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { AcpTurnAttachment } from "../../../acp/control-plane/manager.types.js";
import { resolveInboundConversationResolution } from "../../../channels/conversation-resolution.js";
import {
  formatConversationTarget,
  deliveryContextFromConversation,
} from "../../../channels/route-projection.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { SessionBindingRecord } from "../../../infra/outbound/session-binding-service.js";
import { resolveSpawnChannelAccountId } from "../../spawn-plan.js";
import type { resolveAcpSpawnRequesterState } from "./acp-spawn-requester.js";

type GatewayImageAttachmentInput = {
  type: "image";
  source: {
    type: "base64";
    media_type: string;
    data: string;
  };
};

export function toGatewayImageAttachments(
  attachments: AcpTurnAttachment[] | undefined,
): GatewayImageAttachmentInput[] | undefined {
  if (!attachments || attachments.length === 0) {
    return undefined;
  }
  return attachments.map((attachment) => ({
    type: "image",
    source: {
      type: "base64",
      media_type: attachment.mediaType,
      data: attachment.data,
    },
  }));
}

export type AcpSpawnBootstrapDeliveryPlan = {
  useInlineDelivery: boolean;
  channel?: string;
  accountId?: string;
  to?: string;
  threadId?: string;
};

export function resolveAcpSpawnBootstrapDeliveryPlan(params: {
  cfg: OpenClawConfig;
  spawnMode: "run" | "session";
  effectiveStreamToParent: boolean;
  requester: Awaited<ReturnType<typeof resolveAcpSpawnRequesterState>>;
  binding: SessionBindingRecord | null;
}): AcpSpawnBootstrapDeliveryPlan {
  const boundThreadId = normalizeOptionalString(params.binding?.conversation.conversationId);
  const fallbackThreadIdRaw = params.requester.origin?.threadId;
  const fallbackThreadId =
    fallbackThreadIdRaw != null ? normalizeOptionalString(String(fallbackThreadIdRaw)) : undefined;
  const deliveryThreadId = boundThreadId ?? fallbackThreadId;
  const requesterConversationRef = resolveInboundConversationResolution({
    cfg: params.cfg,
    channel: params.requester.origin?.channel,
    accountId: params.requester.origin?.accountId,
    threadId: fallbackThreadId,
    to: params.requester.origin?.to,
  });
  const requesterAccountId = resolveSpawnChannelAccountId({
    cfg: params.cfg,
    channel: params.requester.origin?.channel,
    accountId: params.requester.origin?.accountId,
  });
  const bindingMatchesRequesterConversation = Boolean(
    params.requester.origin?.channel &&
    params.binding?.conversation.channel === params.requester.origin.channel &&
    params.binding.conversation.accountId === requesterAccountId &&
    requesterConversationRef?.conversationId &&
    params.binding.conversation.conversationId === requesterConversationRef.conversationId &&
    params.binding.conversation.parentConversationId ===
      requesterConversationRef.parentConversationId,
  );
  const boundDeliveryTarget = deliveryContextFromConversation(params.binding?.conversation);
  const inferredDeliveryTo =
    (bindingMatchesRequesterConversation ? params.requester.origin?.to : undefined) ??
    boundDeliveryTarget?.to ??
    params.requester.origin?.to ??
    formatConversationTarget({
      channel: params.requester.origin?.channel,
      conversationId: deliveryThreadId,
    });
  const resolvedDeliveryThreadId = bindingMatchesRequesterConversation
    ? fallbackThreadId
    : (boundDeliveryTarget?.threadId ?? deliveryThreadId);
  const hasDeliveryTarget = Boolean(params.requester.origin?.channel && inferredDeliveryTo);

  const useInlineDelivery =
    hasDeliveryTarget && !params.effectiveStreamToParent && params.spawnMode === "session";

  return {
    useInlineDelivery,
    channel: useInlineDelivery ? params.requester.origin?.channel : undefined,
    accountId: useInlineDelivery ? requesterAccountId : undefined,
    to: useInlineDelivery ? inferredDeliveryTo : undefined,
    threadId:
      useInlineDelivery && resolvedDeliveryThreadId != null
        ? normalizeOptionalString(String(resolvedDeliveryThreadId))
        : undefined,
  };
}
