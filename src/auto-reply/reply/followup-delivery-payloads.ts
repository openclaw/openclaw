import type { MessagingToolSend } from "../../agents/embedded-agent-messaging.types.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import type { ReplyToMode } from "../../config/types.base.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  setReplyPayloadMetadata,
  isRenderablePayload,
  isReplyPayloadStatusNotice,
  stripImplicitReplyToId,
} from "../reply-payload.js";
import type { OriginatingChannelType } from "../templating.js";
import type { ReplyPayload, ReplyThreadingPolicy } from "../types.js";
import { normalizeReplyPayload } from "./normalize-reply.js";
import { resolveFollowupReplyOrigin, resolveOriginMessageProvider } from "./origin-routing.js";
import {
  resolveFollowupReplyAnchor,
  resolveFollowupSourceMessageId,
} from "./queue/delivery-context.js";
import { applyReplyTagsToPayload } from "./reply-payloads-base.js";
import { filterMessagingToolReplyPayload } from "./reply-payloads-dedupe.js";
import {
  createReplyDeliveryContext,
  createReplyToModeFilterForChannel,
  resolveReplyToMode,
} from "./reply-threading.js";
import type { AdmittedFollowupTurn } from "./reply-turn-admission.types.js";

type FollowupDeliveryRoute = {
  cfg: OpenClawConfig;
  messageLocale?: AdmittedFollowupTurn["queued"]["run"]["messageLocale"];
  currentMessageId?: string;
  hasRepliedRef?: { value: boolean };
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

export function resolveFollowupImplicitReply(
  run: AdmittedFollowupTurn["queued"],
  sourceId: string | undefined,
) {
  const reply = run.queuedOriginReply;
  return reply &&
    reply.replyToId === sourceId &&
    run.originatingReplyThreading?.implicitCurrentMessage !== "deny"
    ? reply
    : undefined;
}

export function resolveFollowupPayloadContext(turn: AdmittedFollowupTurn) {
  const origin = resolveFollowupReplyOrigin(turn.queued);
  const channel = resolveOriginMessageProvider({
    originatingChannel: turn.queued.originatingChannel,
    provider: turn.queued.run.messageProvider,
  });
  const currentMessageId =
    origin.currentMessageId ??
    (channel && getChannelPlugin(channel)?.threading?.resolveReplyTransport
      ? origin.transportCurrentMessageId
      : undefined);
  const anchorMessageId =
    origin.currentMessageId ??
    (turn.queued.messageIdChannel === undefined && !turn.queued.run.inputProvenance?.sourceChannel
      ? resolveFollowupSourceMessageId(turn.queued)
      : undefined);
  return {
    cfg: turn.config,
    messageLocale: turn.queued.run.messageLocale,
    currentMessageId,
    implicitReplyToId:
      turn.queued.prepareQueuedOriginReply && anchorMessageId
        ? anchorMessageId
        : !turn.queued.originatingReplyToId && anchorMessageId
          ? resolveFollowupReplyAnchor(turn.queued)
          : undefined,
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
  const applyReplyToMode = createReplyToModeFilterForChannel(replyToMode, replyToChannel);
  const currentMessageId = params.currentMessageId;
  const implicitReplyToId =
    params.implicitReplyToId ??
    (currentMessageId &&
    replyMessageProvider &&
    !getChannelPlugin(replyMessageProvider)?.threading?.resolveReplyTransport
      ? currentMessageId
      : undefined);
  return (payloads: ReplyPayload[], options: FollowupDeliveryOptions = {}): ReplyPayload[] => {
    const sanitizedPayloads = payloads.flatMap((payload) =>
      (payload.isReasoning === true && options.reasoningPayloadsEnabled !== true) ||
      (payload.isCommentary === true && options.commentaryPayloadsEnabled !== true)
        ? []
        : (normalizeReplyPayload(payload, {
            applyChannelTransforms: false,
            providerNotice: { cfg: params.cfg, preview: true, messageLocale: params.messageLocale },
          }) ?? []),
    );
    return sanitizedPayloads.flatMap((incomingPayload) => {
      const payload = applyReplyTagsToPayload({
        payload: incomingPayload,
        replyToMode,
        currentMessageId: params.currentMessageId,
        implicitReplyToId,
        replyThreading:
          params.originatingReplyThreading ??
          (replyToChannel === "slack" &&
          (params.originatingChatType === "direct" || params.originatingChatType === "group")
            ? { implicitCurrentMessage: "allow" }
            : undefined),
      });
      const dedupeParams = {
        payload: applyReplyToMode.preview(
          setReplyPayloadMetadata(payload, {
            replyDelivery,
            ...(replyDeliverySource ? { replyDeliverySource } : {}),
          }),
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
      };
      return filterMessagingToolReplyPayload(dedupeParams).flatMap((remainingPayload) => {
        const unthreaded =
          replyToChannel === "slack" &&
          replyToMode === "first" &&
          params.hasRepliedRef?.value &&
          !isReplyPayloadStatusNotice(remainingPayload)
            ? stripImplicitReplyToId(remainingPayload)
            : remainingPayload;
        return (
          unthreaded === remainingPayload
            ? [remainingPayload]
            : filterMessagingToolReplyPayload({
                ...dedupeParams,
                payload: setReplyPayloadMetadata(unthreaded, { replyTargetSuppressed: true }),
              })
        )
          .filter(isRenderablePayload)
          .map(applyReplyToMode);
      });
    });
  };
}

export function resolveFollowupDeliveryPayloads(
  params: FollowupDeliveryRoute & FollowupDeliveryOptions & { payloads: ReplyPayload[] },
): ReplyPayload[] {
  return createFollowupPayloadPreparer(params)(params.payloads, params);
}
