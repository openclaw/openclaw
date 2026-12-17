import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeOptionalAccountId } from "../../routing/account-id.js";
import {
  buildConversationRef,
  normalizeConversationPeerId,
} from "../../routing/conversation-ref.js";
import {
  deliveryContextFromSession,
  sessionDeliveryChannel,
  sessionDeliveryOrigin,
} from "../../utils/delivery-context.read.js";
import { telegramDirectTopicPeerId } from "./telegram-general-topic-identity.js";
import type { SessionEntry } from "./types.js";

export type DirectThreadTitleOwner = {
  channel: string;
  accountId: string;
  peerId: string;
  threadId: string | number;
};

export function supportsPrivateThreadTitles(channel?: string) {
  return channel === "telegram";
}

export function directThreadTitleRef(owner: Partial<DirectThreadTitleOwner>) {
  const channel = normalizeOptionalLowercaseString(owner.channel);
  const accountId = normalizeOptionalAccountId(owner.accountId);
  const peer = normalizeOptionalString(owner.peerId);
  const threadId = owner.threadId != null ? String(owner.threadId).trim() : undefined;
  if (!channel || !accountId || !peer || !threadId) {
    return undefined;
  }
  const peerId =
    channel === "telegram"
      ? telegramDirectTopicPeerId(peer, threadId)
      : normalizeConversationPeerId(channel, peer);
  return peerId
    ? buildConversationRef({ channel, accountId, peerId, threadId, kind: "direct" })
    : undefined;
}

// Older private sessions can have a title before their first recorded origin.
export function mayHavePrivateThreadTitle(entry: Pick<SessionEntry, "chatType" | "delivery">) {
  const kind = entry.chatType ?? sessionDeliveryOrigin(entry)?.chatType;
  return !kind || kind === "direct";
}

export function resolveSessionDeliveryDisplayName(
  entry?: Pick<
    SessionEntry,
    "delivery" | "chatType" | "topicName" | "topicNameRoute" | "displayName"
  >,
  fallback = entry?.displayName,
) {
  const topicName = normalizeOptionalString(entry?.topicName);
  if (!entry || !topicName || !mayHavePrivateThreadTitle(entry)) {
    return fallback;
  }
  // Legacy rows may still have an inbound owner from before a delivery
  // change. Use the same attribution as SDK reads, including unknown owners.
  const privateTitle = supportsPrivateThreadTitles(sessionDeliveryChannel(entry));
  const route = privateTitle ? deliveryThreadTitleRoute(entry.delivery) : undefined;
  if (route && route === sessionThreadTitleRoute(entry)) {
    return topicName;
  }
  // Both displayName and the origin label can mirror the previous title.
  return (privateTitle || entry.topicNameRoute !== undefined) &&
    normalizeOptionalString(fallback) === topicName
    ? undefined
    : fallback;
}

export function deliveryWithoutMirroredTitle(
  entry?: Pick<SessionEntry, "topicName" | "topicNameRoute" | "delivery">,
) {
  const delivery = entry?.delivery;
  if (
    delivery?.kind !== "external" ||
    entry?.topicNameRoute !== undefined ||
    !entry?.topicName ||
    delivery.origin.label !== entry.topicName
  ) {
    return delivery;
  }
  const origin = { ...delivery.origin };
  delete origin.label;
  return { ...delivery, origin };
}

export function deliveryThreadTitleRoute(delivery?: SessionEntry["delivery"]) {
  const route = deliveryContextFromSession({ delivery });
  return directThreadTitleRef({ ...route, peerId: route?.to });
}

export function sessionThreadTitleRoute(
  entry?: Pick<SessionEntry, "topicName" | "topicNameRoute" | "delivery">,
) {
  if (entry?.topicNameRoute !== undefined) {
    return entry.topicNameRoute ?? undefined;
  }
  if (
    !entry?.topicName &&
    !supportsPrivateThreadTitles(deliveryContextFromSession(entry)?.channel)
  ) {
    return undefined;
  }
  const origin = sessionDeliveryOrigin(entry);
  if (entry?.topicName && origin?.threadId != null) {
    return directThreadTitleRef({
      channel: origin.provider,
      accountId: origin.accountId,
      peerId: origin.nativeDirectUserId ?? origin.to,
      threadId: origin.threadId,
    });
  }
  return deliveryThreadTitleRoute(entry?.delivery);
}
