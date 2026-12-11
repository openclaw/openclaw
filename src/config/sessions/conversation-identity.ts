import { isValidAgentId } from "@openclaw/normalization-core/agent-id";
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
import { canonicalTelegramGeneralTopicAddress } from "./telegram-general-topic-identity.js";
import type { SessionEntry } from "./types.js";

export type ConversationKind = ChatType;

/** Stable transport address independent from the local session holding model context. */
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
  if (kind !== "direct" || channel?.toLowerCase() !== "telegram" || !target) {
    return kind;
  }
  const [, prefix, peer] =
    /^((?:[a-z0-9_-]+:\s*)*?)(-?\d+|@[a-z0-9_]+)(?::(?:topic:)?\d+)?$/iu.exec(target) ?? [];
  if (prefix === undefined || !peer) {
    return kind;
  }
  const qualifiers = prefix.toLowerCase().split(/:\s*/u);
  const accounts = qualifiers.filter(
    (part) => part && part !== "telegram" && part !== "tg" && part !== "group",
  );
  if (accounts.length > 1 || (accounts.length === 1 && !isValidAgentId(accounts[0]))) {
    return kind;
  }
  return peer.startsWith("-") || qualifiers.includes("group") ? "group" : kind;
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

/** Builds one stable transport address from authoritative channel route facts. */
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
  // A normalized peer id identifies a conversation but is not necessarily a
  // routable transport address. Exact-address tools require authoritative egress facts.
  const routedTarget = normalizeText(params.deliveryTarget);
  if (!routedTarget) {
    return null;
  }
  const accountId = normalizeOptionalAccountId(params.accountId) ?? "default";
  const rawParent = normalizeText(params.parentConversationRef);
  const parentConversationRef = rawParent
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
  const general = canonicalTelegramGeneralTopicAddress({
    channel,
    kind: params.kind,
    peerId: routedPeerId,
    deliveryTarget: routedTarget,
    threadId,
    parentConversationRef,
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

/** Derives a transport address from the canonical route snapshot persisted on a session. */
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
  // Outbound routes can use an alias for delivery while `origin.from` carries
  // the canonical peer. Trust it only when both snapshots are fully paired.
  const pairedOriginPeerId = routeTarget
    ? resolvePairedOriginPeerId({
        entry,
        deliveryContext,
        deliveryTarget: routeTarget,
        kind,
      })
    : undefined;
  return buildConversationIdentity({
    channel,
    accountId: routeOwnsTarget ? deliveryContext?.accountId : origin?.accountId,
    kind,
    // Native ids remain descriptive metadata and cannot redirect a stored conversation ref.
    peerId: routeContext?.peerId ?? pairedOriginPeerId ?? deliveryTarget,
    deliveryTarget,
    threadId: routeOwnsTarget ? deliveryContext?.threadId : origin?.threadId,
    nativeChannelId: origin?.nativeChannelId,
    nativeDirectUserId: origin?.nativeDirectUserId,
    label: entry.displayName ?? entry.label,
  });
}
