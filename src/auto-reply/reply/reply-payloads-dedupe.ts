import path from "node:path";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  currentMessagingToolText,
  getProgressPost,
  normalizeTextForComparison,
} from "../../agents/embedded-agent-helpers/messaging-dedupe.js";
import type { MessagingToolSend } from "../../agents/embedded-agent-messaging.types.js";
import { deliveryRoutesShareConversation } from "../../channels/conversation-resolution.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import { getLoadedChannelPluginForRead } from "../../channels/plugins/registry-loaded.js";
import { normalizeAnyChannelId } from "../../channels/registry.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { collectReplyMediaEntries } from "../../infra/outbound/reply-media-entries.js";
import { hasReplyPayloadContent } from "../../interactive/payload.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { findRewrittenSentMedia } from "../../media/sent-media-digests.js";
import {
  channelRouteTargetsMatchExact,
  stringifyRouteThreadId,
} from "../../plugin-sdk/channel-route.js";
import { normalizeOptionalAccountId } from "../../routing/account-id.js";
import {
  copyReplyPayloadMetadata,
  formatBtwTextForExternalDelivery,
  getReplyPayloadMetadata,
  hasExplicitReplyTarget,
  hasReplyPayloadSpeechContent,
  isRenderablePayload,
  isReplyPayloadTerminalContent,
  type ReplyDeliveryContext,
} from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { normalizeReplyPayload } from "./normalize-reply.js";

type MessagingToolDedupeRouteParams = {
  config?: OpenClawConfig;
  messageProvider?: string;
  messagingToolSentTargets?: MessagingToolSend[];
  originatingTo?: string;
  originatingDeliveryTo?: string;
  originatingThreadId?: string | number;
  replyToId?: string;
  replyToIsExplicit?: boolean;
  replyToCurrent?: boolean;
  replyDelivery?: ReplyDeliveryContext;
  accountId?: string;
};

export async function omitRewrittenSentMedia(sent: {
  messagingToolSentTargets?: MessagingToolSend[];
  messagingToolSentMediaUrls?: string[];
}) {
  const fileName = (url: string) => path.basename(normalizeMediaReferenceForComparison(url));
  const stale = new Set<string>();
  const messagingToolSentTargets: MessagingToolSend[] = [];
  for (const target of sent.messagingToolSentTargets ?? []) {
    const rewritten = await findRewrittenSentMedia(target);
    rewritten.forEach((name) => stale.add(name));
    const mediaUrls = target.mediaUrls?.filter((url) => !rewritten.includes(fileName(url)));
    messagingToolSentTargets.push({ ...target, mediaUrls });
  }
  const sentMediaUrls = sent.messagingToolSentMediaUrls?.filter((url) => !stale.has(fileName(url)));
  return { messagingToolSentTargets, sentMediaUrls };
}

export function filterMessagingToolMediaDuplicates(params: {
  payloads: ReplyPayload[];
  sentMediaUrls: string[];
}): ReplyPayload[] {
  const { payloads, sentMediaUrls } = params;
  if (sentMediaUrls.length === 0) {
    return payloads;
  }
  const sentSet = new Set(sentMediaUrls.map(normalizeMediaReferenceForComparison).filter(Boolean));
  if (sentSet.size === 0) {
    return payloads;
  }

  let nextPayloads: ReplyPayload[] | undefined;
  for (const [index, payload] of payloads.entries()) {
    if (hasEnabledDeliveryOperation(payload)) {
      nextPayloads?.push(payload);
      continue;
    }
    const mediaUrl = payload.mediaUrl;
    const mediaUrls = payload.mediaUrls;
    const sources = getReplyPayloadMetadata(payload)?.replyMediaSourceUrls;
    const wasSent = (url: string): boolean => {
      const reference = normalizeMediaReferenceForComparison(url);
      return (
        sentSet.has(reference) ||
        sources
          ?.get(reference)
          ?.some((source) => sentSet.has(normalizeMediaReferenceForComparison(source))) === true
      );
    };
    const stripSingle = mediaUrl && wasSent(mediaUrl);
    const filteredUrls = mediaUrls?.filter((url) => !wasSent(url));
    const strippedUrls = filteredUrls?.length !== mediaUrls?.length;
    if (!stripSingle && !strippedUrls) {
      nextPayloads?.push(payload);
      continue;
    }

    const nextMediaUrl = stripSingle ? undefined : mediaUrl;
    const nextMediaUrls = strippedUrls ? filteredUrls : mediaUrls;
    const attachments = payload.attachments
      ? collectReplyMediaEntries(payload, [
          ...new Set([...(nextMediaUrls ?? []), ...(nextMediaUrl ? [nextMediaUrl] : [])]),
        ]).map(({ attachment }) => attachment)
      : undefined;
    const nextPayload = copyReplyPayloadMetadata(payload, {
      ...payload,
      mediaUrl: nextMediaUrl,
      mediaUrls: nextMediaUrls?.length ? nextMediaUrls : undefined,
      ...(attachments
        ? {
            attachments: attachments.some(Boolean)
              ? attachments.map((entry) => entry ?? {})
              : undefined,
          }
        : {}),
      ...(payload.audioAsVoice === true && !nextMediaUrl && !nextMediaUrls?.length
        ? { audioAsVoice: undefined }
        : {}),
    });
    nextPayloads ??= payloads.slice(0, index);
    nextPayloads.push(nextPayload);
  }

  return nextPayloads ?? payloads;
}

export function hasEnabledDeliveryOperation(payload: ReplyPayload): boolean {
  const pin = payload.delivery?.pin;
  return pin === true || (typeof pin === "object" && pin.enabled);
}

function normalizeProviderForComparison(value?: string): string | undefined {
  const trimmed = normalizeOptionalString(value);
  return trimmed
    ? normalizeAnyChannelId(trimmed) || normalizeLowercaseStringOrEmpty(trimmed)
    : undefined;
}

function normalizeTargetForDedupe(provider: string, target?: string): string | undefined {
  if (!target) {
    return undefined;
  }
  const normalizer = getLoadedChannelPluginForRead(provider)?.messaging?.normalizeTarget;
  return normalizeOptionalString(normalizer?.(target) ?? target);
}

function resolveOriginThreadIdForPayload(
  params: MessagingToolDedupeRouteParams & { provider: string },
): string | undefined {
  const originThreadId = stringifyRouteThreadId(params.originatingThreadId);
  const replyToId = stringifyRouteThreadId(params.replyToId);
  const resolveReplyTransport = getChannelPlugin(params.provider)?.threading?.resolveReplyTransport;
  if (!params.config || !resolveReplyTransport) {
    return originThreadId;
  }
  const transport = resolveReplyTransport({
    cfg: params.config,
    accountId: params.accountId,
    threadId: originThreadId,
    replyToId,
    replyToIsExplicit: params.replyToIsExplicit,
    replyToCurrent: params.replyToCurrent,
    replyDelivery: params.replyDelivery,
  });
  if (transport?.threadId != null) {
    return stringifyRouteThreadId(transport.threadId) ?? originThreadId;
  }
  if (transport?.threadId === null) {
    return stringifyRouteThreadId(transport.replyToId);
  }
  return originThreadId;
}

export function getMatchingMessagingToolReplyTargets(
  params: MessagingToolDedupeRouteParams,
): MessagingToolSend[] {
  const provider = normalizeProviderForComparison(params.messageProvider);
  if (!provider) {
    return [];
  }
  const originRawTarget = normalizeOptionalString(params.originatingTo);
  const originAccount = normalizeOptionalAccountId(params.accountId);
  const sentTargets = params.messagingToolSentTargets ?? [];
  if (sentTargets.length === 0) {
    return [];
  }
  const originThreadId = resolveOriginThreadIdForPayload({
    ...params,
    provider,
    accountId: originAccount,
  });
  return sentTargets.filter((target) => {
    if (target.partialDelivery) {
      return false;
    }
    const targetProvider = normalizeProviderForComparison(target.provider);
    if (targetProvider && targetProvider !== "message" && targetProvider !== provider) {
      return false;
    }
    const targetAccount = normalizeOptionalAccountId(target.accountId);
    if (originAccount && targetAccount && originAccount !== targetAccount) {
      return false;
    }
    const targetRaw = normalizeOptionalString(target.to);
    const routeAccount = originAccount ?? targetAccount;
    const originTo = normalizeTargetForDedupe(provider, originRawTarget);
    if (!originTo) {
      return false;
    }
    const targetTo = normalizeTargetForDedupe(provider, targetRaw);
    if (!targetTo) {
      return false;
    }
    const originRoute = {
      channel: provider,
      to: originTo,
      accountId: routeAccount,
      threadId: originThreadId,
    };
    const targetRoute = {
      ...originRoute,
      to: targetTo,
      threadId: target.threadId ?? (target.threadImplicit ? originThreadId : undefined),
    };
    if (channelRouteTargetsMatchExact({ left: originRoute, right: targetRoute })) {
      return true;
    }
    const deliveryTo = normalizeTargetForDedupe(provider, params.originatingDeliveryTo);
    if (
      deliveryTo &&
      channelRouteTargetsMatchExact({
        left: { ...originRoute, to: deliveryTo },
        right: targetRoute,
      })
    ) {
      return true;
    }
    const match = getChannelPlugin(provider)?.outbound?.targetsMatchForReplySuppression;
    if (match) {
      return match({
        originTarget: originRoute.to,
        targetKey: targetRoute.to,
        targetThreadId: stringifyRouteThreadId(target.threadId),
      });
    }
    const sameConversation = deliveryRoutesShareConversation({
      channel: provider,
      left: originRoute,
      right: { ...targetRoute, transport: target.threadId != null },
    });
    if (sameConversation !== undefined) {
      return sameConversation;
    }
    if (originRoute.threadId != null || targetRoute.threadId != null) {
      return false;
    }
    return targetRoute.to === originRoute.to;
  });
}

export function resolveMessagingToolPayloadDedupe(
  params: MessagingToolDedupeRouteParams,
  matchingTargets = getMatchingMessagingToolReplyTargets(params),
) {
  const sentTargets = params.messagingToolSentTargets ?? [];
  const matchingRoute = matchingTargets.length > 0;
  const routeSentTexts = matchingTargets.flatMap((target) => {
    const text = currentMessagingToolText(target);
    return text?.trim() ? [text] : [];
  });
  const routeSentMediaUrls = matchingTargets.flatMap(
    (target) => target.mediaUrls?.filter((url) => url.trim()) ?? [],
  );
  const allTargetsMatchRoute = matchingRoute && matchingTargets.length === sentTargets.length;

  return {
    shouldDedupePayloads: matchingRoute || sentTargets.length === 0,
    matchingRoute,
    routeSentTexts,
    routeSentMediaUrls,
    allMediaDelivered: matchingTargets.every(
      (target) => !target.mediaUrls?.length || target.allMediaDelivered,
    ),
    useGlobalSentTextEvidenceFallback:
      allTargetsMatchRoute && routeSentTexts.length === 0 && !matchingTargets.some(getProgressPost),
    useGlobalSentMediaUrlEvidenceFallback: allTargetsMatchRoute && routeSentMediaUrls.length === 0,
  };
}

function isMessagingToolReplyDuplicate(
  payload: ReplyPayload,
  sentTexts: string[],
  matchingRoute: boolean,
): boolean {
  if (!payload.btw?.question.trim()) {
    const text = payload.text?.trim();
    return Boolean(matchingRoute && text && sentTexts.some((sent) => sent.trim() === text));
  }
  const rendered = normalizeTextForComparison(formatBtwTextForExternalDelivery(payload) ?? "");
  return (
    Boolean(rendered) && sentTexts.some((text) => normalizeTextForComparison(text) === rendered)
  );
}

type FilterMessagingToolReplyPayloadParams = Omit<
  MessagingToolDedupeRouteParams,
  "replyToId" | "replyToIsExplicit" | "replyToCurrent" | "replyDelivery"
> & {
  payload: ReplyPayload;
  sentMediaUrls?: string[];
  sentTexts?: string[];
  onDeliveredTerminalDuplicate?: () => void;
};

export function filterMessagingToolReplyPayload(
  params: FilterMessagingToolReplyPayloadParams & {
    normalizeSentMediaUrls: (sentMediaUrls: string[]) => Promise<string[]>;
    preparePayload?: (payload: ReplyPayload) => Promise<ReplyPayload>;
  },
): Promise<ReplyPayload[]>;
export function filterMessagingToolReplyPayload(
  params: FilterMessagingToolReplyPayloadParams,
): ReplyPayload[];
export function filterMessagingToolReplyPayload(
  params: FilterMessagingToolReplyPayloadParams & {
    normalizeSentMediaUrls?: (sentMediaUrls: string[]) => Promise<string[]>;
    preparePayload?: (payload: ReplyPayload) => Promise<ReplyPayload>;
  },
): ReplyPayload[] | Promise<ReplyPayload[]> {
  const metadata = getReplyPayloadMetadata(params.payload);
  const route = {
    ...params,
    replyToId: params.payload.replyToId,
    replyToIsExplicit: hasExplicitReplyTarget(params.payload),
    replyToCurrent: params.payload.replyToCurrent,
    replyDelivery: metadata?.replyDelivery,
  };
  const decision = resolveMessagingToolPayloadDedupe(route);
  if (!decision.shouldDedupePayloads) {
    if (params.preparePayload) {
      return params.preparePayload(params.payload).then((payload) => [payload]);
    }
    const payloads = [params.payload];
    return params.normalizeSentMediaUrls ? Promise.resolve(payloads) : payloads;
  }
  const sentMediaUrls =
    decision.matchingRoute && !decision.useGlobalSentMediaUrlEvidenceFallback
      ? decision.routeSentMediaUrls
      : (params.sentMediaUrls ?? []);
  const sentTexts =
    decision.matchingRoute && !decision.useGlobalSentTextEvidenceFallback
      ? decision.routeSentTexts
      : (params.sentTexts ?? []);
  const filterPayload = (normalizedSentMediaUrls: string[], preparedPayload = params.payload) => {
    const payloads = filterMessagingToolMediaDuplicates({
      payloads: [preparedPayload],
      sentMediaUrls: normalizedSentMediaUrls,
    }).filter(
      (next) =>
        next === params.payload ||
        !decision.allMediaDelivered ||
        isRenderablePayload(next) ||
        next.isError,
    );
    const remaining =
      sentTexts.length === 0
        ? payloads
        : payloads.filter(
            (payload) =>
              !isMessagingToolReplyDuplicate(payload, sentTexts, decision.matchingRoute) ||
              hasReplyPayloadContent(
                { ...payload, text: undefined },
                { extraContent: hasEnabledDeliveryOperation(payload) || payload.location != null },
              ),
          );
    if (
      params.onDeliveredTerminalDuplicate &&
      decision.matchingRoute &&
      remaining.length === 0 &&
      !metadata?.precedingInputAnswer &&
      !hasReplyPayloadSpeechContent(params.payload) &&
      isReplyPayloadTerminalContent(params.payload) &&
      normalizeReplyPayload(params.payload, { applyChannelTransforms: false }) !== null
    ) {
      params.onDeliveredTerminalDuplicate();
    }
    return remaining;
  };
  const normalizeSentMediaUrls = params.normalizeSentMediaUrls;
  if (params.preparePayload && normalizeSentMediaUrls) {
    const [unstaged = params.payload] = filterMessagingToolMediaDuplicates({
      payloads: [params.payload],
      sentMediaUrls,
    });
    return params
      .preparePayload(unstaged)
      .then(async (payload) =>
        filterPayload(
          payload.mediaUrl || payload.mediaUrls?.length
            ? await normalizeSentMediaUrls(sentMediaUrls)
            : sentMediaUrls,
          payload,
        ),
      );
  }
  return normalizeSentMediaUrls
    ? normalizeSentMediaUrls(sentMediaUrls).then(filterPayload)
    : filterPayload(sentMediaUrls);
}
