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
import { sha256Hex } from "../../infra/crypto-digest.js";
import { hasReplyPayloadContent } from "../../interactive/payload.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import { findRewrittenSentMedia, findUnchangedSentMedia } from "../../media/sent-media-digests.js";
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
  setReplyPayloadMetadata,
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

type SentMedia = {
  messagingToolSentTargets?: MessagingToolSend[];
  messagingToolSentMediaUrls?: string[];
};

export async function omitRewrittenSentMedia(sent: SentMedia, payloads?: readonly ReplyPayload[]) {
  // A retry may replace a file after an earlier answer closed. Check every
  // input at the same delivery boundary, including synchronous queued replies.
  for (const payload of payloads ?? []) {
    const metadata = getReplyPayloadMetadata(payload);
    const prior = metadata?.precedingInputSends;
    if (prior && (payload.mediaUrl || payload.mediaUrls?.length)) {
      const unchanged = await unchangedMedia({
        messagingToolSentTargets: prior.messagingToolSentTargets,
        messagingToolSentMediaUrls: prior.sentMediaUrls,
      });
      setReplyPayloadMetadata(payload, { precedingInputSends: { ...prior, ...unchanged } });
    }
    if (metadata?.carriedMediaSends?.length) {
      const carriedMediaSends = [];
      for (const receipt of metadata.carriedMediaSends) {
        const unchanged = await unchangedMedia(receipt);
        carriedMediaSends.push({
          sources: receipt.sources,
          messagingToolSentTargets: unchanged.messagingToolSentTargets,
          messagingToolSentMediaUrls: unchanged.sentMediaUrls ?? [],
        });
      }
      setReplyPayloadMetadata(payload, { carriedMediaSends });
    }
  }
  return unchangedMedia(sent);
}

async function unchangedMedia(sent: SentMedia) {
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
    const stripSingle = mediaUrl && sentSet.has(normalizeMediaReferenceForComparison(mediaUrl));

    const filteredUrls = mediaUrls?.filter(
      (url) => !sentSet.has(normalizeMediaReferenceForComparison(url)),
    );
    const strippedUrls = filteredUrls?.length !== mediaUrls?.length;
    if (!stripSingle && !strippedUrls) {
      nextPayloads?.push(payload);
      continue;
    }

    const nextMediaUrl = stripSingle ? undefined : mediaUrl;
    const nextMediaUrls = strippedUrls ? filteredUrls : mediaUrls;
    // Tool-derived voice delivery belongs to the surviving files. An
    // assistant's own voice directive has no tool URL restriction.
    const metadata = getReplyPayloadMetadata(payload);
    const voiceUrls = metadata?.toolVoiceMediaUrls;
    const hasVoice = (url: string) =>
      voiceUrls?.includes(url) ||
      metadata?.replyMediaSourceUrls
        ?.get(normalizeMediaReferenceForComparison(url))
        ?.some((source) => voiceUrls?.includes(source));
    const keepVoice = voiceUrls?.length
      ? (nextMediaUrl && hasVoice(nextMediaUrl)) || nextMediaUrls?.some(hasVoice)
      : nextMediaUrl || nextMediaUrls?.length;
    const nextPayload = copyReplyPayloadMetadata(payload, {
      ...payload,
      mediaUrl: nextMediaUrl,
      mediaUrls: nextMediaUrls?.length ? nextMediaUrls : undefined,
      ...(payload.audioAsVoice === true && !keepVoice ? { audioAsVoice: undefined } : {}),
    });
    nextPayloads ??= payloads.slice(0, index);
    nextPayloads.push(nextPayload);
  }

  return nextPayloads ?? payloads;
}

export async function omitUnchangedSentMedia(
  payload: ReplyPayload,
  sends: MessagingToolSend[],
): Promise<ReplyPayload> {
  if (payload.attachments?.length) {
    return payload;
  }
  const withoutSent = (sentMediaUrls: string[]) =>
    filterMessagingToolMediaDuplicates({ payloads: [payload], sentMediaUrls })[0] ?? payload;
  if (withoutSent(sends.flatMap((sent) => sent.mediaUrls ?? [])) === payload) {
    return payload;
  }
  const proven: string[] = [];
  for (const sent of sends) {
    const unchanged = await findUnchangedSentMedia(sent);
    for (const url of sent.mediaUrls ?? []) {
      const reference = normalizeMediaReferenceForComparison(url);
      if (!/^https?:/iu.test(reference) && unchanged.has(path.basename(reference))) {
        proven.push(url);
      }
    }
  }
  return withoutSent(proven);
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
  const routeSentTextDigests = matchingTargets.flatMap((target) =>
    currentMessagingToolText(target) === undefined && target.textComparisonDigest?.trim()
      ? [target.textComparisonDigest]
      : [],
  );
  const allTargetsMatchRoute = matchingRoute && matchingTargets.length === sentTargets.length;

  return {
    shouldDedupePayloads: matchingRoute || sentTargets.length === 0,
    matchingRoute,
    routeSentTexts,
    routeSentTextDigests,
    routeSentMediaUrls,
    allMediaDelivered: matchingTargets.every(
      (target) => !target.mediaUrls?.length || target.allMediaDelivered,
    ),
    useGlobalSentTextEvidenceFallback:
      allTargetsMatchRoute &&
      routeSentTexts.length === 0 &&
      routeSentTextDigests.length === 0 &&
      !matchingTargets.some(getProgressPost),
    useGlobalSentMediaUrlEvidenceFallback: allTargetsMatchRoute && routeSentMediaUrls.length === 0,
  };
}

/**
 * Exact-repeat match against the digests a bounded producer exported in place
 * of texts it dropped. Keep main's exact-repeat-only, matching-route contract;
 * a digest must never suppress a merely similar reply.
 */
export function matchesSentTextDigest(text: string, sentTextDigests: string[]): boolean {
  if (sentTextDigests.length === 0) {
    return false;
  }
  const trimmed = text.trim();
  return trimmed.length > 0 && sentTextDigests.includes(sha256Hex(trimmed));
}

function isMessagingToolReplyDuplicate(
  payload: ReplyPayload,
  sentTexts: string[],
  matchingRoute: boolean,
  sentTextDigests: string[],
): boolean {
  if (!payload.btw?.question.trim()) {
    const text = payload.text?.trim();
    return (
      Boolean(matchingRoute && text && sentTexts.some((sentText) => sentText.trim() === text)) ||
      Boolean(matchingRoute && text && matchesSentTextDigest(text, sentTextDigests))
    );
  }
  const renderedText = formatBtwTextForExternalDelivery(payload) ?? "";
  const rendered = normalizeTextForComparison(renderedText);
  return (
    Boolean(rendered) &&
    (sentTexts.some((text) => normalizeTextForComparison(text) === rendered) ||
      (matchingRoute && matchesSentTextDigest(renderedText, sentTextDigests)))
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
  },
): Promise<ReplyPayload[]>;
export function filterMessagingToolReplyPayload(
  params: FilterMessagingToolReplyPayloadParams,
): ReplyPayload[];
export function filterMessagingToolReplyPayload(
  params: FilterMessagingToolReplyPayloadParams & {
    normalizeSentMediaUrls?: (sentMediaUrls: string[]) => Promise<string[]>;
  },
): ReplyPayload[] | Promise<ReplyPayload[]> {
  const metadata = getReplyPayloadMetadata(params.payload);
  const sent = metadata?.precedingInputSends ?? params;
  const route = {
    ...params,
    messagingToolSentTargets: sent.messagingToolSentTargets,
    replyToId: params.payload.replyToId,
    replyToIsExplicit: hasExplicitReplyTarget(params.payload),
    replyToCurrent: params.payload.replyToCurrent,
    replyDelivery: metadata?.replyDelivery,
  };
  const decision = resolveMessagingToolPayloadDedupe(route);
  const carried = metadata?.carriedMediaSends;
  if (!decision.shouldDedupePayloads && !carried?.length) {
    const payloads = [params.payload];
    return params.normalizeSentMediaUrls ? Promise.resolve(payloads) : payloads;
  }
  const routeMedia = (match: typeof decision, urls?: string[]) =>
    !match.shouldDedupePayloads
      ? []
      : match.matchingRoute && !match.useGlobalSentMediaUrlEvidenceFallback
        ? match.routeSentMediaUrls
        : (urls ?? []);
  const sentMediaUrls = routeMedia(decision, sent.sentMediaUrls);
  const sentTexts = !decision.shouldDedupePayloads
    ? []
    : decision.matchingRoute && !decision.useGlobalSentTextEvidenceFallback
      ? decision.routeSentTexts
      : (sent.sentTexts ?? []);
  const sentTextDigests =
    decision.matchingRoute && !decision.useGlobalSentTextEvidenceFallback
      ? decision.routeSentTextDigests
      : [];
  const filterPayload = (normalizedSentMediaUrls: string[]) => {
    const payloads = filterMessagingToolMediaDuplicates({
      payloads: [params.payload],
      sentMediaUrls: normalizedSentMediaUrls,
    }).filter(
      (next) =>
        next === params.payload ||
        !decision.allMediaDelivered ||
        isRenderablePayload(next) ||
        next.isError,
    );
    const remaining =
      sentTexts.length === 0 && sentTextDigests.length === 0
        ? payloads
        : payloads.filter(
            (payload) =>
              !isMessagingToolReplyDuplicate(
                payload,
                sentTexts,
                decision.matchingRoute,
                sentTextDigests,
              ) ||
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
  const normalize = params.normalizeSentMediaUrls;
  if (!carried?.length) {
    return normalize ? normalize(sentMediaUrls).then(filterPayload) : filterPayload(sentMediaUrls);
  }
  // A prior input's send can suppress its own generated files only.
  // Resolve the same route and source constraints with or without path expansion.
  const groups = carried.map((receipt) => {
    const match = resolveMessagingToolPayloadDedupe({
      ...route,
      messagingToolSentTargets: receipt.messagingToolSentTargets,
    });
    return routeMedia(match, receipt.messagingToolSentMediaUrls);
  });
  const filterGroups = ([urls, ...confirmed]: string[][]) => {
    const files = new Set(urls);
    for (const [index, receipt] of carried.entries()) {
      const sources = new Set(receipt.sources.map(normalizeMediaReferenceForComparison));
      for (const file of confirmed[index] ?? []) {
        const key = normalizeMediaReferenceForComparison(file);
        if (
          sources.has(key) ||
          metadata?.replyMediaSourceUrls
            ?.get(key)
            ?.some((source) => sources.has(normalizeMediaReferenceForComparison(source)))
        ) {
          files.add(file);
        }
      }
    }
    return filterPayload([...files]);
  };
  const all = [sentMediaUrls, ...groups];
  return normalize
    ? Promise.all(all.map((urls) => normalize(urls))).then(filterGroups)
    : filterGroups(all);
}
