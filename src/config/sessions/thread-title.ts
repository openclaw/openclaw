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
import type { ConversationRecord } from "./conversation-registry.types.js";
import { telegramDirectTopicPeerId } from "./telegram-general-topic-identity.js";
import type { InternalSessionEntry, SessionEntry } from "./types.js";

export type DirectThreadTitleOwner = {
  channel: string;
  accountId: string;
  peerId: string;
  threadId: string | number;
};

export function threadTitleAddress(route?: string) {
  return route?.split(":", 1)[0];
}

/** Only active, address-only rows need the primary from before the route change. */
export function legacyPrivateThreadAddress(entry: SessionEntry) {
  if (entry.topicNameRoute === null || !mayHavePrivateThreadTitle(entry)) {
    return undefined;
  }
  const route = sessionThreadTitleRoute(entry);
  return route &&
    !route.includes(":") &&
    route === deliveryThreadTitleRoute(entry.delivery) &&
    supportsPrivateThreadTitles(sessionDeliveryChannel(entry))
    ? route
    : undefined;
}

export type ThreadTitlePrimary = Pick<
  ConversationRecord,
  "channel" | "accountId" | "kind" | "target" | "threadId" | "threadOwnerId"
>;

export function primaryThreadTitleRoute(address: string, primary?: ThreadTitlePrimary) {
  if (!primary) {
    return address;
  }
  const route = directThreadTitleRef({ ...primary, peerId: primary.target });
  return primary.kind === "direct" && threadTitleAddress(route) === address ? route : undefined;
}

export function supportsPrivateThreadTitles(channel?: string) {
  return channel === "telegram";
}

export function directThreadTitleRef(
  owner: Partial<DirectThreadTitleOwner> & { threadOwnerId?: string | null },
) {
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
  if (!peerId) {
    return undefined;
  }
  const address = buildConversationRef({ channel, accountId, peerId, threadId, kind: "direct" });
  if (channel !== "telegram" || !owner.threadOwnerId) {
    return address;
  }
  const namespace = buildConversationRef({
    channel,
    accountId,
    peerId: owner.threadOwnerId,
    kind: "direct",
  });
  return `${address}:${namespace}`;
}

// The bot namespace is part of a conversation's parent ref. A lookup by
// the bare ref alone misses every owned conversation at the same address.
export function privateTitleRegistryQuery(owner: Partial<DirectThreadTitleOwner>) {
  const channel = normalizeOptionalLowercaseString(owner.channel);
  const accountId = normalizeOptionalAccountId(owner.accountId);
  const threadId = String(owner.threadId ?? "").trim();
  const peer = telegramDirectTopicPeerId(owner.peerId?.trim() ?? "", threadId);
  if (channel !== "telegram" || !accountId || !peer || !threadId) {
    return undefined;
  }
  return {
    channel,
    threadAddresses: { accountId, threadIds: [threadId], targets: [peer, `telegram:${peer}`] },
  };
}

export type PrivateTitleRegistryQuery = NonNullable<ReturnType<typeof privateTitleRegistryQuery>>;

export function hasConflictingTitleOwner(
  records: readonly ThreadTitlePrimary[],
  address: string,
  selected?: string,
) {
  return records.some((row) => {
    if (row.threadOwnerId === undefined) {
      return false;
    }
    // Thread numbers recur across different peers in the same account.
    const route = primaryThreadTitleRoute(address, row);
    return route !== undefined && route !== selected;
  });
}

// A blank slot is still an owner. Never pick the only *named* bot if
// another bot has taken over the address but has no title yet.
export function uniqueThreadTitleRoute(
  entry: Pick<
    InternalSessionEntry,
    "delivery" | "topicNameRoute" | "topicName" | "otherThreadTitles"
  >,
  address: string,
) {
  const active = sessionThreadTitleRoute(entry);
  let selected = threadTitleAddress(active) === address ? active : undefined;
  for (const route of Object.keys(entry.otherThreadTitles ?? {})) {
    if (threadTitleAddress(route) === address) {
      if (selected) {
        return undefined;
      }
      selected = route;
    }
  }
  return selected;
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
  if (route && route === threadTitleAddress(sessionThreadTitleRoute(entry))) {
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

export function deliveryThreadTitleRoute(
  delivery?: SessionEntry["delivery"],
  threadOwnerId?: string | null,
) {
  const route = deliveryContextFromSession({ delivery });
  return directThreadTitleRef({ ...route, peerId: route?.to, threadOwnerId });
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
