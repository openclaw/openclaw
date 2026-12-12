import type { MessagingToolSend } from "../../agents/embedded-agent-messaging.types.js";
import type { ReplyToMode } from "../../config/types.base.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  copyReplyPayloadMetadata,
  setReplyPayloadMetadata,
  isRenderablePayload,
  isReplyPayloadStatusNotice,
  stripImplicitReplyToId,
} from "../reply-payload.js";
import type { OriginatingChannelType } from "../templating.js";
import type { ReplyPayload, ReplyThreadingPolicy } from "../types.js";
import { normalizeReplyPayload } from "./normalize-reply.js";
import { resolveOriginMessageProvider } from "./origin-routing.js";
import {
  resolveFollowupReplyAnchor,
  resolveFollowupSourceMessageId,
} from "./queue/delivery-context.js";
import { normalizeSentMediaUrlsForDedupe } from "./reply-media-dedupe.js";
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
  currentMessageId?: string;
  hasRepliedRef?: { value: boolean };
  normalizePayload?: (payload: ReplyPayload) => Promise<ReplyPayload>;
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
  const currentMessageId = resolveFollowupSourceMessageId(turn.queued);
  return {
    cfg: turn.config,
    currentMessageId,
    // Resolve standalone anchors before dedupe and first-mode consumption, not on every send.
    implicitReplyToId:
      turn.queued.prepareQueuedOriginReply && currentMessageId
        ? currentMessageId
        : !turn.queued.originatingReplyToId && currentMessageId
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
  const applyReplyToMode = createReplyToModeFilterForChannel(replyToMode, replyToChannel);
  return async (
    payloads: ReplyPayload[],
    options: FollowupDeliveryOptions = {},
  ): Promise<ReplyPayload[]> => {
    const sanitizedPayloads = payloads.flatMap((payload) =>
      (payload.isReasoning === true && options.reasoningPayloadsEnabled !== true) ||
      (payload.isCommentary === true && options.commentaryPayloadsEnabled !== true)
        ? []
        : (normalizeReplyPayload(payload, {
            applyChannelTransforms: false,
            providerNotice: { cfg: params.cfg },
          }) ?? []),
    );
    const resolved: ReplyPayload[] = [];
    for (const incomingPayload of sanitizedPayloads) {
      const taggedPayload = applyReplyTagsToPayload({
        payload: incomingPayload,
        replyToMode,
        currentMessageId: params.currentMessageId,
        implicitReplyToId: params.implicitReplyToId,
        replyThreading:
          params.originatingReplyThreading ??
          (replyToChannel === "slack" &&
          (params.originatingChatType === "direct" || params.originatingChatType === "group")
            ? { implicitCurrentMessage: "allow" }
            : undefined),
      });
      const dedupeParams = {
        payload: applyReplyToMode.preview(
          setReplyPayloadMetadata(taggedPayload, {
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
      const initialPayload = dedupeParams.payload;
      const retarget =
        replyToChannel === "slack" &&
        replyToMode === "first" &&
        params.hasRepliedRef?.value &&
        !isReplyPayloadStatusNotice(initialPayload) &&
        stripImplicitReplyToId(initialPayload) !== initialPayload;
      const withoutImplicitTarget = (payload: ReplyPayload) =>
        setReplyPayloadMetadata(stripImplicitReplyToId(payload), { replyTargetSuppressed: true });
      const normalizeSentMediaUrls = (sentMediaUrls: string[]) =>
        normalizeSentMediaUrlsForDedupe({
          sentMediaUrls,
          normalizeMediaPaths: params.normalizePayload,
        });

      let source = initialPayload;
      if (retarget) {
        const [original] = filterMessagingToolReplyPayload(dedupeParams);
        if (!original) {
          continue;
        }
        const [onFinalRoute] = filterMessagingToolReplyPayload({
          ...dedupeParams,
          payload: withoutImplicitTarget(original),
        });
        if (!onFinalRoute) {
          continue;
        }
        source = copyReplyPayloadMetadata(original, {
          ...onFinalRoute,
          replyToId: original.replyToId,
        });
      }
      const prepared = await filterMessagingToolReplyPayload({
        ...dedupeParams,
        payload: source,
        preparePayload: params.normalizePayload,
        normalizeSentMediaUrls,
      });
      for (const payload of prepared) {
        if (!retarget) {
          if (isRenderablePayload(payload)) {
            resolved.push(applyReplyToMode(payload));
          }
          continue;
        }
        const finalParams = { ...dedupeParams, payload: withoutImplicitTarget(payload) };
        const deliverable =
          payload.mediaUrl || payload.mediaUrls?.length
            ? await filterMessagingToolReplyPayload({ ...finalParams, normalizeSentMediaUrls })
            : filterMessagingToolReplyPayload(finalParams);
        resolved.push(...deliverable.filter(isRenderablePayload).map(applyReplyToMode));
      }
    }
    return resolved;
  };
}

export function resolveFollowupDeliveryPayloads(
  params: FollowupDeliveryRoute & FollowupDeliveryOptions & { payloads: ReplyPayload[] },
): Promise<ReplyPayload[]> {
  return createFollowupPayloadPreparer(params)(params.payloads, params);
}
