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
import { reconcileReplyVoiceMedia } from "./reply-media-dedupe.js";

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
    });
    nextPayloads ??= payloads.slice(0, index);
    nextPayloads.push(reconcileReplyVoiceMedia(nextPayload));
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
    if (params.preparePayload) {
      return params.preparePayload(params.payload).then((payload) => [payload]);
    }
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
  const normalize = params.normalizeSentMediaUrls;
  if (!carried?.length && !params.preparePayload) {
    return normalize ? normalize(sentMediaUrls).then(filterPayload) : filterPayload(sentMediaUrls);
  }
  // A prior input's send can suppress its own generated files only.
  // Resolve the same route and source constraints with or without path expansion.
  const groups = carried?.map((receipt) => {
    const match = resolveMessagingToolPayloadDedupe({
      ...route,
      messagingToolSentTargets: receipt.messagingToolSentTargets,
    });
    return routeMedia(match, receipt.messagingToolSentMediaUrls);
  });
  const sentFiles = ([urls, ...confirmed]: string[][], payload: ReplyPayload) => {
    if (!carried?.length) {
      return urls ?? [];
    }
    const sourceUrls = getReplyPayloadMetadata(payload)?.replyMediaSourceUrls;
    const files = new Set(urls);
    for (const [index, receipt] of carried.entries()) {
      const sources = new Set(receipt.sources.map(normalizeMediaReferenceForComparison));
      for (const file of confirmed[index] ?? []) {
        const key = normalizeMediaReferenceForComparison(file);
        if (
          sources.has(key) ||
          sourceUrls
            ?.get(key)
            ?.some((source) => sources.has(normalizeMediaReferenceForComparison(source)))
        ) {
          files.add(file);
        }
      }
    }
    return [...files];
  };
  const all = groups?.length ? [sentMediaUrls, ...groups] : [sentMediaUrls];
  if (!normalize) {
    return filterPayload(sentFiles(all, params.payload));
  }
  const normalized = async (payload: ReplyPayload) =>
    filterPayload(
      sentFiles(await Promise.all(all.map((urls) => normalize(urls))), payload),
      payload,
    );
  if (!params.preparePayload) {
    return normalized(params.payload);
  }
  const raw = sentFiles(all, params.payload);
  const [unstaged = params.payload] = filterMessagingToolMediaDuplicates({
    payloads: [params.payload],
    sentMediaUrls: raw,
  });
  return params
    .preparePayload(unstaged)
    .then((payload) =>
      payload.mediaUrl || payload.mediaUrls?.length
        ? normalized(payload)
        : filterPayload(raw, payload),
    );
}
