import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeTextForComparison } from "../../agents/embedded-agent-helpers/messaging-dedupe.js";
import type { MessagingToolSend } from "../../agents/embedded-agent-messaging.types.js";
import { deliveryRoutesShareConversation } from "../../channels/conversation-resolution.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import { getLoadedChannelPluginForRead } from "../../channels/plugins/registry-loaded.js";
import { normalizeAnyChannelId } from "../../channels/registry.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { sha256Hex } from "../../infra/crypto-digest.js";
import { hasReplyPayloadContent } from "../../interactive/payload.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
import {
  channelRouteTargetsMatchExact,
  stringifyRouteThreadId,
} from "../../plugin-sdk/channel-route.js";
import { normalizeOptionalAccountId } from "../../routing/account-id.js";
import {
  copyReplyPayloadMetadata,
  formatBtwTextForExternalDelivery,
  getReplyPayloadMetadata,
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
  originatingThreadId?: string | number;
  replyToId?: string;
  replyToIsExplicit?: boolean;
  replyToCurrent?: boolean;
  replyDelivery?: ReplyDeliveryContext;
  accountId?: string;
};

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
    // Delivery operations apply to the message created by this payload. Keep
    // its content intact so dedupe cannot silently skip the operation.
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
    const nextPayload = copyReplyPayloadMetadata(payload, {
      ...payload,
      mediaUrl: nextMediaUrl,
      mediaUrls: nextMediaUrls?.length ? nextMediaUrls : undefined,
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
  // Implicit replies can leave the inbound thread; dedupe must use the same transport as delivery.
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
  // An explicit null means the provider transports its conversation thread
  // through replyToId. Undefined reply ids remain native message references.
  if (transport?.threadId === null) {
    return stringifyRouteThreadId(transport.replyToId);
  }
  return originThreadId;
}

function getMatchingMessagingToolReplyTargets(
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
      // The origin is inbound; the message-tool send goes where its explicit thread says.
      right: { ...targetRoute, transport: target.threadId != null },
    });
    if (sameConversation !== undefined) {
      return sameConversation;
    }
    // Without a channel resolver, a structured thread id on either side means
    // distinct conversations; channel-only matching would suppress a real reply.
    if (originRoute.threadId != null || targetRoute.threadId != null) {
      return false;
    }
    return targetRoute.to === originRoute.to;
  });
}

export function resolveMessagingToolPayloadDedupe(params: MessagingToolDedupeRouteParams) {
  const sentTargets = params.messagingToolSentTargets ?? [];
  const matchingTargets = getMatchingMessagingToolReplyTargets(params);
  const matchingRoute = matchingTargets.length > 0;
  const routeSentTexts = matchingTargets.flatMap((target) =>
    target.text?.trim() ? [target.text] : [],
  );
  const routeSentMediaUrls = matchingTargets.flatMap(
    (target) => target.mediaUrls?.filter((url) => url.trim()) ?? [],
  );
  // A producer that had to drop a sent body to stay inside a retention budget
  // exports its comparison digest in place of the text, so this route can still
  // recognize an exact repeat of content it already delivered.
  const routeSentTextDigests = matchingTargets.flatMap((target) =>
    target.textComparisonDigest?.trim() ? [target.textComparisonDigest] : [],
  );
  const allTargetsMatchRoute = matchingRoute && matchingTargets.length === sentTargets.length;

  return {
    shouldDedupePayloads: matchingRoute || sentTargets.length === 0,
    matchingRoute,
    routeSentTexts,
    routeSentTextDigests,
    routeSentMediaUrls,
    useGlobalSentTextEvidenceFallback:
      allTargetsMatchRoute && routeSentTexts.length === 0 && routeSentTextDigests.length === 0,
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
  // A repeated answer alone cannot prove that a different side question was delivered.
  const renderedText = formatBtwTextForExternalDelivery(payload) ?? "";
  const rendered = normalizeTextForComparison(renderedText);
  return (
    Boolean(rendered) &&
    (sentTexts.some((text) => normalizeTextForComparison(text) === rendered) ||
      // A dropped body's digest proves only an exact rendered repeat, never
      // the wider normalization available while the original text is retained.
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

/** Applies route-scoped media and text dedupe in the same order for every reply owner. */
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
  const decision = resolveMessagingToolPayloadDedupe({
    ...params,
    replyToId: params.payload.replyToId,
    replyToIsExplicit: Boolean(
      metadata?.replyToIdExplicit || params.payload.replyToTag || params.payload.replyToCurrent,
    ),
    replyToCurrent: params.payload.replyToCurrent,
    replyDelivery: metadata?.replyDelivery,
  });
  if (!decision.shouldDedupePayloads) {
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
  const sentTextDigests =
    decision.matchingRoute && !decision.useGlobalSentTextEvidenceFallback
      ? decision.routeSentTextDigests
      : [];
  const filterPayload = (normalizedSentMediaUrls: string[]) => {
    const payloads = filterMessagingToolMediaDuplicates({
      payloads: [params.payload],
      sentMediaUrls: normalizedSentMediaUrls,
    });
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
      isReplyPayloadTerminalContent(params.payload) &&
      normalizeReplyPayload(params.payload, { applyChannelTransforms: false }) !== null
    ) {
      params.onDeliveredTerminalDuplicate();
    }
    return remaining;
  };
  return params.normalizeSentMediaUrls
    ? params.normalizeSentMediaUrls(sentMediaUrls).then(filterPayload)
    : filterPayload(sentMediaUrls);
}
