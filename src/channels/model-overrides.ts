import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import type { MsgContext } from "../auto-reply/templating.js";
import type { GroupKeyResolution, SessionEntry } from "../config/sessions/types.js";
import type { ChannelModelByChannelConfig } from "../config/types.channels.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  parseRawSessionConversationRef,
  parseSessionDeliveryRoute,
  parseThreadSessionSuffix,
} from "../sessions/session-key-utils.js";
import { sessionDeliveryChannel, sessionDeliveryOrigin } from "../utils/delivery-context.read.js";
import { normalizeMessageChannel } from "../utils/message-channel.js";
import {
  buildChannelKeyCandidates,
  normalizeChannelSlug,
  resolveChannelEntryMatchWithFallback,
  type ChannelMatchSource,
} from "./channel-config.js";
import { normalizeChatType } from "./chat-type.js";
import { getChannelPlugin } from "./plugins/registry.js";
import {
  resolveSessionConversation,
  resolveSessionConversationRef,
} from "./plugins/session-conversation.js";

type ChannelModelOverride = {
  channel: string;
  model: string;
  matchKey?: string;
  matchSource?: ChannelMatchSource;
};

type ChannelModelOverrideParams = {
  cfg: OpenClawConfig;
  channel?: string | null;
  groupId?: string | null;
  groupChatType?: string | null;
  groupChannel?: string | null;
  groupSubject?: string | null;
  parentSessionKey?: string | null;
  directUserIds?: (string | null | undefined)[];
};

function resolveProviderEntry(
  modelByChannel: ChannelModelByChannelConfig | undefined,
  channel: string,
): Record<string, string> | undefined {
  const normalized = normalizeMessageChannel(channel) ?? "";
  return (
    modelByChannel?.[normalized] ??
    modelByChannel?.[
      Object.keys(modelByChannel).find((key) => {
        const normalizedKey = normalizeMessageChannel(key) ?? "";
        return normalizedKey === normalized;
      }) ?? ""
    ]
  );
}

function buildChannelCandidates(
  params: Pick<
    ChannelModelOverrideParams,
    "channel" | "groupId" | "groupChatType" | "groupChannel" | "groupSubject" | "parentSessionKey"
  >,
): { keys: string[]; parentKeys: string[] } {
  const normalizedChannel = normalizeMessageChannel(params.channel);
  const groupId = normalizeOptionalString(params.groupId);
  const rawParentConversation = parseRawSessionConversationRef(params.parentSessionKey);
  const channelPlugin = normalizedChannel ? getChannelPlugin(normalizedChannel) : undefined;
  const parentOverrideFallbacks =
    channelPlugin?.conversationBindings?.buildModelOverrideParentCandidates?.({
      parentConversationId: rawParentConversation?.rawId,
    }) ?? [];
  const sessionConversation = resolveSessionConversationRef(params.parentSessionKey, {
    // Bundled parsing is only a fallback when the loaded plugin did not provide candidates.
    bundledFallback: parentOverrideFallbacks.length === 0,
  });
  const groupConversationKind =
    normalizeChatType(params.groupChatType ?? undefined) === "channel" ||
    sessionConversation?.kind === "channel"
      ? "channel"
      : "group";
  const groupConversation = resolveSessionConversation({
    channel: normalizedChannel ?? "",
    kind: groupConversationKind,
    rawId: groupId ?? "",
  });
  const groupChannel = normalizeOptionalString(params.groupChannel);
  const groupSubject = normalizeOptionalString(params.groupSubject);
  const channelBare = groupChannel ? groupChannel.replace(/^#/, "") : undefined;
  const subjectBare = groupSubject ? groupSubject.replace(/^#/, "") : undefined;
  const channelSlug = channelBare ? normalizeChannelSlug(channelBare) : undefined;
  const subjectSlug = subjectBare ? normalizeChannelSlug(subjectBare) : undefined;

  return {
    keys: buildChannelKeyCandidates(
      groupId,
      sessionConversation?.rawId,
      ...(groupConversation?.parentConversationCandidates ?? []),
      ...(sessionConversation?.parentConversationCandidates ?? []),
      ...parentOverrideFallbacks,
    ),
    parentKeys: buildChannelKeyCandidates(
      groupChannel,
      channelBare,
      channelSlug,
      groupSubject,
      subjectBare,
      subjectSlug,
    ),
  };
}

function buildGenericParentOverrideCandidates(sessionKey: string | null | undefined): string[] {
  const raw = parseRawSessionConversationRef(sessionKey);
  if (!raw) {
    return [];
  }
  const { baseSessionKey, threadId } = parseThreadSessionSuffix(raw.rawId);
  return buildChannelKeyCandidates(threadId ? baseSessionKey : raw.rawId);
}

function expandPeerIds(
  ids: (string | null | undefined)[],
  channel: string,
): (string | null | undefined)[] {
  const channelPrefix = channel.toLowerCase() + ":";
  const expanded: (string | null | undefined)[] = [];
  for (const id of ids) {
    if (id != null) {
      expanded.push(id);
      if (id.toLowerCase().startsWith(channelPrefix)) {
        expanded.push(id.slice(channelPrefix.length));
      }
    }
  }
  return expanded;
}

export function resolveSessionChannelModelOverride(params: {
  cfg: OpenClawConfig;
  sessionEntry: SessionEntry;
  sessionKey?: string;
  ctx?: MsgContext;
  groupResolution?: GroupKeyResolution;
  channel?: string;
}) {
  const { cfg, ctx, sessionEntry: entry } = params;
  const route = params.sessionKey ? parseSessionDeliveryRoute(params.sessionKey) : undefined;
  const saved = sessionDeliveryChannel(entry);
  const live = params.channel ?? ctx?.OriginatingChannel ?? ctx?.Provider ?? ctx?.Surface;
  const channel =
    params.groupResolution?.channel ??
    (ctx?.CommandTurn?.kind === "native" ? live : (saved ?? route?.channel ?? live));
  const origin =
    saved && normalizeMessageChannel(saved) === normalizeMessageChannel(channel)
      ? sessionDeliveryOrigin(entry)
      : undefined;
  return resolveChannelModelOverride({
    cfg,
    channel,
    groupId: params.groupResolution?.id ?? entry.groupId ?? route?.peerId,
    groupChatType: entry.chatType ?? ctx?.ChatType ?? route?.peerKind,
    groupChannel: entry.groupChannel ?? ctx?.GroupChannel,
    groupSubject: entry.subject ?? ctx?.GroupSubject,
    parentSessionKey: ctx?.ModelParentSessionKey ?? ctx?.ParentSessionKey ?? entry.parentSessionKey,
    directUserIds: [
      origin?.nativeDirectUserId,
      origin?.from,
      origin?.to,
      ctx?.OriginatingTo,
      ctx?.From,
      ctx?.SenderId,
    ],
  });
}

export function resolveChannelModelOverride(
  params: ChannelModelOverrideParams,
): ChannelModelOverride | null {
  const channel = normalizeOptionalString(params.channel);
  if (!channel) {
    return null;
  }
  const modelByChannel = params.cfg.channels?.modelByChannel;
  if (!modelByChannel) {
    return null;
  }
  const providerEntries = resolveProviderEntry(modelByChannel, channel);
  if (!providerEntries) {
    return null;
  }
  const resolveMatch = (keys: string[], parentKeys: string[] = []): ChannelModelOverride | null => {
    const match = resolveChannelEntryMatchWithFallback({
      entries: providerEntries,
      keys,
      parentKeys,
      wildcardKey: "*",
      normalizeKey: (value) => normalizeOptionalLowercaseString(value) ?? "",
    });
    const model = normalizeOptionalString(match.entry ?? match.wildcardEntry);
    return model
      ? {
          channel: normalizeMessageChannel(channel) ?? "",
          model,
          matchKey: match.matchKey,
          matchSource: match.matchSource,
        }
      : null;
  };

  if (providerEntries["*"] && Object.keys(providerEntries).length === 1) {
    return resolveMatch([]);
  }
  if (normalizeChatType(params.groupChatType ?? undefined) === "direct") {
    const directKeys = buildChannelKeyCandidates(
      params.groupId,
      ...expandPeerIds(params.directUserIds ?? [], channel),
      ...buildGenericParentOverrideCandidates(params.parentSessionKey),
    );
    const directMatch = directKeys.length > 0 ? resolveMatch(directKeys) : null;
    if (directMatch) {
      return directMatch;
    }
  }

  const { keys, parentKeys } = buildChannelCandidates(params);
  return resolveMatch(keys, parentKeys);
}
