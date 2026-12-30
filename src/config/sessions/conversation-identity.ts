import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString as normalizeText,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeChatType, type ChatType } from "../../channels/chat-type.js";
import { normalizeOptionalAccountId } from "../../routing/account-id.js";
import {
  buildConversationRef,
  normalizeConversationPeerId,
} from "../../routing/conversation-ref.js";
import {
  deliveryContextFromSession,
  sessionDeliveryOrigin,
} from "../../utils/delivery-context.read.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import type { ConversationRouteContext } from "./conversation-route-context.js";
import { buildGroupDisplayName } from "./group-display.js";
import {
  canonicalTelegramGeneralTopicAddress,
  isTelegramGroupDeliveryAddress,
} from "./telegram-general-topic-identity.js";
import type { SessionEntry } from "./types.js";

export type ConversationKind = ChatType;

export type ConversationIdentity = {
  conversationRef: string;
  channel: string;
  accountId: string;
  kind: ConversationKind;
  peerId: string;
  deliveryTarget: string;
  parentConversationRef?: string;
  threadId?: string;
  nativeChannelId?: string;
  nativeDirectUserId?: string;
  label?: string;
  fallbackLabel?: string;
  metadata?: Record<string, unknown>;
};

function normalizeThreadId(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return normalizeText(value);
}

function normalizeKind(value: unknown): ConversationKind {
  return normalizeChatType(typeof value === "string" ? value : undefined) ?? "direct";
}

export function resolveDeliveryConversationKind(
  kind: ConversationKind,
  channel: string | undefined,
  target: string | undefined,
): ConversationKind {
  return kind === "direct" && isTelegramGroupDeliveryAddress(channel, target) ? "group" : kind;
}

export function isInheritedGroupAddress(
  entry: SessionEntry,
  identity: ConversationIdentity,
): boolean {
  return identity.kind === "group" && normalizeKind(entry.chatType) === "direct";
}

function resolvePairedOriginPeerId(params: {
  entry: SessionEntry;
  deliveryContext?: DeliveryContext;
  deliveryTarget: string;
  kind: ConversationKind;
}): string | undefined {
  if (params.kind !== "direct") {
    return undefined;
  }
  const origin = sessionDeliveryOrigin(params.entry);
  const originFrom = normalizeText(origin?.from);
  const originTo = normalizeText(origin?.to);
  const originChannel = normalizeOptionalLowercaseString(origin?.provider);
  const deliveryChannel = normalizeOptionalLowercaseString(params.deliveryContext?.channel);
  if (
    !originFrom ||
    originTo !== params.deliveryTarget ||
    !originChannel ||
    originChannel !== deliveryChannel ||
    normalizeChatType(origin?.chatType) !== params.kind ||
    (normalizeOptionalAccountId(origin?.accountId) ?? "default") !==
      (normalizeOptionalAccountId(params.deliveryContext?.accountId) ?? "default") ||
    normalizeThreadId(origin?.threadId) !== normalizeThreadId(params.deliveryContext?.threadId)
  ) {
    return undefined;
  }
  return originFrom;
}

export function buildConversationIdentity(params: {
  channel?: string;
  accountId?: string;
  kind: ConversationKind;
  peerId?: string;
  deliveryTarget?: string;
  parentConversationRef?: string;
  threadId?: string | number;
  nativeChannelId?: string;
  nativeDirectUserId?: string;
  label?: string;
  metadata?: Record<string, unknown>;
}): ConversationIdentity | null {
  const channel = normalizeOptionalLowercaseString(params.channel);
  const rawPeerId = normalizeText(params.peerId);
  if (!channel || !rawPeerId) {
    return null;
  }
  const routedPeerId = normalizeConversationPeerId(channel, rawPeerId);
  if (!routedPeerId) {
    return null;
  }
  const routedTarget = normalizeText(params.deliveryTarget);
  if (!routedTarget) {
    return null;
  }
  const accountId = normalizeOptionalAccountId(params.accountId) ?? "default";
  const rawParent = normalizeText(params.parentConversationRef);
  const parent = rawParent
    ? rawParent.startsWith("conv_")
      ? rawParent
      : buildConversationRef({
          channel,
          accountId,
          kind: params.kind,
          peerId: normalizeConversationPeerId(channel, rawParent),
        })
    : undefined;
  const threadId = normalizeThreadId(params.threadId);
  // The remote account or endpoint can own a thread namespace. Include that
  // parent in both the public ref and SQLite's unique address so reusing a
  // topic number never reassigns existing session links to another owner.
  const owner = normalizeText(params.metadata?.threadOwnerId);
  const parentConversationRef = owner
    ? buildConversationRef({
        channel,
        accountId,
        kind: params.kind,
        peerId: owner,
        parentConversationRef: parent,
      })
    : parent;
  const general = canonicalTelegramGeneralTopicAddress({
    channel,
    kind: params.kind,
    peerId: routedPeerId,
    deliveryTarget: routedTarget,
    threadId,
    // An owner scopes the reference but does not make General a nested conversation.
    parentConversationRef: parent,
  });
  const peerId = general?.peerId ?? routedPeerId;
  const deliveryTarget = general?.deliveryTarget ?? routedTarget;
  const nativeChannelId = normalizeText(params.nativeChannelId);
  const nativeDirectUserId = normalizeText(params.nativeDirectUserId);
  const label = normalizeText(params.label);
  return {
    conversationRef: buildConversationRef({
      channel,
      accountId,
      kind: params.kind,
      peerId,
      parentConversationRef,
      threadId,
    }),
    channel,
    accountId,
    kind: params.kind,
    peerId,
    deliveryTarget,
    ...(parentConversationRef ? { parentConversationRef } : {}),
    ...(threadId ? { threadId } : {}),
    ...(nativeChannelId ? { nativeChannelId } : {}),
    ...(nativeDirectUserId ? { nativeDirectUserId } : {}),
    ...(label ? { label } : {}),
    ...(params.metadata ? { metadata: params.metadata } : {}),
  };
}

export function resolveLinkedConversationTitle(
  current: ConversationIdentity,
  previous: { label?: string | null; metadata?: Record<string, unknown> | null },
  subject?: string,
) {
  const imported = previous.metadata?.threadSource === "imported";
  // Parent renames can refresh a generated session label. An imported thread
  // keeps its label and source until a name for the thread itself arrives.
  const generated = subject && !imported ? current.fallbackLabel : undefined;
  const label = current.label ?? generated ?? previous.label ?? current.fallbackLabel;
  let metadata = previous.metadata;
  if (imported && current.label) {
    metadata = { ...metadata };
    delete metadata.threadSource;
  }
  return { ...(label ? { label } : {}), ...(metadata ? { metadata } : {}) };
}

export function prepareSessionConversationIdentity(params: {
  entry: SessionEntry;
  previousEntry?: SessionEntry | null;
  routeContext?: ConversationRouteContext | null;
  threadOwnerId?: string | null;
}) {
  const { entry, previousEntry, routeContext, threadOwnerId } = params;
  const identity = conversationIdentityFromSessionEntry(
    entry,
    routeContext ?? (threadOwnerId ? { threadOwnerId } : undefined),
  );
  // A route write can reuse the same session key on another server. Neither
  // the send nor a later projection of the unchanged title names this topic.
  const addressOnly =
    threadOwnerId !== undefined ||
    Boolean(
      identity?.kind === "group" &&
      identity.threadId &&
      entry.topicName &&
      previousEntry?.topicName === entry.topicName &&
      previousEntry.displayName === entry.displayName,
    );
  if (identity && addressOnly) {
    delete identity.label;
    if (entry.subject) {
      delete identity.fallbackLabel;
    }
  }
  const defaultThreadOwner =
    threadOwnerId === null || routeContext?.threadOwnerId === null ? (true as const) : undefined;
  return { identity, addressOnly, defaultThreadOwner };
}

export function conversationIdentityFromSessionEntry(
  entry: SessionEntry,
  routeContext?: ConversationRouteContext | null,
): ConversationIdentity | null {
  const deliveryContext = deliveryContextFromSession(entry);
  const origin = sessionDeliveryOrigin(entry);
  const sessionKind = normalizeKind(entry.chatType);
  const routeTarget = normalizeText(deliveryContext?.to);
  const deliveryTarget =
    routeTarget ?? (sessionKind === "direct" ? normalizeText(origin?.from) : undefined);
  const routeOwnsTarget = Boolean(routeTarget);
  const channel = routeOwnsTarget ? deliveryContext?.channel : normalizeText(origin?.provider);
  const kind = resolveDeliveryConversationKind(sessionKind, channel, deliveryTarget);
  const pairedOriginPeerId = routeTarget
    ? resolvePairedOriginPeerId({
        entry,
        deliveryContext,
        deliveryTarget: routeTarget,
        kind,
      })
    : undefined;
  const threadId = routeOwnsTarget ? deliveryContext?.threadId : origin?.threadId;
  // A group address or a Telegram forum's subject can name the session
  // without naming the topic. Neither should displace a title from an import.
  const generated =
    kind !== "direct" &&
    threadId != null &&
    entry.groupId &&
    !normalizeText(entry.topicName) &&
    !normalizeText(entry.groupChannel) &&
    !normalizeText(entry.space) &&
    (!normalizeText(entry.subject) ||
      (kind === "group" && isTelegramGroupDeliveryAddress(channel, deliveryTarget))) &&
    entry.displayName ===
      buildGroupDisplayName({ provider: channel, subject: entry.subject, key: entry.groupId });
  const identity = buildConversationIdentity({
    channel,
    accountId: routeOwnsTarget ? deliveryContext?.accountId : origin?.accountId,
    kind,
    peerId: routeContext?.peerId ?? pairedOriginPeerId ?? deliveryTarget,
    deliveryTarget,
    threadId,
    ...(routeContext?.threadOwnerId
      ? { metadata: { threadOwnerId: routeContext.threadOwnerId } }
      : {}),
    nativeChannelId: origin?.nativeChannelId,
    nativeDirectUserId: origin?.nativeDirectUserId,
    label: generated ? entry.label : (entry.displayName ?? entry.label),
  });
  if (identity && generated && !identity.label) {
    identity.fallbackLabel = entry.displayName;
  }
  return identity;
}
