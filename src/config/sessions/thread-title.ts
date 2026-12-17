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

export function resolveSessionDeliveryDisplayName(
  entry?: Pick<
    SessionEntry,
    "delivery" | "chatType" | "topicName" | "topicNameRoute" | "displayName"
  >,
) {
  const topicName = normalizeOptionalString(entry?.topicName);
  if (!entry || !topicName || entry.chatType === "group" || entry.chatType === "channel") {
    return entry?.displayName;
  }
  const channel = sessionDeliveryChannel(entry);
  const privateTitle = supportsPrivateThreadTitles(channel);
  const origin = sessionDeliveryOrigin(entry);
  // SDK writes may lack inbound metadata. A recorded owner takes precedence
  // over the origin, and null means that no destination may claim the title.
  if (
    privateTitle &&
    (entry.topicNameRoute === undefined
      ? origin?.provider === channel && origin?.chatType === "direct" && origin.threadId != null
      : entry.topicNameRoute !== null &&
        entry.topicNameRoute === deliveryThreadTitleRoute(entry.delivery))
  ) {
    return topicName;
  }
  // Reply initialization mirrors ThreadLabel into displayName. Every title
  // reader, including transcript fallback, must discard the same stale copy.
  return (privateTitle || entry.topicNameRoute !== undefined) &&
    normalizeOptionalString(entry.displayName) === topicName
    ? undefined
    : entry.displayName;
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
