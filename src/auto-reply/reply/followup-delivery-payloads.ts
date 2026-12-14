import type { MessagingToolSend } from "../../agents/embedded-agent-messaging.types.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import type { ReplyToMode } from "../../config/types.base.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeMessageChannel } from "../../utils/message-channel.js";
import { setReplyPayloadMetadata, isRenderablePayload } from "../reply-payload.js";
import type { OriginatingChannelType } from "../templating.js";
import type { ReplyPayload, ReplyThreadingPolicy } from "../types.js";
import { normalizeReplyPayload } from "./normalize-reply.js";
import { resolveOriginMessageProvider } from "./origin-routing.js";
import {
  resolveFollowupReplyAnchor,
  resolveFollowupSourceMessageId,
} from "./queue/delivery-context.js";
import type { AdmittedFollowupTurn } from "./reply-agent-turn-preparation.js";
import { applyReplyTagsToPayload } from "./reply-payloads-base.js";
import { filterMessagingToolReplyPayload } from "./reply-payloads-dedupe.js";
import {
  createReplyDeliveryContext,
  createReplyToModeFilterForChannel,
  resolveReplyToMode,
} from "./reply-threading.js";

type FollowupDeliveryRoute = {
  cfg: OpenClawConfig;
  currentMessageId?: string;
  implicitReplyToId?: string;
  messageProvider?: string;
  originatingAccountId?: string;
  originatingChannel?: string;
  originatingChatType?: string | null;
  originatingReplyToMode?: ReplyToMode;
  originatingReplyThreading?: ReplyThreadingPolicy;
  originatingTo?: string;
  originatingDeliveryTo?: string;
  originatingThreadId?: string | number;
};

type FollowupDeliveryOptions = {
  reasoningPayloadsEnabled?: boolean;
  commentaryPayloadsEnabled?: boolean;
  sentMediaUrls?: string[];
  sentTargets?: MessagingToolSend[];
  sentTexts?: string[];
  onDeliveredTerminalDuplicate?: () => void;
};

export function resolveFollowupPayloadContext(turn: AdmittedFollowupTurn, prepareFinal = false) {
  const channel = normalizeMessageChannel(turn.queued.originatingChannel);
  const currentMessageId = prepareFinal ? resolveFollowupSourceMessageId(turn.queued) : undefined;
  // Stable WhatsApp quote permission and Slack source anchors share the payload owner.
  const preparedAnchor =
    !turn.queued.originatingReplyToId &&
    (turn.queued.originatingReplyThreading?.implicitCurrentMessage === "allow" ||
      (channel === "slack" && resolveFollowupSourceMessageId(turn.queued, true)))
      ? resolveFollowupReplyAnchor(turn.queued)
      : undefined;
  return {
    cfg: turn.config,
    currentMessageId,
    implicitReplyToId:
      preparedAnchor ??
      (channel && currentMessageId && !getChannelPlugin(channel)?.threading?.resolveReplyTransport
        ? currentMessageId
        : undefined),
    messageProvider: turn.queued.run.messageProvider,
    originatingAccountId: turn.queued.originatingAccountId ?? turn.queued.run.agentAccountId,
    originatingChannel: turn.queued.originatingChannel,
    originatingChatType: turn.queued.originatingChatType,
    originatingReplyToMode: turn.queued.originatingReplyToMode,
    originatingReplyThreading: turn.queued.originatingReplyThreading,
    originatingTo: turn.queued.originatingTo,
    originatingDeliveryTo: turn.queued.originatingDeliveryTo,
    originatingThreadId: turn.queued.originatingThreadId,
  };
}

/** One threading budget for every deliverable batch of a queued answer. */
export function createFollowupPayloadPreparer(params: FollowupDeliveryRoute) {
  const replyMessageProvider = resolveOriginMessageProvider({
    originatingChannel: params.originatingChannel,
    provider: params.messageProvider,
  });
  const replyToChannel = replyMessageProvider as OriginatingChannelType | undefined;
  const replyToMode =
    params.originatingReplyToMode ??
    resolveReplyToMode(
      params.cfg,
      replyToChannel,
      params.originatingAccountId,
      params.originatingChatType,
    );
  const accountId = params.originatingAccountId;
  const replyDelivery = createReplyDeliveryContext(replyToMode, params.originatingChatType);
  const replyDeliverySource = replyMessageProvider
    ? {
        channel: replyMessageProvider,
        ...(accountId ? { accountId } : {}),
      }
    : undefined;
  const quoteBudget = params.implicitReplyToId
    ? createReplyToModeFilterForChannel(replyToMode, replyToChannel)
    : undefined;
  return (payloads: ReplyPayload[], options: FollowupDeliveryOptions = {}): ReplyPayload[] => {
    const sanitizedPayloads = payloads.flatMap((payload) =>
      (payload.isReasoning === true && options.reasoningPayloadsEnabled !== true) ||
      (payload.isCommentary === true && options.commentaryPayloadsEnabled !== true)
        ? []
        : (normalizeReplyPayload(payload, { applyChannelTransforms: false }) ?? []),
    );
    const applyReplyToMode =
      quoteBudget ?? createReplyToModeFilterForChannel(replyToMode, replyToChannel);
    return sanitizedPayloads.flatMap((payload) =>
      filterMessagingToolReplyPayload({
        payload: applyReplyToMode.preview(
          setReplyPayloadMetadata(
            applyReplyTagsToPayload({
              payload,
              replyToMode,
              implicitReplyToId: params.implicitReplyToId,
              currentMessageId: params.currentMessageId,
              // Slack threads the first eligible direct or group DM reply, even in batched mode.
              replyThreading:
                params.originatingReplyThreading ??
                (replyToChannel === "slack" &&
                (params.originatingChatType === "direct" || params.originatingChatType === "group")
                  ? { implicitCurrentMessage: "allow" }
                  : undefined),
            }),
            {
              replyDelivery,
              ...(replyDeliverySource ? { replyDeliverySource } : {}),
            },
          ),
        ),
        config: params.cfg,
        messageProvider: replyMessageProvider,
        messagingToolSentTargets: options.sentTargets,
        originatingTo: params.originatingTo,
        originatingDeliveryTo: params.originatingDeliveryTo,
        originatingThreadId: params.originatingThreadId,
        accountId,
        sentMediaUrls: options.sentMediaUrls,
        sentTexts: options.sentTexts,
        onDeliveredTerminalDuplicate: options.onDeliveredTerminalDuplicate,
      })
        .filter(isRenderablePayload)
        .map(applyReplyToMode),
    );
  };
}

export function resolveFollowupDeliveryPayloads(
  params: FollowupDeliveryRoute & FollowupDeliveryOptions & { payloads: ReplyPayload[] },
): ReplyPayload[] {
  return createFollowupPayloadPreparer(params)(params.payloads, params);
}
