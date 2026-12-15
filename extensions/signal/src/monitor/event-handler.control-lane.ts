import type { ChannelInboundMediaInput } from "openclaw/plugin-sdk/channel-inbound";
import type {
  ChannelIngressContextBinding,
  ResolvedChannelMessageIngress,
} from "openclaw/plugin-sdk/channel-ingress-runtime";
import {
  listChatCommands,
  maybeResolveTextAlias,
  normalizeCommandBody,
} from "openclaw/plugin-sdk/command-auth-native";
import { isAbortRequestText } from "openclaw/plugin-sdk/command-primitives-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatSignalSenderAliasIds, type SignalSender } from "../identity.js";
import type { SignalIngressLifecycle } from "./event-handler.types.js";

export type SignalInboundEntry = {
  cfg: OpenClawConfig;
  sender: SignalSender;
  senderName: string;
  senderDisplay: string;
  senderRecipient: string;
  senderPeerId: string;
  groupId?: string;
  groupName?: string;
  isGroup: boolean;
  bodyText: string;
  nativeReplyBody?: string;
  commandBody: string;
  timestamp?: number;
  messageId?: string;
  replyToId?: string;
  isBatched?: boolean;
  media?: ChannelInboundMediaInput[];
  commandAuthorized: boolean;
  canDetectMention?: boolean;
  wasMentioned?: boolean;
  replyToBody?: string;
  replyToSender?: string;
  replyToIsQuote?: boolean;
  historyImageQuotes?: Array<{ messageId: string; sender: SignalSender }>;
  turnAdoptionLifecycle?: SignalIngressLifecycle;
  channelIngress?: readonly ResolvedChannelMessageIngress[];
  resolveChannelIngress: (
    contextBinding: ChannelIngressContextBinding,
  ) => Promise<ResolvedChannelMessageIngress>;
  cancelledQueuedCount?: number;
};

type TrackedSignalInboundLane = {
  conversationKey: string;
  inboundKey: string;
};

const SIGNAL_ACTIVE_RUN_CONTROL_COMMAND_KEYS = new Set([
  "approve",
  "commands",
  "context",
  "help",
  "status",
  "steer",
  "tasks",
  "tools",
  "whoami",
]);

function resolveSignalConversationId(entry: SignalInboundEntry): string | null {
  const conversationId = entry.isGroup ? entry.groupId : entry.senderPeerId;
  return conversationId?.trim() || null;
}

export function resolveSignalInboundDebounceKey(
  accountId: string,
  entry: SignalInboundEntry,
): string | null {
  const conversationId = resolveSignalConversationId(entry);
  if (!conversationId || !entry.senderPeerId) {
    return null;
  }
  // Messages with different sender id sets never share a batch, so each keeps its own tool policy.
  const senderIds = [entry.senderPeerId, ...(formatSignalSenderAliasIds(entry.sender) ?? [])];
  return `signal:${accountId}:${conversationId}:${senderIds.join(",")}`;
}

function resolveSignalInboundConversationKey(
  accountId: string,
  entry: SignalInboundEntry,
): string | null {
  const conversationId = resolveSignalConversationId(entry);
  return conversationId ? `signal:${accountId}:${conversationId}` : null;
}

export function isSignalActiveRunControlText(text: string): boolean {
  if (isAbortRequestText(text)) {
    return true;
  }
  const normalizedBody = normalizeCommandBody(text);
  const alias = maybeResolveTextAlias(normalizedBody);
  if (!alias) {
    return false;
  }
  const command = listChatCommands().find((entry) =>
    entry.textAliases.some((candidate) => candidate.trim().toLowerCase() === alias),
  );
  if (command?.key === "queue") {
    return normalizedBody.slice(alias.length).trim() === "";
  }
  return command ? SIGNAL_ACTIVE_RUN_CONTROL_COMMAND_KEYS.has(command.key) : false;
}

export function resolveSignalControlLaneKey(
  accountId: string,
  entry: SignalInboundEntry,
): string | null {
  if (!entry.commandAuthorized || !isSignalActiveRunControlText(entry.commandBody)) {
    return null;
  }
  const conversationId = resolveSignalConversationId(entry);
  return conversationId ? `signal:${accountId}:${conversationId}:control` : null;
}

export function createSignalPendingInboundRegistry(accountId: string) {
  const trackedEntries = new Map<SignalInboundEntry, TrackedSignalInboundLane>();

  const track = (entry: SignalInboundEntry) => {
    const conversationKey = resolveSignalInboundConversationKey(accountId, entry);
    const inboundKey = resolveSignalInboundDebounceKey(accountId, entry);
    if (!conversationKey || !inboundKey) {
      return;
    }
    trackedEntries.set(entry, { conversationKey, inboundKey });
  };

  const complete = (entries: SignalInboundEntry[]) => {
    for (const entry of entries) {
      trackedEntries.delete(entry);
    }
  };

  let cancelledCount = 0;
  const cancelled = (entries: SignalInboundEntry[]) => {
    cancelledCount += entries.length;
    complete(entries);
  };

  const cancelPendingOnAbort = (
    entry: SignalInboundEntry,
    cancelKey: (key: string) => boolean,
  ): number => {
    if (!entry.commandAuthorized || !isAbortRequestText(entry.commandBody)) {
      return 0;
    }
    const conversationKey = resolveSignalInboundConversationKey(accountId, entry);
    if (!conversationKey) {
      return 0;
    }
    const inboundKeys = new Set<string>();
    for (const tracked of trackedEntries.values()) {
      if (tracked.conversationKey === conversationKey) {
        inboundKeys.add(tracked.inboundKey);
      }
    }
    cancelledCount = 0;
    for (const inboundKey of inboundKeys) {
      cancelKey(inboundKey);
    }
    return cancelledCount;
  };

  return { track, complete, cancelled, cancelPendingOnAbort };
}
